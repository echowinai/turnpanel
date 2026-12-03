import type { Database } from "../storage/database.js";
import { type AppManifest, appManifest } from "./manifest.js";

export interface Grants {
  capabilities: string[];
  grantedBy: string | null;
  grantedAt: string;
  manifestHash: string;
}

export interface InstalledApp {
  id: string;
  version: string;
  manifest: AppManifest;
  grants: Grants;
  installedBy: string | null;
  installedAt: string;
  enabled: boolean;
}

interface Row {
  id: string;
  version: string;
  manifest: string;
  grants: string;
  installed_by: string | null;
  installed_at: string;
  enabled: number;
}

function fromRow(r: Row): InstalledApp | undefined {
  const manifest = appManifest.safeParse(JSON.parse(r.manifest));
  if (!manifest.success) return undefined;
  const grants = JSON.parse(r.grants) as Partial<Grants>;
  return {
    id: r.id,
    version: r.version,
    manifest: manifest.data,
    grants: {
      capabilities: grants.capabilities ?? ["storage"],
      grantedBy: grants.grantedBy ?? null,
      grantedAt: grants.grantedAt ?? r.installed_at,
      manifestHash: grants.manifestHash ?? "",
    },
    installedBy: r.installed_by,
    installedAt: r.installed_at,
    enabled: r.enabled === 1,
  };
}

/** The `apps` table of one space (data-schemas.md §3): which apps are installed and what they were granted. */
export class AppStore {
  constructor(private readonly db: Database) {}

  get(id: string): InstalledApp | undefined {
    const row = this.db.get<Row>("select * from apps where id = ?", [id]);
    return row ? fromRow(row) : undefined;
  }

  list(): InstalledApp[] {
    return this.db.all<Row>("select * from apps order by installed_at, id").flatMap((r) => {
      const app = fromRow(r);
      return app ? [app] : [];
    });
  }

  save(app: InstalledApp): void {
    this.db.run(
      `insert into apps (id, version, manifest, grants, installed_by, installed_at, enabled) values (?, ?, ?, ?, ?, ?, ?)
       on conflict (id) do update set version = excluded.version, manifest = excluded.manifest, grants = excluded.grants, enabled = excluded.enabled`,
      [
        app.id,
        app.version,
        JSON.stringify(app.manifest),
        JSON.stringify(app.grants),
        app.installedBy,
        app.installedAt,
        app.enabled ? 1 : 0,
      ],
    );
  }

  /** The app a person made their Home app in this space (apps.md section 3a), if it is still installed. */
  home(personId: string): string | null {
    return (
      this.db.get<{ app_id: string }>("select app_id from app_home where user_id = ?", [personId])?.app_id ??
      null
    );
  }

  /** Makes an app the person's Home app, replacing any other, or clears it with null. */
  setHome(personId: string, appId: string | null, at: string): void {
    if (appId === null) {
      this.db.run("delete from app_home where user_id = ?", [personId]);
      return;
    }
    this.db.run(
      `insert into app_home (user_id, app_id, set_at) values (?, ?, ?)
       on conflict (user_id) do update set app_id = excluded.app_id, set_at = excluded.set_at`,
      [personId, appId, at],
    );
  }

  /** Deletes the row; the person-scope values and Home app choices go with it (foreign key). */
  delete(id: string): void {
    this.db.run("delete from apps where id = ?", [id]);
  }
}
