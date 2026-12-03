import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { ApiError, type extensionTools } from "@turnpanel/api";
import { endpoint, MARKETPLACE_PUBLIC_KEYS, type ServerConfig } from "@turnpanel/config";
import {
  compareVersions,
  EXTENSION_LIMITS,
  type ExtensionPackage,
  ExtensionPackageError,
  type ExtensionResource,
  type PackageFile,
  type SignatureCheck,
  type TrustedKey,
  unpackExtension,
  verifyManifestSignature,
} from "@turnpanel/extension-contract";
import { mkdirShared, shareInSpace } from "../spaces/shared-files.js";
import type { Database } from "../storage/database.js";
import type { ExtensionCatalogue } from "./catalogue.js";
import { destinationOf, Placement, type ResourceRef, SpaceFolderFiles } from "./disk.js";
import { type ExportInput, exportFromFolder } from "./export.js";
import { type InstalledExtension, InstalledExtensions, type InstalledResource } from "./installed.js";
import { downloadFromUrl, type Fetch, type MarketplaceClient } from "./marketplace.js";
import { type Planned, planExtension, relativeFiles } from "./plan.js";

type ExtensionPlan = extensionTools.ExtensionPlan;
type ExtensionSource = extensionTools.ExtensionSource;

export interface ExtensionServiceDeps {
  config: ServerConfig;
  dataDir: string;
  catalogue: ExtensionCatalogue;
  marketplace: MarketplaceClient;
  /** One space's folder on the host and its database. */
  space(spaceId: string): { folder: string; db: Database };
  /** The version of the tool registry packages are written against (`compatibility.registry`). */
  registryVersion: string;
  /** Keys the marketplace signs with. Defaults to the one in packages/config. */
  trustedKeys?: readonly TrustedKey[];
  fetch?: Fetch;
  clock?: () => Date;
  /**
   * Offers a new version of a skill the space changed as a revision to review (memory-and-skills.md §5).
   * Returns true when it did; otherwise the new version is saved beside the skill's folder.
   */
  proposeSkillRevision?(spaceId: string, skill: string, files: readonly PackageFile[]): boolean;
}

export interface Loaded {
  bytes: Uint8Array;
  pkg: ExtensionPackage;
  signature: SignatureCheck;
  source: ExtensionSource;
}

export interface Actor {
  personId: string | undefined;
}

const MAX_PACKAGE_FILE = EXTENSION_LIMITS.packageBytes + 2 * 1024 * 1024;

/** Installing, updating and removing extensions in spaces, and the private catalogue and marketplace around them. */
export class ExtensionService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly clock: () => Date;

  constructor(private readonly deps: ExtensionServiceDeps) {
    this.clock = deps.clock ?? (() => new Date());
  }

  // -- finding packages ---------------------------------------------------------------------

  /** The real path of a package file, if it is in a place packages may be read from. */
  private allowedFile(path: string, spaceId: string | undefined): string {
    if (!existsSync(path)) {
      throw new ApiError(
        "not_found",
        `${path} isn't a file on this server. Put the package in the space's folder or in ${join(this.deps.dataDir, "imports")}.`,
      );
    }
    const real = realpathSync(path);
    const roots = [join(this.deps.dataDir, "imports")];
    if (spaceId) roots.push(this.deps.space(spaceId).folder);
    const spacesDir = join(this.deps.dataDir, "spaces");
    const inside = (root: string): boolean => {
      const r = existsSync(root) ? realpathSync(root) : resolve(root);
      return real === r || real.startsWith(r + sep);
    };
    // A workspace admin publishing from any space's exports folder.
    const exportsOf =
      !spaceId && existsSync(spacesDir)
        ? real.startsWith(realpathSync(spacesDir) + sep) && /[\\/]folder[\\/]exports[\\/]/.test(real)
        : false;
    if (!roots.some(inside) && !exportsOf) {
      throw new ApiError(
        "forbidden",
        `Packages can only be read from the space's folder or ${join(this.deps.dataDir, "imports")}. Copy the file there first.`,
      );
    }
    if (!statSync(real).isFile())
      throw new ApiError("invalid_input", `${path} is a folder, not a package file.`);
    return real;
  }

  private airGapped(): boolean {
    // Any endpoint answers the same way in air-gapped mode; the marketplace is the one this module owns.
    const answer = endpoint("marketplace", this.deps.config);
    return "off" in answer && answer.off === "air_gap";
  }

  async load(source: ExtensionSource, spaceId: string | undefined): Promise<Loaded> {
    let bytes: Uint8Array;
    switch (source.kind) {
      case "marketplace":
        bytes = await this.deps.marketplace.download(source.extensionId, source.version);
        break;
      case "catalogue":
        bytes = this.deps.catalogue.get(source.extensionId, source.version);
        break;
      case "file": {
        const real = this.allowedFile(source.path, spaceId);
        if (statSync(real).size > MAX_PACKAGE_FILE)
          throw new ApiError("invalid_input", "That file is larger than a package may be.");
        bytes = readFileSync(real);
        break;
      }
      case "url":
        if (this.airGapped()) {
          throw new ApiError(
            "unavailable_in_air_gap",
            "This organization is air-gapped, so packages can't be downloaded. Install from a file instead.",
          );
        }
        bytes = await downloadFromUrl(source.url, this.deps.fetch);
        break;
      case "upload":
        bytes = Buffer.from(source.packageBase64, "base64");
        if (bytes.length > MAX_PACKAGE_FILE)
          throw new ApiError("invalid_input", "That package is larger than a package may be.");
        break;
    }
    let pkg: ExtensionPackage;
    try {
      pkg = unpackExtension(bytes);
    } catch (err) {
      if (err instanceof ExtensionPackageError) throw new ApiError("invalid_input", err.message);
      throw err;
    }
    if (
      (source.kind === "marketplace" || source.kind === "catalogue") &&
      source.extensionId !== pkg.manifest.extensionId
    ) {
      throw new ApiError(
        "invalid_input",
        `Asked for ${source.extensionId} but the package is ${pkg.manifest.extensionId}.`,
      );
    }
    const signature = verifyManifestSignature(
      pkg.manifest,
      pkg.signature,
      this.deps.trustedKeys ?? MARKETPLACE_PUBLIC_KEYS,
    );
    return { bytes, pkg, signature, source };
  }

  // -- reading ------------------------------------------------------------------------------

  private installedIn(spaceId: string): InstalledExtensions {
    return new InstalledExtensions(this.deps.space(spaceId).db);
  }

  installed(spaceId: string): InstalledExtension[] {
    return this.installedIn(spaceId).all();
  }

  private trust(source: ExtensionSource): "marketplace" | "catalogue" | "other" {
    return source.kind === "marketplace" || source.kind === "catalogue" ? source.kind : "other";
  }

  private planFor(
    spaceId: string,
    loaded: Loaded,
    opts: { include?: readonly string[] | undefined; replaceExisting?: readonly string[] | undefined },
  ): Planned {
    const space = this.deps.space(spaceId);
    return planExtension({
      pkg: loaded.pkg,
      signature: loaded.signature,
      trustSource: this.trust(loaded.source),
      installed: this.installedIn(spaceId).get(loaded.pkg.manifest.extensionId),
      folder: new SpaceFolderFiles(space.folder),
      registryVersion: this.deps.registryVersion,
      include: opts.include,
      replaceExisting: opts.replaceExisting ?? [],
    });
  }

  async plan(spaceId: string, source: ExtensionSource): Promise<ExtensionPlan> {
    return this.planFor(spaceId, await this.load(source, spaceId), {}).plan;
  }

  // -- changing -----------------------------------------------------------------------------

  /** One change at a time per space, so two installs can't interleave their files. */
  private serial<T>(spaceId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(spaceId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.locks.set(
      spaceId,
      next.catch(() => undefined),
    );
    return next;
  }

  install(
    spaceId: string,
    source: ExtensionSource,
    opts: { include?: string[] | undefined; replaceExisting: string[]; expectedDigest?: string | undefined },
    actor: Actor,
  ) {
    return this.serial(spaceId, async () => {
      const loaded = await this.load(source, spaceId);
      const existing = this.installedIn(spaceId).get(loaded.pkg.manifest.extensionId);
      if (existing) {
        throw new ApiError(
          "conflict",
          `${loaded.pkg.manifest.extensionId} is already installed here (version ${existing.version}). Use extensions.update to change it, or remove it first.`,
        );
      }
      const planned = this.planFor(spaceId, loaded, opts);
      this.refuseIfBlocked(planned.plan, opts.expectedDigest);
      const result = this.apply(spaceId, loaded, planned, undefined, actor);
      return {
        extensionId: loaded.pkg.manifest.extensionId,
        version: loaded.pkg.manifest.version,
        written: result.written,
        onboarding: (loaded.pkg.manifest.onboarding?.steps ?? []).map((s) => ({
          id: s.id,
          name: s.name,
          required: s.required,
        })),
        automationsOff: result.written.filter((w) => w.kind === "automation").map((w) => w.id),
        resourceIds: result.written.map((w) => w.id),
      };
    });
  }

  update(
    spaceId: string,
    extensionId: string,
    opts: {
      source?: ExtensionSource | undefined;
      replaceExisting: string[];
      expectedDigest?: string | undefined;
    },
    actor: Actor,
  ) {
    return this.serial(spaceId, async () => {
      const existing = this.installedIn(spaceId).get(extensionId);
      if (!existing)
        throw new ApiError(
          "not_found",
          `${extensionId} isn't installed in this space. Use extensions.list to see what is.`,
        );
      const source = opts.source ?? existing.from;
      if (source.kind === "upload" && !opts.source) {
        throw new ApiError(
          "invalid_input",
          "This extension was installed from an uploaded file, so there's nowhere to look for a new version. Give a source.",
        );
      }
      const loaded = await this.load(source, spaceId);
      if (loaded.pkg.manifest.extensionId !== extensionId) {
        throw new ApiError(
          "invalid_input",
          `That package is ${loaded.pkg.manifest.extensionId}, not ${extensionId}.`,
        );
      }
      if (compareVersions(loaded.pkg.manifest.version, existing.version) < 0) {
        throw new ApiError(
          "conflict",
          `Version ${loaded.pkg.manifest.version} is older than the installed ${existing.version}. Remove the extension and install that version if you mean to go back.`,
        );
      }
      const planned = this.planFor(spaceId, loaded, { replaceExisting: opts.replaceExisting });
      this.refuseIfBlocked(planned.plan, opts.expectedDigest);
      const result = this.apply(spaceId, loaded, planned, existing, actor);
      return {
        extensionId,
        fromVersion: existing.version,
        version: loaded.pkg.manifest.version,
        replaced: planned.items.filter((i) => i.action === "replace").map((i) => i.resource.id),
        added: planned.items.filter((i) => i.action === "add").map((i) => i.resource.id),
        removed: planned.dropped.filter((d) => !d.modified).map((d) => d.recorded.id),
        kept: result.kept,
      };
    });
  }

  remove(spaceId: string, extensionId: string, opts: { removeModified: boolean }) {
    return this.serial(spaceId, async () => {
      const installed = this.installedIn(spaceId);
      const existing = installed.get(extensionId);
      if (!existing) throw new ApiError("not_found", `${extensionId} isn't installed in this space.`);
      const space = this.deps.space(spaceId);
      const folder = new SpaceFolderFiles(space.folder);
      const placement = new Placement(folder);
      const removed: string[] = [];
      const kept: { id: string; path: string }[] = [];
      try {
        for (const rec of existing.resources) {
          const ref: ResourceRef = { id: rec.id, kind: rec.kind, path: rec.path };
          const current = folder.hashOf(extensionId, ref);
          if (current === null) {
            removed.push(rec.id);
          } else if (current === rec.hash || opts.removeModified) {
            placement.remove(extensionId, ref);
            removed.push(rec.id);
          } else {
            kept.push({ id: rec.id, path: rec.destination });
          }
        }
        space.db.transaction(() => installed.delete(extensionId));
        placement.commit();
      } catch (err) {
        placement.rollback();
        throw err;
      }
      return { removed, kept, version: existing.version };
    });
  }

  private refuseIfBlocked(plan: ExtensionPlan, expectedDigest: string | undefined): void {
    if (expectedDigest && expectedDigest !== plan.digest) {
      throw new ApiError(
        "conflict",
        "The package changed since you reviewed its plan. Read the plan again before installing.",
      );
    }
    if (plan.blockers.length > 0) {
      throw new ApiError("conflict", `Can't install ${plan.extensionId}: ${plan.blockers.join(" ")}`, {
        blockers: plan.blockers,
      });
    }
  }

  /** Carries a plan out: writes files, records the install, and puts everything back if anything fails. */
  private apply(
    spaceId: string,
    loaded: Loaded,
    planned: Planned,
    existing: InstalledExtension | undefined,
    actor: Actor,
  ) {
    const space = this.deps.space(spaceId);
    const folder = new SpaceFolderFiles(space.folder);
    const placement = new Placement(folder);
    const m = loaded.pkg.manifest;
    const records: InstalledResource[] = [];
    const written: { id: string; kind: ResourceRef["kind"]; path: string }[] = [];
    const kept: { id: string; proposedAt: string | null }[] = [];
    try {
      for (const item of planned.items) {
        const r = item.resource;
        const ref: ResourceRef = { id: r.id, kind: r.kind, path: r.path };
        const destination = destinationOf(m.extensionId, ref);
        if (item.action === "add" || item.action === "replace") {
          const files = relativeFiles(r, item.files);
          if (r.kind === "instructions") {
            const first = files[0];
            placement.writeInstructions(
              m.extensionId,
              r.id,
              m.name,
              Buffer.from(first?.data ?? new Uint8Array()).toString("utf8"),
            );
          } else {
            placement.writeResource(m.extensionId, ref, files, { thirdParty: true });
          }
          written.push({ id: r.id, kind: r.kind, path: destination });
          const hash = hashAfterWrite(folder, m.extensionId, ref);
          records.push({ id: r.id, kind: r.kind, path: r.path, destination, hash, packageHash: r.hash });
        } else if (item.action === "unchanged" && item.recorded) {
          records.push(item.recorded);
        } else if (item.action === "keep" && item.recorded) {
          // Still the extension's, still modified: the old hash keeps it that way for the next update.
          records.push(item.recorded);
          if (folder.hashOf(m.extensionId, ref) !== null) {
            kept.push({
              id: r.id,
              proposedAt: this.propose(spaceId, placement, m.extensionId, m.version, r, item.files),
            });
          }
        }
      }
      for (const d of planned.dropped) {
        const ref: ResourceRef = { id: d.recorded.id, kind: d.recorded.kind, path: d.recorded.path };
        if (!d.modified) placement.remove(m.extensionId, ref);
        else kept.push({ id: d.recorded.id, proposedAt: null });
      }
      space.db.transaction(() => {
        new InstalledExtensions(space.db).save({
          extensionId: m.extensionId,
          version: m.version,
          from: stripVersion(loaded.source),
          name: m.name,
          description: m.description,
          license: m.license,
          publisher: loaded.signature.publisher,
          signatureOk: loaded.signature.ok,
          resources: records,
          installedBy: actor.personId ?? existing?.installedBy ?? null,
          installedAt: this.clock().toISOString(),
        });
      });
      placement.commit();
    } catch (err) {
      placement.rollback();
      throw err;
    }
    return { written, kept };
  }

  private propose(
    spaceId: string,
    placement: Placement,
    extensionId: string,
    version: string,
    r: ExtensionResource,
    files: PackageFile[],
  ): string | null {
    const relative = relativeFiles(r, files);
    if (r.kind === "skill") {
      const skill = r.path.split("/")[1] ?? r.id;
      if (this.deps.proposeSkillRevision?.(spaceId, skill, relative)) return null;
    }
    // A single file goes in under its own name inside a folder named for the resource.
    const where = `extensions/${extensionId}/proposed/${version}/${r.path.replace(/\/$/, "")}`;
    return placement.writeProposal(where, relative);
  }

  // -- the catalogue and marketplace ---------------------------------------------------------

  async list(spaceId: string, from: "installed" | "catalogue" | "marketplace", query: string | undefined) {
    const installed = this.installedIn(spaceId).all();
    const have = new Map(installed.map((i) => [i.extensionId, i.version]));
    const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (text: string) => words.every((w) => text.toLowerCase().includes(w));
    if (from === "installed") {
      return {
        unavailable: null,
        items: installed
          .filter((i) => matches(`${i.extensionId} ${i.name} ${i.description}`))
          .map((i) => ({
            extensionId: i.extensionId,
            version: i.version,
            name: i.name,
            description: i.description,
            license: i.license,
            where: "installed" as const,
            publisher: i.publisher,
            signatureOk: i.signatureOk,
            installedVersion: i.version,
            installCount: null,
          })),
      };
    }
    if (from === "catalogue") {
      return {
        unavailable: null,
        items: this.deps.catalogue.list(query).map((e) => ({
          extensionId: e.manifest.extensionId,
          version: e.manifest.version,
          name: e.manifest.name,
          description: e.manifest.description,
          license: e.manifest.license,
          where: "catalogue" as const,
          publisher: null,
          signatureOk: null,
          installedVersion: have.get(e.manifest.extensionId) ?? null,
          installCount: null,
        })),
      };
    }
    const available = this.deps.marketplace.available();
    if ("reason" in available) return { unavailable: available.reason, items: [] };
    try {
      const page = await this.deps.marketplace.list(query);
      return {
        unavailable: null,
        items: page.items.map((l) => ({
          extensionId: l.manifest.extensionId,
          version: l.manifest.version,
          name: l.manifest.name,
          description: l.manifest.description,
          license: l.manifest.license,
          where: "marketplace" as const,
          publisher: l.publisher,
          // Only a downloaded package can be checked against the marketplace key.
          signatureOk: null,
          installedVersion: have.get(l.manifest.extensionId) ?? null,
          installCount: l.installCount,
        })),
      };
    } catch (err) {
      if (err instanceof ApiError && (err.code === "unavailable" || err.code === "unavailable_in_air_gap")) {
        return { unavailable: err.message, items: [] };
      }
      throw err;
    }
  }

  async publish(source: ExtensionSource, actor: Actor) {
    if (source.kind === "catalogue") {
      throw new ApiError("invalid_input", "That package is already in the organization catalogue.");
    }
    const loaded = await this.load(source, undefined);
    const { pkg, replaced } = this.deps.catalogue.publish(loaded.bytes, actor.personId);
    return { extensionId: pkg.manifest.extensionId, version: pkg.manifest.version, replaced };
  }

  // -- exporting ----------------------------------------------------------------------------

  export(spaceId: string, input: ExportInput, saveAs: string | undefined) {
    const space = this.deps.space(spaceId);
    const packed = exportFromFolder(space.folder, input, this.deps.registryVersion);
    let savedAs: string | null = null;
    if (saveAs) {
      const rel = `exports/${saveAs}`;
      const folder = new SpaceFolderFiles(space.folder);
      folder.assertNoLinks(rel);
      const target = join(space.folder, "exports", saveAs);
      mkdirShared(dirname(target), space.folder);
      writeFileSync(target, packed.bytes);
      shareInSpace(target);
      savedAs = `/space/${rel}`;
    }
    return {
      extensionId: packed.manifest.extensionId,
      version: packed.manifest.version,
      digest: packed.digest,
      resources: packed.resources,
      bytes: packed.bytes.length,
      warnings: packed.warnings,
      savedAs,
      packageBase64: savedAs ? null : Buffer.from(packed.bytes).toString("base64"),
    };
  }
}

function stripVersion(source: ExtensionSource): ExtensionSource {
  if (source.kind === "marketplace" || source.kind === "catalogue") {
    return { kind: source.kind, extensionId: source.extensionId };
  }
  // Uploaded bytes aren't kept; update asks for a source.
  return source.kind === "upload" ? { kind: "upload", packageBase64: "" } : source;
}

function hashAfterWrite(folder: SpaceFolderFiles, extensionId: string, ref: ResourceRef): string {
  const hash = folder.hashOf(extensionId, ref);
  if (hash === null)
    throw new ApiError("internal", `${ref.id} wasn't found after it was written. Nothing was installed.`);
  return hash;
}
