import { basename } from "node:path";
import { ApiError, type extensionTools } from "@turnpanel/api";
import {
  type ExtensionPackage,
  type ExtensionResource,
  isUnder,
  type PackageFile,
  type SignatureCheck,
  satisfiesRange,
} from "@turnpanel/extension-contract";
import { describeProgram } from "../automations/bin.js";
import { parseDefinition } from "../automations/definition.js";
import { destinationOf, type ResourceRef, type SpaceFolderFiles } from "./disk.js";
import type { InstalledExtension } from "./installed.js";

type ExtensionPlan = extensionTools.ExtensionPlan;

type PlanResource = ExtensionPlan["resources"][number];
type Action = PlanResource["action"];

/** What the planner decided for one resource; the installer carries it out. */
export interface PlannedResource {
  resource: ExtensionResource;
  action: Action;
  /** The recorded install of this resource, when there is one. */
  recorded: InstalledExtension["resources"][number] | undefined;
  files: PackageFile[];
  /** A resource the space changed that a person chose to overwrite. */
  forced: boolean;
}

export interface PlanInput {
  pkg: ExtensionPackage;
  signature: SignatureCheck;
  /** Where the package came from decides whether a missing signature is worth a warning. */
  trustSource: "marketplace" | "catalogue" | "other";
  installed: InstalledExtension | undefined;
  folder: SpaceFolderFiles;
  registryVersion: string;
  /** Ids to install; default all (install) or what is already installed plus required new ones (update). */
  include?: readonly string[] | undefined;
  replaceExisting: readonly string[];
}

export interface Planned {
  plan: ExtensionPlan;
  items: PlannedResource[];
  /** Resources the installed version had that the new one doesn't, with what the space holds now. */
  dropped: { recorded: InstalledExtension["resources"][number]; modified: boolean }[];
}

const SHOWN_LIMIT = 64 * 1024;

function filesOf(pkg: ExtensionPackage, r: ExtensionResource): PackageFile[] {
  return pkg.files.filter((f) => isUnder(f.path, r.path));
}

/** Files with paths relative to the resource, for writing. */
export function relativeFiles(r: ExtensionResource, files: PackageFile[]): PackageFile[] {
  return files.map((f) => ({
    ...f,
    path: r.path.endsWith("/") ? f.path.slice(r.path.length) : basename(f.path),
  }));
}

function text(f: PackageFile): string {
  return Buffer.from(f.data).toString("utf8");
}

function summarise(r: ExtensionResource, files: PackageFile[]): string | null {
  const first = files[0];
  if (!first) return null;
  switch (r.kind) {
    case "automation": {
      const parsed = parseDefinition(text(first), "UTC");
      if (!parsed.ok) return `The definition has a problem and won't run until it is fixed: ${parsed.error}`;
      const def = parsed.value.definition;
      const who = def.run.as === "space" ? "the space itself, with no person" : `the member ${def.run.as}`;
      return `${def.name}: ${parsed.value.triggerSummary}. Runs as ${who}. Installs switched off.`;
    }
    case "program":
      return describeProgram(text(first).slice(0, 2048));
    case "skill": {
      const skill = files.find((f) => f.path.endsWith("/SKILL.md"));
      const m = skill ? /^description:\s*(.+)$/m.exec(text(skill)) : null;
      return m ? (m[1] ?? "").trim() : null;
    }
    case "app": {
      const manifest = files.find((f) => /\/(manifest|app)\.json$/.test(f.path));
      if (!manifest) return "An app. Installing it asks the app review for its access.";
      try {
        const json = JSON.parse(text(manifest)) as Record<string, unknown>;
        const asks = ["capabilities", "permissions", "grants", "dependencies"]
          .map((k) => {
            const v = json[k];
            const names = Array.isArray(v) ? v.map(String) : v && typeof v === "object" ? Object.keys(v) : [];
            return names.length ? `${k}: ${names.join(", ")}` : null;
          })
          .filter(Boolean);
        return `${String(json.name ?? "An app")}. ${asks.length ? asks.join("; ") : "Asks for no special access."}`;
      } catch {
        return "An app whose manifest can't be read.";
      }
    }
    default:
      return null;
  }
}

function shown(r: ExtensionResource, files: PackageFile[]): { path: string; text: string }[] {
  if (r.kind !== "skill" && r.kind !== "instructions") return [];
  let budget = SHOWN_LIMIT;
  const out: { path: string; text: string }[] = [];
  for (const f of files) {
    if (!f.path.endsWith(".md")) continue;
    const t = text(f);
    out.push({
      path: f.path,
      text: t.length > budget ? `${t.slice(0, budget)}\n[cut: the file is longer]` : t,
    });
    budget = Math.max(0, budget - t.length);
  }
  return out;
}

/**
 * Decides, for every resource, what installing or updating would do, without touching anything
 * (extensions.md §2). The same result drives the install, so what a person reviewed is what runs.
 */
export function planExtension(input: PlanInput): Planned {
  const { pkg, installed, folder } = input;
  const m = pkg.manifest;
  const blockers: string[] = [];
  const warnings: string[] = [];

  if (installed && installed.extensionId !== m.extensionId) {
    throw new ApiError("internal", "The installed record belongs to another extension.");
  }
  const compatible = satisfiesRange(input.registryVersion, m.compatibility.registry);
  const compatibility = compatible
    ? `Works with this TurnPanel (${input.registryVersion}).`
    : `Needs TurnPanel ${m.compatibility.registry}; this is ${input.registryVersion}.`;
  if (!compatible) blockers.push(compatibility);

  if (input.signature.reason === "bad_signature") {
    blockers.push(
      "The package's signature doesn't match its contents, so it was changed after it was signed. Don't install it.",
    );
  } else if (!input.signature.ok && input.trustSource !== "catalogue") {
    warnings.push(
      input.signature.reason === "unknown_key"
        ? "The package is signed with a key this organization doesn't know, so its publisher can't be confirmed."
        : "The package isn't signed, so its publisher can't be confirmed. Install it only if you trust where it came from.",
    );
  }

  // Which resources are in play.
  const known = new Set(m.resources.map((r) => r.id));
  for (const id of input.include ?? []) {
    if (!known.has(id)) throw new ApiError("invalid_input", `The package has no resource called ${id}.`);
  }
  for (const id of input.replaceExisting) {
    if (!known.has(id)) throw new ApiError("invalid_input", `The package has no resource called ${id}.`);
  }
  const recordedIds = new Set(installed?.resources.map((r) => r.id) ?? []);
  const wanted = (r: ExtensionResource): boolean => {
    if (input.include) return input.include.includes(r.id);
    if (!installed) return true;
    // An update keeps what was chosen at install, and brings in new required resources only.
    return recordedIds.has(r.id) || !r.optional;
  };
  const chosen = new Set(m.resources.filter(wanted).map((r) => r.id));
  for (const r of m.resources) {
    if (!chosen.has(r.id) && !r.optional && (!installed || input.include)) {
      blockers.push(`${r.id} is required and can't be left out.`);
    }
  }
  for (const r of m.resources) {
    if (!chosen.has(r.id)) continue;
    for (const dep of r.requires ?? []) {
      if (!chosen.has(dep)) blockers.push(`${r.id} needs ${dep}, which isn't included.`);
    }
  }

  const items: PlannedResource[] = [];
  const view: PlanResource[] = [];
  for (const r of m.resources) {
    if (!chosen.has(r.id)) continue;
    const ref: ResourceRef = { id: r.id, kind: r.kind, path: r.path };
    const dest = destinationOf(m.extensionId, ref);
    const files = filesOf(pkg, r);
    const recorded = installed?.resources.find((x) => x.id === r.id);
    const forced = input.replaceExisting.includes(r.id);
    const current = folder.hashOf(m.extensionId, ref);
    let action: Action;
    let note: string | null = null;
    if (!recorded) {
      if (current === null) action = "add";
      else if (forced) {
        action = "replace";
        note = "Overwrites what is already there.";
      } else {
        action = "conflict";
        note = `${dest} already exists in this space and isn't from this extension. Leave this resource out, or overwrite it on purpose.`;
        blockers.push(`${dest} already exists in this space. Leave ${r.id} out, or choose to overwrite it.`);
      }
    } else if (current === null) {
      action = forced ? "add" : "keep";
      note = forced ? "Added back." : "You deleted it, so it stays deleted.";
    } else if (current === recorded.hash) {
      action = r.hash === recorded.packageHash ? "unchanged" : "replace";
      if (action === "replace") note = `Updated from ${installed?.version ?? "the installed version"}.`;
    } else if (forced) {
      action = "replace";
      note = "The space changed it; you chose to overwrite those changes.";
    } else {
      action = "keep";
      note = "The space changed it, so it stays as it is. The new version is saved beside it.";
    }
    items.push({ resource: r, action, recorded, files, forced });
    view.push({
      id: r.id,
      kind: r.kind,
      destination: dest,
      optional: r.optional ?? false,
      action,
      note,
      files: files.length,
      summary: summarise(r, files),
      shown: shown(r, files),
    });
  }

  const dropped: Planned["dropped"] = [];
  for (const rec of installed?.resources ?? []) {
    if (known.has(rec.id)) continue;
    const ref: ResourceRef = { id: rec.id, kind: rec.kind, path: rec.path };
    const current = folder.hashOf(installed?.extensionId ?? "", ref);
    const modified = current !== null && current !== rec.hash;
    dropped.push({ recorded: rec, modified });
    view.push({
      id: rec.id,
      kind: rec.kind,
      destination: rec.destination,
      optional: false,
      action: current === null ? "unchanged" : modified ? "keep" : "remove",
      note:
        current === null
          ? "No longer in the package, and already gone."
          : modified
            ? "No longer in the package. The space changed it, so it stays and is no longer part of the extension."
            : "No longer in the package, so it is removed.",
      files: 0,
      summary: null,
      shown: [],
    });
  }

  if (view.some((v) => v.kind === "automation" && v.action !== "unchanged" && v.action !== "keep")) {
    warnings.push("Automations install switched off. Read each one, then turn it on.");
  }

  const plan: ExtensionPlan = {
    extensionId: m.extensionId,
    version: m.version,
    name: m.name,
    description: m.description,
    license: m.license,
    compatible,
    compatibility,
    signature: input.signature,
    digest: pkg.digest,
    mode: !installed ? "install" : installed.version === m.version ? "reinstall" : "update",
    installedVersion: installed?.version ?? null,
    resources: view,
    requirements: {
      capabilities: m.requirements?.capabilities ?? [],
      integrations: m.requirements?.integrations ?? [],
      models: m.requirements?.models ?? [],
    },
    onboarding: (m.onboarding?.steps ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      required: s.required,
      dependsOn: s.dependsOn ?? [],
    })),
    blockers: [...new Set(blockers)],
    warnings,
  };
  return { plan, items, dropped };
}
