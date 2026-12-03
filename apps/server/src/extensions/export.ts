import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import {
  type ExtensionManifestDraft,
  inspectForPrivacy,
  isSafePackagePath,
  type PackageFile,
  packExtension,
  RESOURCE_LAYOUT,
} from "@turnpanel/extension-contract";

export interface ExportSelection {
  kind: "skill" | "program" | "app" | "automation";
  name: string;
  optional?: boolean | undefined;
}

export interface ExportInput {
  extensionId: string;
  version: string;
  name: string;
  description: string;
  license: string;
  resources: ExportSelection[];
}

/** Runtime state and tooling folders that are never part of what an extension shares. */
const SKIPPED = /(^|\/)(node_modules|\.git|\.state|\.turnpanel|\.third-party)(\/|$)|\.sqlite(-wal|-shm)?$/;

function collect(root: string, rel: string, out: PackageFile[], skipped: string[]): void {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const childRel = `${rel}/${entry.name}`;
    if (SKIPPED.test(childRel)) continue;
    if (entry.isSymbolicLink()) {
      skipped.push(`${childRel}: a link, left out`);
    } else if (entry.isDirectory()) {
      collect(root, childRel, out, skipped);
    } else if (entry.isFile()) {
      const path = join(root, childRel);
      out.push({
        path: childRel,
        data: readFileSync(path),
        ...((statSync(path).mode & 0o111) !== 0 ? { executable: true } : {}),
      });
    }
  }
}

/** Packs chosen skills, programs, apps and automations from a space folder into a package (extensions.md §3). */
export function exportFromFolder(folder: string, input: ExportInput, registryVersion: string) {
  const files: PackageFile[] = [];
  const warnings: string[] = [];
  const resources: ExtensionManifestDraft["resources"] = [];
  const used = new Set<string>();

  for (const sel of input.resources) {
    const path =
      sel.kind === "skill"
        ? `skills/${sel.name}/`
        : sel.kind === "app"
          ? `apps/${sel.name}/`
          : sel.kind === "program"
            ? `bin/${sel.name}`
            : `automations/${sel.name}.toml`;
    if (!RESOURCE_LAYOUT[sel.kind].pattern.test(path) || !isSafePackagePath(path, true)) {
      throw new ApiError(
        "invalid_input",
        `${sel.name} isn't a name a ${sel.kind} can have in a package. Rename it first.`,
      );
    }
    const abs = join(folder, ...path.split("/").filter(Boolean));
    if (!existsSync(abs) || lstatSync(abs).isSymbolicLink()) {
      throw new ApiError(
        "not_found",
        `This space has no ${sel.kind} called ${sel.name} (looked for ${path}).`,
      );
    }
    const id = sel.name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+/, "")
      .slice(0, 60);
    let unique = id || sel.kind;
    for (let n = 2; used.has(unique); n++) unique = `${id}-${n}`;
    used.add(unique);
    resources.push({ id: unique, kind: sel.kind, path, ...(sel.optional ? { optional: true } : {}) });
    if (path.endsWith("/")) {
      collect(folder, path.slice(0, -1), files, warnings);
    } else {
      files.push({
        path,
        data: readFileSync(abs),
        ...((statSync(abs).mode & 0o111) !== 0 ? { executable: true } : {}),
      });
    }
  }

  const issues = inspectForPrivacy(files);
  const errors = issues.filter((i) => i.severity === "error");
  if (errors.length > 0) {
    throw new ApiError(
      "invalid_input",
      `Not exported: ${errors.map((e) => `${e.path} (${e.message})`).join("; ")} Move credentials into the space's secrets and try again.`,
    );
  }
  for (const i of issues) warnings.push(`${i.path}: ${i.message}`);

  const packed = packExtension({
    manifest: {
      schemaVersion: 2,
      extensionId: input.extensionId,
      version: input.version,
      name: input.name,
      description: input.description,
      license: input.license,
      compatibility: { registry: `>=${registryVersion}` },
      resources,
    },
    files,
  });
  return { ...packed, resources: resources.length, warnings };
}
