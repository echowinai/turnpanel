import { ApiError } from "@turnpanel/api";
import {
  compareVersions,
  type ExtensionManifest,
  type ExtensionPackage,
  unpackExtension,
} from "@turnpanel/extension-contract";
import type { Database } from "../storage/database.js";

interface Row {
  extension_id: string;
  version: string;
  package: Uint8Array;
  published_by: string | null;
  published_at: string;
}

export interface CatalogueEntry {
  manifest: ExtensionManifest;
  publishedBy: string | null;
  publishedAt: string;
}

/** The workspace's private catalogue, in the cluster directory (extensions.md §3). Nothing leaves the workspace. */
export class ExtensionCatalogue {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Adds a package, or replaces the same version. Returns whether it replaced one. */
  publish(bytes: Uint8Array, publishedBy: string | undefined): { pkg: ExtensionPackage; replaced: boolean } {
    const pkg = unpackExtension(bytes);
    const { extensionId, version } = pkg.manifest;
    const replaced =
      this.db.get("select 1 as x from extension_catalog where extension_id = ? and version = ?", [
        extensionId,
        version,
      ]) !== undefined;
    this.db.run(
      `insert into extension_catalog (extension_id, version, package, published_by, published_at)
       values (?, ?, ?, ?, ?)
       on conflict (extension_id, version) do update set
         package = excluded.package, published_by = excluded.published_by, published_at = excluded.published_at`,
      [extensionId, version, bytes, publishedBy ?? null, this.clock().toISOString()],
    );
    return { pkg, replaced };
  }

  /** One entry per extension, at its newest version. */
  list(query?: string): CatalogueEntry[] {
    const rows = this.db.all<Row>("select * from extension_catalog");
    const newest = new Map<string, Row>();
    for (const row of rows) {
      const have = newest.get(row.extension_id);
      if (!have || compareVersions(row.version, have.version) > 0) newest.set(row.extension_id, row);
    }
    const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const out: CatalogueEntry[] = [];
    for (const row of [...newest.values()].sort((a, b) => a.extension_id.localeCompare(b.extension_id))) {
      try {
        const { manifest } = unpackExtension(row.package);
        const text = `${manifest.extensionId} ${manifest.name} ${manifest.description}`.toLowerCase();
        if (words.every((w) => text.includes(w)))
          out.push({ manifest, publishedBy: row.published_by, publishedAt: row.published_at });
      } catch {
        // A damaged package is skipped here; installing it reports why.
      }
    }
    return out;
  }

  /** The bytes of a version, or of the newest when none is named. */
  get(extensionId: string, version?: string): Uint8Array {
    const rows = this.db.all<Row>("select * from extension_catalog where extension_id = ?", [extensionId]);
    const row = version
      ? rows.find((r) => r.version === version)
      : rows.sort((a, b) => compareVersions(b.version, a.version))[0];
    if (!row) {
      throw new ApiError(
        "not_found",
        version
          ? `The organization catalogue has no ${extensionId} version ${version}. Use extensions.list with from=catalogue.`
          : `The organization catalogue has no extension called ${extensionId}. Use extensions.list with from=catalogue.`,
      );
    }
    return row.package;
  }

  newestVersion(extensionId: string): string | undefined {
    const rows = this.db.all<{ version: string }>(
      "select version from extension_catalog where extension_id = ?",
      [extensionId],
    );
    return rows.map((r) => r.version).sort((a, b) => compareVersions(b, a))[0];
  }
}
