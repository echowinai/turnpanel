import { basename } from "node:path";
import { ApiError, isPersonalCaller, type Principal, skillTools } from "@turnpanel/api";
import { GITHUB_GUIDANCE } from "../agent/guidance.js";
import type { Decision } from "../broker/broker.js";
import { withName } from "../knowledge/harness-sync.js";
import type { HarnessSyncToolsDeps } from "../knowledge/harness-sync-tools.js";
import type { ToolRegistry } from "../registry/registry.js";
import { copyNativeBundle, exportSkill, installArchive } from "./archive.js";
import { parseTriggers, type RevisionAuthor, type SkillStore } from "./skill-store.js";

export interface SkillToolsDeps {
  skills(spaceId: string): SkillStore;
  native?: HarnessSyncToolsDeps;
  /**
   * Whether this caller may add skills to another space, as the broker decides `skills.edit` there. A copy
   * reads one space and writes another, so the destination is checked here as well as the source by the call.
   */
  mayAddSkills(principal: Principal, spaceId: string): Decision;
}

export function authorOf(p: Principal): RevisionAuthor {
  return { person: p.personId, job: p.jobId, via: p.caller };
}

export function registerSkillTools(registry: ToolRegistry, deps: SkillToolsDeps): void {
  const nativeSkill = async (principal: Principal, space: string, name: string, id: string) => {
    const target = deps.native?.target(principal, space);
    if (!target || !deps.native) throw new ApiError("not_found", "This harness source is unavailable.");
    const item = (await deps.native.sync.inventory(space, target, id)).find(
      (s) => s.id === id && s.name === name,
    );
    if (!item) throw new ApiError("not_found", "This harness skill is unavailable.");
    return { item, target, sync: deps.native.sync };
  };

  const nativeSummary = (item: Awaited<ReturnType<typeof nativeSkill>>["item"]): skillTools.SkillSummary => ({
    nativeId: item.id,
    name: item.name,
    description: item.description,
    path: item.command ? item.source : `${item.source}/SKILL.md`,
    sources: item.sources,
    modifiedAt: item.modifiedAt,
    readOnly: item.readOnly,
    ...(item.command ? { entryFile: basename(item.command.path) } : {}),
    thirdParty: false,
    imported: false,
    triggers: parseTriggers(item.files.get("SKILL.md") ?? ""),
    fileCount: item.files.size + item.assets.size,
    scripts: [...item.files.keys()].filter((p) => p.startsWith("scripts/")),
    scriptWarning: null,
    selfEvolving: false,
    selfEvolvingLocked: "Managed by the source harness",
  });

  registry.implement(skillTools.skillsFind, async (input, ctx) => {
    const space = ctx.spaceId as string;
    const store = deps.skills(space);
    const target = input.includeNative ? deps.native?.target(ctx.principal, space) : undefined;
    if (!deps.native || !target) return { items: store.find(input.query, input.limit, input.offset) };
    const native = (await deps.native.sync.inventory(space, target)).map(nativeSummary);
    const sources = new Map<string, skillTools.SkillSource[]>();
    for (const entry of native) {
      for (const source of entry.sources ?? []) {
        if (source.sharedName)
          sources.set(source.sharedName, [...(sources.get(source.sharedName) ?? []), source]);
      }
    }
    const shared = store.find(input.query, Infinity).map((item) => ({
      ...item,
      ...(sources.has(item.name) ? { sources: sources.get(item.name) } : {}),
    }));
    const words = input.query.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = native.filter(
      (item) =>
        words.length === 0 ||
        words.some((word) => `${item.name} ${item.description}`.toLowerCase().includes(word)),
    );
    return {
      items: [...shared, ...matches]
        .sort((a, b) => a.name.localeCompare(b.name) || Number("nativeId" in a) - Number("nativeId" in b))
        .slice(input.offset, input.offset + input.limit),
    };
  });

  registry.implement(skillTools.skillsUse, async (input, ctx) => {
    const space = ctx.spaceId as string;
    if (input.nativeId) {
      const { item } = await nativeSkill(ctx.principal, space, input.skill, input.nativeId);
      const entry = item.command ? basename(item.command.path) : "SKILL.md";
      const path = input.file ?? entry;
      const raw = item.command && path === entry ? item.command.raw : item.files.get(path);
      const asset = item.assets.get(path);
      if (raw === undefined && !asset) throw new ApiError("not_found", "This skill file is unavailable.");
      return {
        ...nativeSummary(item),
        raw: raw ?? Buffer.from(asset ?? []).toString("base64"),
        encoding: raw === undefined ? ("base64" as const) : ("utf8" as const),
        instructions: item.files.get("SKILL.md") ?? "",
        files: item.command ? [entry] : [...item.files.keys(), ...item.assets.keys()].sort(),
        folders: item.folders,
      };
    }
    const store = deps.skills(space);
    const s = store.use(input.skill);
    return {
      ...s,
      raw: s.instructions,
      revision: store.currentRevision(s.name),
      folders: store
        .entries(s.name)
        .filter((entry) => entry.folder)
        .map((entry) => entry.path),
      instructions: /github|\bgh\b/i.test(`${s.description} ${s.instructions}`)
        ? `${s.instructions}\n\n${GITHUB_GUIDANCE}`
        : s.instructions,
    };
  });

  registry.implement(skillTools.skillsEdit, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    if (input.nativeId) {
      if (!isPersonalCaller(ctx.principal))
        throw new ApiError(
          "forbidden",
          "Edit native skills from the Skills page. Agents save shared skills in /space/skills.",
        );
      const { item, target, sync } = await nativeSkill(ctx.principal, spaceId, input.skill, input.nativeId);
      await sync.saveNative(
        spaceId,
        target,
        item,
        input,
        ctx.principal.personId
          ? { type: "person", id: ctx.principal.personId }
          : { type: "system", id: "harness-sync" },
      );
      ctx.audit({
        action: "skill.edited",
        outcome: "success",
        target: { type: "skill", name: input.skill, space: spaceId },
        details: { source: item.source, path: input.path },
      });
      return {};
    }
    if (input.mkdir || input.moveTo || input.encoding !== "utf8" || input.expectedEncoding !== "utf8")
      throw new ApiError(
        "invalid_input",
        "Use Files to manage folders, moves and binary files in this space.",
      );
    const store = deps.skills(spaceId);
    const person = isPersonalCaller(ctx.principal);
    const author = authorOf(ctx.principal);
    if (input.deleteFolder && !person)
      throw new ApiError("forbidden", "Only a person can delete a skill folder from the file browser.");
    if (
      input.deleteFolder &&
      (input.content !== undefined || input.delete || input.old !== undefined || input.patch)
    )
      throw new ApiError("invalid_input", "Choose one file operation.");
    const revision = input.deleteFolder
      ? store.removeFolder(input.skill, input.path, author)
      : store.edit(input, author, { direct: person });
    ctx.audit({
      action: "skill.edited",
      outcome: "success",
      target: { type: "skill", name: input.skill, space: spaceId },
      details: { path: input.path, revision: revision.revision, status: revision.status },
    });
    return { revision };
  });

  registry.implement(skillTools.skillsReview, (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const store = deps.skills(spaceId);
    if (input.decision === "list") {
      return { items: store.revisions({ skill: input.skill, status: "proposed", preview: true }) };
    }
    if (input.decision === "trust") {
      if (!input.skill) {
        throw new ApiError("invalid_input", "Name the skill to mark as reviewed.");
      }
      store.trust(input.skill);
      ctx.audit({
        action: "skill.revision_reviewed",
        outcome: "success",
        target: { type: "skill", name: input.skill, space: spaceId },
        details: { decision: "trust" },
      });
      return { items: [] };
    }
    if (!input.revisionId) throw new ApiError("invalid_input", "Give the revisionId to apply or reject.");
    const revision =
      input.decision === "apply" ? store.apply(input.revisionId) : store.reject(input.revisionId);
    ctx.audit({
      action: "skill.revision_reviewed",
      outcome: "success",
      target: { type: "skill", name: revision.skill, space: spaceId },
      details: { decision: input.decision, revision: revision.revision },
    });
    return { items: [revision] };
  });

  registry.implement(skillTools.skillsInstall, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    if (Boolean(input.from) === Boolean(input.archive))
      throw new ApiError("invalid_input", "Choose a skill folder or a ZIP archive.");
    const store = deps.skills(spaceId);
    const author = authorOf(ctx.principal);
    const installed = input.archive
      ? await installArchive(store, input.archive, author, input.name)
      : store.install(input.from ?? "", author, input.name);
    for (const name of installed) {
      ctx.audit({
        action: "skill.edited",
        outcome: "success",
        target: { type: "skill", name, space: spaceId },
        details: { via: "install", thirdParty: true },
      });
    }
    return { installed };
  });

  registry.implement(skillTools.skillsRemove, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    if (input.nativeId) {
      const { item, target, sync } = await nativeSkill(ctx.principal, spaceId, input.skill, input.nativeId);
      await sync.removeNative(target, item);
    } else {
      deps.skills(spaceId).remove(input.skill, authorOf(ctx.principal));
    }
    ctx.audit({
      action: "skill.edited",
      outcome: "success",
      target: { type: "skill", name: input.skill, space: spaceId },
      details: { removed: true },
    });
    return { ok: true as const };
  });

  registry.implement(skillTools.skillsConfigure, (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const store = deps.skills(spaceId);
    if (!store.info(input.skill)) throw new ApiError("not_found", `There is no skill called ${input.skill}.`);
    const now = store.selfEvolving(input.skill);
    if (now.locked) throw new ApiError("conflict", now.locked);
    store.setPolicy(input.skill, input.selfEvolving ? "apply" : "propose");
    ctx.audit({
      action: "skill.edited",
      outcome: "success",
      target: { type: "skill", name: input.skill, space: spaceId },
      details: { selfEvolving: input.selfEvolving },
    });
    return { skill: input.skill, selfEvolving: input.selfEvolving };
  });

  registry.implement(skillTools.skillsHistory, (input, ctx) =>
    deps.skills(ctx.spaceId as string).history(input.skill),
  );

  registry.implement(skillTools.skillsRollback, (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const revision = deps.skills(spaceId).rollback(input.skill, input.revision, authorOf(ctx.principal));
    ctx.audit({
      action: "skill.edited",
      outcome: "success",
      target: { type: "skill", name: input.skill, space: spaceId },
      details: { rolledBackTo: input.revision, revision: revision.revision },
    });
    return { revision };
  });

  registry.implement(skillTools.skillsExport, async (input, ctx) => {
    const space = ctx.spaceId as string;
    if (!input.nativeId) return exportSkill(input.skill, deps.skills(space).archiveFiles(input.skill));
    const { item } = await nativeSkill(ctx.principal, space, input.skill, input.nativeId);
    const files = new Map<string, { data: Uint8Array }>();
    for (const [path, data] of item.assets) files.set(path, { data });
    for (const [path, text] of item.files) files.set(path, { data: Buffer.from(text) });
    return exportSkill(input.skill, files);
  });

  registry.implement(skillTools.skillsCopy, async (input, ctx) => {
    const from = ctx.spaceId as string;
    const to = input.toSpace;
    if (to === from && !input.nativeId)
      throw new ApiError("invalid_input", "The skill is already in this space. Pick another one.");
    const decision = deps.mayAddSkills(ctx.principal, to);
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
    const source = deps.skills(from);
    const native = input.nativeId
      ? await nativeSkill(ctx.principal, from, input.skill, input.nativeId)
      : undefined;
    if (!native && !source.info(input.skill))
      throw new ApiError("not_found", `There is no skill called ${input.skill}.`);
    const target = deps.skills(to);
    const clash = target.has(input.skill);
    if (clash && input.onConflict === "ask") {
      return {
        status: "conflict" as const,
        name: input.skill,
        spaceId: to,
        suggestedName: target.freeName(input.skill),
      };
    }
    const name = clash && input.onConflict === "keep_both" ? target.freeName(input.skill) : input.skill;
    const replaced = clash && input.onConflict === "replace";
    const revision = native
      ? copyNativeBundle(
          target,
          withName(native.item.files, name),
          native.item.assets,
          { name, replace: replaced },
          {
            ...authorOf(ctx.principal),
            source: native.item.source,
            harness: native.item.harness,
            via: "copy",
          },
        )
      : target.copyFrom(source, input.skill, { name, replace: replaced }, authorOf(ctx.principal));
    ctx.audit({
      action: "skill.edited",
      outcome: "success",
      target: { type: "skill", name, space: to },
      details: {
        copiedFrom: { space: from, skill: input.skill },
        replaced,
        revision: revision?.revision ?? null,
      },
    });
    return {
      status: replaced ? ("replaced" as const) : ("copied" as const),
      name,
      spaceId: to,
      suggestedName: null,
    };
  });
}
