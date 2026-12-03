import { linkSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ApiError, notificationTools } from "@turnpanel/api";
import { endpoint } from "@turnpanel/config";
import { parseDefinition, serializeDefinition } from "../automations/definition.js";
import { ConnectionStore } from "../integrations/store.js";
import { safeModelName } from "../models/catalogue.js";
import { capabilitiesFromTemplate, quantisationOf, readGguf } from "../models/gguf.js";
import { NotificationStore } from "../notifications/store.js";
import { mkdirShared, shareInSpace } from "../spaces/shared-files.js";
import type { Ctx } from "./context.js";
import { mapSchedule, slugFor } from "./schedules-map.js";
import { engineFolders, extensionNames, readScripts, voiceModelFolders } from "./v1-read.js";
import { decodeV1Secret } from "./v1-secrets.js";

/** Secrets, models, tool servers, schedules and settings. */

const allSpaceIds = (ctx: Ctx): string[] => [...new Set(Object.values(ctx.journal.data.ids.spaces ?? {}))];

const envName = (slot: string): string =>
  `${slot
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")}_API_KEY`.replace(/^([0-9])/, "_$1");

function hostOf(ctx: Ctx, kind: string, baseUrl: string | null): string | undefined {
  const url =
    baseUrl ??
    (kind === "openrouter" || kind === "google" || kind === "anthropic"
      ? (() => {
          const answer = endpoint(
            kind === "openrouter"
              ? "providerOpenRouter"
              : kind === "google"
                ? "providerGoogle"
                : "providerAnthropic",
            ctx.deps.config(),
          );
          return "url" in answer ? answer.url : undefined;
        })()
      : undefined);
  try {
    return url ? new URL(url).hostname : undefined;
  } catch {
    return undefined;
  }
}

// ---- secrets -------------------------------------------------------------------------------------

export async function secretsStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  const spaceIds = allSpaceIds(ctx);
  const items = v1.providerSecrets.length;
  ctx.total(items);
  let moved = 0;
  for (const p of v1.providerSecrets) {
    const decoded = decodeV1Secret(p.stored, deps.v1Key);
    if (!decoded.ok) {
      journal.attend({
        kind: "secret_unreadable",
        spaceId: null,
        spaceName: null,
        title: `Enter the ${p.slot} key again`,
        detail: `v1's stored key couldn't be opened: ${decoded.reason} Add it under Keys and secrets.`,
      });
      journal.skip(`Key ${p.slot}`, decoded.reason);
      await ctx.unit();
      continue;
    }
    const host = hostOf(ctx, p.kind, p.baseUrl);
    const name = envName(p.slot);
    // Workspace secret for the spaces' own tools: the proxy adds the key on the way out, so it never enters a VM.
    deps.workspaceSecrets.put({
      name,
      value: decoded.value,
      binding: host
        ? {
            mode: "proxy",
            hosts: [host],
            header: {
              name: p.kind === "anthropic" ? "x-api-key" : "Authorization",
              template: p.kind === "anthropic" ? "{value}" : "Bearer {value}",
            },
            placeholderEnv: name,
          }
        : { mode: "broker" },
      spaceIds,
      by: ctx.ownerId,
    });
    // And the provider, so the model picker offers its models.
    if (deps.providers) {
      try {
        await deps.providers.set(
          {
            name: p.slot.slice(0, 60),
            kind: p.kind,
            ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
            apiKey: decoded.value,
            models: p.models,
          },
          ctx.ownerId,
        );
      } catch (err) {
        journal.skip(`Model provider ${p.slot}`, ApiError.from(err).message);
      }
    }
    moved += 1;
    await ctx.unit(p.slot);
  }
  if (v1.tunnel?.hostname) {
    journal.attend({
      kind: "tunnel",
      spaceId: null,
      spaceName: null,
      title: `Keep the address ${v1.tunnel.hostname}`,
      // v1's licence isn't carried over: the address belongs to the TurnPanel account, and the tunnel fetches that
      // account's licence when it is turned on (v1 tunnel support ended 2026-11-12).
      detail:
        "Connect the TurnPanel account you used with v1 (Settings, Account), then turn on the tunnel in Settings, Remote access: the address belongs to that account and comes back with it.",
    });
  }
  journal.moved("secrets", moved);
}

// ---- models --------------------------------------------------------------------------------------

export async function modelsStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  ctx.total(v1.models.length);
  const port = deps.models;
  if (!port) {
    if (v1.models.length > 0) {
      journal.attend({
        kind: "model_not_registered",
        spaceId: null,
        spaceName: null,
        title: "Downloaded models were not registered",
        detail:
          "This server has no model manager to register them with. They remain untouched in v1's folder. Configure an embedding GGUF with memory_embedding_file if needed.",
      });
    }
    return;
  }
  let moved = 0;
  for (const m of v1.models) {
    const name = safeModelName(m.name);
    if (port.store.findModel(deps.nodeId, name)) {
      moved += 1;
      await ctx.unit(name);
      continue;
    }
    try {
      const files = statSync(m.path).isDirectory()
        ? readdirSync(m.path)
            .filter((f) => f.toLowerCase().endsWith(".gguf"))
            .sort()
            .map((f) => join(m.path, f))
        : [m.path];
      const weights = files.filter((f) => !basename(f).toLowerCase().includes("mmproj"));
      const projector = files.find((f) => basename(f).toLowerCase().includes("mmproj"));
      const first = weights[0];
      if (!first) throw new Error("it has no .gguf weights");
      const meta = await readGguf(first);
      if (!meta.embedding) {
        journal.setId("retiredModels", m.path, "skipped");
        journal.skip(
          `Local chat model: ${m.name}`,
          "Local chat hosting has been retired; the original files remain untouched.",
        );
        journal.attend({
          kind: "other",
          spaceId: null,
          spaceName: null,
          title: `${m.name} was left in v1`,
          detail: "Local chat hosting has been retired. Only memory embedding models are imported.",
        });
      } else {
        // Registered in place: the engine reads a folder of this name, so the folder holds links to v1's files.
        const dir = join(port.modelsDir, name);
        mkdirSync(dir, { recursive: true });
        let bytes = 0;
        for (const f of [...weights, ...(projector ? [projector] : [])]) {
          const target = join(dir, basename(f));
          bytes += statSync(f).size;
          try {
            statSync(target);
            continue;
          } catch {
            // Not linked yet.
          }
          try {
            symlinkSync(f, target);
          } catch {
            // Windows without the privilege for symbolic links: a hard link still shares the bytes.
            linkSync(f, target);
          }
        }
        const caps = capabilitiesFromTemplate(meta.chatTemplate);
        port.store.insertModel({
          nodeId: deps.nodeId,
          name,
          source: `file:${m.path}`,
          bytes,
          contextLength: meta.contextLength ?? 0,
          capabilities: {
            vision: Boolean(projector),
            tools: caps.tools,
            reasoning: caps.reasoning,
            ...(meta.embedding ? { embedding: true } : {}),
          },
          state: "ready",
          keepLoaded: false,
          addedBy: ctx.ownerId,
          details: {
            files: weights.map((f) => basename(f)),
            ...(projector ? { mmproj: basename(projector) } : {}),
            ...(quantisationOf(basename(first))
              ? { quantisation: quantisationOf(basename(first)) as string }
              : {}),
            ...(meta.architecture ? { architecture: meta.architecture } : {}),
            ...(meta.kvBytesPerToken ? { kvBytesPerToken: meta.kvBytesPerToken } : {}),
          },
        });
        moved += 1;
      }
    } catch (err) {
      rmSync(join(port.modelsDir, name), { recursive: true, force: true });
      journal.attend({
        kind: "model_not_registered",
        spaceId: null,
        spaceName: null,
        title: `${m.name} was not registered`,
        detail: `${err instanceof Error ? err.message : String(err)}. Configure an embedding GGUF with memory_embedding_file if needed.`,
      });
    }
    await ctx.unit(name);
  }
  if (moved > 0) {
    await port.changed();
    journal.attend({
      kind: "other",
      spaceId: null,
      spaceName: null,
      title: "Embedding models are registered in place",
      detail:
        "They were not copied. Keep the original files available, or configure a permanent GGUF path with memory_embedding_file before removing v1.",
    });
  }
  journal.moved("models", moved);
}

// ---- tool servers --------------------------------------------------------------------------------

const lowerName = (s: string): string => {
  const x = s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (/^[a-z]/.test(x) ? x : `x${x}`).slice(0, 24) || "server";
};

export async function integrationsStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  const spaceIds = allSpaceIds(ctx);
  ctx.total(spaceIds.length);
  for (const spaceId of spaceIds) {
    const handle = deps.space(spaceId);
    const store = new ConnectionStore(handle.db);
    const secrets = deps.spaceSecrets.secrets(spaceId);
    for (const server of v1.mcp) {
      const name = lowerName(server.name);
      if (store.list().some((r) => r.target === "custom" && r.settings.name === name)) continue;
      const remote = server.transport !== "stdio";
      if (remote && !server.url) {
        journal.skip(`Tool server ${server.name}`, "It has no address.");
        continue;
      }
      if (!remote && !server.command) {
        journal.skip(`Tool server ${server.name}`, "It has no command.");
        continue;
      }
      const env: Record<string, string> = {};
      const envSecrets: [string, string][] = [];
      for (const [k, v] of Object.entries(server.env)) {
        if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) continue;
        const decoded = decodeV1Secret(v, deps.v1Key);
        if (!decoded.ok) {
          journal.attend({
            kind: "secret_unreadable",
            spaceId,
            spaceName: ctx.spaceName(spaceId),
            title: `Enter ${k} for ${server.name} again`,
            detail: `v1's stored value couldn't be opened: ${decoded.reason}`,
          });
          continue;
        }
        // Only what v1 had encrypted is a credential; plain settings stay readable settings.
        if (/^(aes|enc|plain):/.test(v)) envSecrets.push([k, decoded.value]);
        else env[k] = decoded.value;
      }
      const bearer = server.bearerToken ? decodeV1Secret(server.bearerToken, deps.v1Key) : undefined;
      const row = store.insert({
        target: "custom",
        route: remote ? "remote" : "stdio",
        kind: remote ? "remote_mcp" : "stdio_mcp",
        owner: "space",
        settings: {
          name,
          ...(remote
            ? {
                url: server.url as string,
                transport: server.transport === "sse" ? ("sse" as const) : ("http" as const),
                ...(server.auth === "bearer"
                  ? { header: { name: "Authorization", template: "Bearer {value}" } }
                  : {}),
              }
            : {
                command: server.command as string,
                args: server.args,
                ...(Object.keys(env).length ? { env } : {}),
              }),
        },
        createdBy: ctx.ownerId,
      });
      if (bearer?.ok) {
        secrets.put({
          name: `integration.${row.id}.key`,
          scope: "space",
          userId: null,
          binding: { mode: "broker" },
          value: bearer.value,
          by: ctx.ownerId,
        });
      } else if (bearer && !bearer.ok) {
        journal.attend({
          kind: "secret_unreadable",
          spaceId,
          spaceName: ctx.spaceName(spaceId),
          title: `Enter the key for ${server.name} again`,
          detail: `v1's stored token couldn't be opened: ${bearer.reason}`,
        });
      }
      for (const [k, value] of envSecrets) {
        secrets.put({
          name: `integration.${row.id}.env.${k}`,
          scope: "space",
          userId: null,
          binding: { mode: "env", env: k },
          value,
          by: ctx.ownerId,
        });
      }
      if (!server.enabled) store.setState(row.id, "disabled");
      if (server.auth === "oauth") {
        journal.attend({
          kind: "integration_authorize",
          spaceId,
          spaceName: ctx.spaceName(spaceId),
          title: `Sign in to ${server.name} again`,
          detail: "Its v1 sign-in is tied to v1's address, so v2 asks you to authorize it once.",
        });
      }
    }
    await ctx.unit(ctx.spaceName(spaceId) ?? spaceId);
  }
  journal.moved("integrations", v1.mcp.length);
}

// ---- schedules -----------------------------------------------------------------------------------

export async function automationsStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  ctx.total(v1.schedules.length);
  const db = deps.cluster;
  const shortOf = (personId: string): string | undefined =>
    db.get<{ short_id: string }>("select short_id from people where user_id = ?", [personId])?.short_id;
  const local = new Set(v1.models.map((m) => safeModelName(m.name)));
  const scriptSpace = new Map<string, string>();
  for (const s of v1.spaces)
    for (const sc of readScripts(s)) if (!scriptSpace.has(sc.id)) scriptSpace.set(sc.id, s.key);
  const rootKey = v1.spaces.find((s) => s.isRoot && s.profileId === "default")?.key;
  const touched = new Set<string>();
  let moved = 0;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  for (const sched of v1.schedules) {
    const key =
      (sched.kind === "script" && sched.scriptId ? scriptSpace.get(sched.scriptId) : undefined) ??
      (sched.agentId ? `default:${sched.agentId}` : undefined) ??
      rootKey;
    const spaceId = key ? ctx.spaceId(key) : undefined;
    if (!spaceId) {
      journal.skip(`Schedule ${sched.name}`, "The space it belonged to wasn't imported.");
      await ctx.unit();
      continue;
    }
    const handle = deps.space(spaceId);
    const personId =
      (sched.createdByUserId ? journal.id("people", sched.createdByUserId) : undefined) ?? ctx.ownerId;
    const runAs = shortOf(personId) ?? "space";
    const localModel =
      sched.modelId && local.has(safeModelName(sched.modelId))
        ? `local/${safeModelName(sched.modelId)}`
        : undefined;
    const mapped = mapSchedule(sched, { runAs, model: localModel });
    let file = journal.id("automations", sched.id);
    if (!file) {
      const base = slugFor(sched.name, `schedule-${sched.id.slice(0, 6)}`);
      const taken = new Set(
        journal.data.ids.automationFiles
          ? Object.values(journal.data.ids.automationFiles).filter((f) => f.startsWith(`${spaceId}/`))
          : [],
      );
      file = `${base}.toml`;
      for (let n = 2; taken.has(`${spaceId}/${file}`); n += 1) file = `${base}-${n}.toml`;
      journal.setId("automations", sched.id, file);
      journal.setId("automationFiles", sched.id, `${spaceId}/${file}`);
    }
    const text = serializeDefinition(mapped.definition);
    const parsed = parseDefinition(text, zone);
    if (!parsed.ok) {
      journal.skip(`Schedule ${sched.name}`, `It can't be written as an automation: ${parsed.error}`);
      await ctx.unit();
      continue;
    }
    const dir = join(handle.folder, "automations");
    mkdirShared(dir, handle.folder);
    writeFileSync(join(dir, file), text);
    shareInSpace(join(dir, file));
    touched.add(spaceId);
    moved += 1;
    if (mapped.note) {
      journal.attend({
        kind: "automation_review",
        spaceId,
        spaceName: ctx.spaceName(spaceId),
        title: `Check "${sched.name}"`,
        detail: mapped.note,
      });
    }
    await ctx.unit(sched.name);
  }

  // The scheduler registers the files, and the member each one runs as approves from the import.
  for (const spaceId of touched) {
    const auto = deps.space(spaceId).automations;
    if (!auto) continue;
    auto.sync();
    for (const sched of v1.schedules) {
      const f = journal.id("automationFiles", sched.id);
      if (!f?.startsWith(`${spaceId}/`)) continue;
      const personId =
        (sched.createdByUserId ? journal.id("people", sched.createdByUserId) : undefined) ?? ctx.ownerId;
      const row = auto.list().find((a) => a.file === f.slice(spaceId.length + 1));
      if (row) auto.consent(row.id, personId, true);
    }
  }
  journal.moved("automations", moved);
}

// ---- settings ------------------------------------------------------------------------------------

/** v1's notification categories, spread over the types v2 sends. */
const NOTIFY_TYPES: Record<string, string[]> = {
  backgroundTasks: ["job_finished", "automation_failed"],
  chatEvents: ["needs_you", "mention"],
  apiWarnings: ["integration"],
  appUpdates: ["system"],
  other: ["agent", "access"],
};

export async function settingsStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  ctx.total(4);
  const db = deps.cluster;

  // Notification choices were the machine's, so they are the owner's.
  // Each v1 category becomes a rule for every kind in the groups it covers (notifications.md §8).
  const store = new NotificationStore(db);
  for (const [category, prefs] of Object.entries(v1.notificationPrefs)) {
    const groups = new Set(NOTIFY_TYPES[category] ?? []);
    for (const kind of notificationTools.SYSTEM_NOTIFICATION_KINDS) {
      if (!groups.has(notificationTools.NOTIFICATION_KINDS[kind].group)) continue;
      store.setRule(ctx.ownerId, {
        kind,
        priority: notificationTools.ANY,
        enabled: prefs.app || prefs.push || prefs.email,
        push: prefs.push,
        email: prefs.email,
      });
    }
  }
  await ctx.unit("notifications");

  // The rail: spaces in v1's order, for each person who can reach them.
  const order = v1.spaces
    .map((s) => ctx.spaceId(s.key))
    .filter((x): x is string => Boolean(x) && x !== deps.superSpaceId);
  const people = [ctx.ownerId, ...Object.values(journal.data.ids.people ?? {})];
  for (const personId of new Set(people)) {
    const reach = new Set(deps.spaces.memberSpaceIds(personId));
    const mine = personId === ctx.ownerId ? order : order.filter((id) => reach.has(id));
    db.run(
      `insert into rail_layouts (user_id, "order", more) values (?, ?, '[]') on conflict (user_id) do nothing`,
      [personId, JSON.stringify(mine)],
    );
  }
  await ctx.unit("rail");

  // Retired local speech files stay in the original installation; they are never copied.
  const voice = voiceModelFolders(ctx.layout.appData);
  if (voice.length > 0) {
    journal.skip(
      "Local voice models",
      "Local voice is retired. The original model files have been left untouched.",
    );
  }
  await ctx.unit("voice");

  const exts = extensionNames(
    ctx.layout.appData,
    ctx.layout.locations.find((l) => l.profileId === "default")?.dataDir ?? null,
  );
  if (exts.length > 0) {
    journal.attend({
      kind: "extension_reinstall",
      spaceId: null,
      spaceName: null,
      title: `Reinstall ${exts.length} extension${exts.length === 1 ? "" : "s"}`,
      detail: `${exts.join(", ")}. Install each again from the marketplace into the spaces that used it.`,
    });
  }
  if (engineFolders(ctx.layout.appData).length > 0)
    journal.skip("v1's model engines", "v2 ships its own engines.");
  journal.attend({
    kind: "telemetry",
    spaceId: null,
    spaceName: null,
    title: "Telemetry is off",
    detail:
      "v2 sends a different set of events than v1, so v1's choice didn't carry over. You will be asked once.",
  });
  journal.skip(
    "Web Push subscriptions",
    "They are tied to v1's push keys, so people are asked to allow notifications again.",
  );
  journal.skip(
    "Appearance and personal settings",
    "v2 keeps these in each browser, so there is nothing on the server to carry over.",
  );
  await ctx.unit("notes");
}
