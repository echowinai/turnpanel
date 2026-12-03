import { extensionTools } from "@turnpanel/api";
import { z } from "zod";
import type { Database } from "../storage/database.js";

type ExtensionSource = extensionTools.ExtensionSource;
const extensionResourceKind = extensionTools.extensionResourceKind;

/** One resource as installed (`extensions_installed.resources`). */
export const installedResource = z.object({
  id: z.string(),
  kind: extensionResourceKind,
  /** The package path, so the resource can be located again. */
  path: z.string(),
  /** Where it landed, relative to the space folder. */
  destination: z.string(),
  /** The hash of what was on disk right after install; a different hash later means the space changed it. */
  hash: z.string(),
  /** The package's own hash for it, to tell whether a new version changes it. */
  packageHash: z.string(),
});
export type InstalledResource = z.infer<typeof installedResource>;

/** What the `source` column holds: where it came from and enough of the manifest to list it without the package. */
export const installedOrigin = z.object({
  from: z.unknown(),
  name: z.string(),
  description: z.string(),
  license: z.string(),
  publisher: z.string().nullable(),
});

export interface InstalledExtension {
  extensionId: string;
  version: string;
  /** How it was found, without a version, so update can look again. */
  from: ExtensionSource;
  name: string;
  description: string;
  license: string;
  publisher: string | null;
  signatureOk: boolean;
  resources: InstalledResource[];
  installedBy: string | null;
  installedAt: string;
}

interface Row {
  extension_id: string;
  version: string;
  source: string;
  signature_ok: number;
  resources: string;
  installed_by: string | null;
  installed_at: string;
}

function fromRow(r: Row): InstalledExtension {
  const origin = installedOrigin.parse(JSON.parse(r.source));
  return {
    extensionId: r.extension_id,
    version: r.version,
    from: origin.from as ExtensionSource,
    name: origin.name,
    description: origin.description,
    license: origin.license,
    publisher: origin.publisher,
    signatureOk: r.signature_ok === 1,
    resources: z.array(installedResource).parse(JSON.parse(r.resources)),
    installedBy: r.installed_by,
    installedAt: r.installed_at,
  };
}

/** The space database's `extensions_installed` table. */
export class InstalledExtensions {
  constructor(private readonly db: Database) {}

  all(): InstalledExtension[] {
    return this.db.all<Row>("select * from extensions_installed order by extension_id").map(fromRow);
  }

  get(extensionId: string): InstalledExtension | undefined {
    const row = this.db.get<Row>("select * from extensions_installed where extension_id = ?", [extensionId]);
    return row ? fromRow(row) : undefined;
  }

  save(e: InstalledExtension): void {
    this.db.run(
      `insert into extensions_installed (extension_id, version, source, signature_ok, resources, installed_by, installed_at)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict (extension_id) do update set
         version = excluded.version, source = excluded.source, signature_ok = excluded.signature_ok,
         resources = excluded.resources, installed_by = excluded.installed_by, installed_at = excluded.installed_at`,
      [
        e.extensionId,
        e.version,
        JSON.stringify({
          from: e.from,
          name: e.name,
          description: e.description,
          license: e.license,
          publisher: e.publisher,
        }),
        e.signatureOk ? 1 : 0,
        JSON.stringify(e.resources),
        e.installedBy,
        e.installedAt,
      ],
    );
  }

  delete(extensionId: string): void {
    this.db.run("delete from extensions_installed where extension_id = ?", [extensionId]);
  }
}
