import { integrationTools, newId } from "@turnpanel/api";
import { type Database, readJson } from "../storage/database.js";
import type { RouteKind } from "./catalogue.js";

type IntegrationSettings = integrationTools.IntegrationSettings;
const integrationSettings = integrationTools.integrationSettings;

export type ConnectionState = "connected" | "needs_authorization" | "failing" | "disabled";

export interface ConnectionRow {
  id: string;
  target: string;
  route: string;
  kind: RouteKind;
  /** `space`, or the id of the person it belongs to. */
  owner: string;
  settings: IntegrationSettings;
  state: ConnectionState;
  /** It needs sign-in because the server refused its stored key. Cleared by any other change of state. */
  keyRefused: boolean;
  lastUsedAt: string | null;
  createdBy: string | null;
  createdAt: string;
}

interface Raw {
  id: string;
  target: string;
  route: string;
  kind: RouteKind;
  owner: string;
  settings: string;
  state: ConnectionState;
  key_refused: number;
  last_used_at: string | null;
  created_by: string | null;
  created_at: string;
}

function toRow(r: Raw): ConnectionRow {
  return {
    id: r.id,
    target: r.target,
    route: r.route,
    kind: r.kind,
    owner: r.owner,
    settings: readJson(integrationSettings, r.settings, "integrations.settings"),
    state: r.state,
    keyRefused: r.key_refused === 1,
    lastUsedAt: r.last_used_at,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

/** The `integrations` table of one space database (integrations.md §7). */
export class ConnectionStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  list(): ConnectionRow[] {
    return this.db.all<Raw>("select * from integrations order by created_at, id").map(toRow);
  }

  get(id: string): ConnectionRow | undefined {
    const r = this.db.get<Raw>("select * from integrations where id = ?", [id]);
    return r ? toRow(r) : undefined;
  }

  insert(
    input: Omit<ConnectionRow, "id" | "createdAt" | "lastUsedAt" | "state" | "keyRefused">,
  ): ConnectionRow {
    const id = newId("integration");
    const now = this.clock().toISOString();
    this.db.run(
      `insert into integrations (id, target, route, kind, owner, settings, state, created_by, created_at)
       values (?, ?, ?, ?, ?, ?, 'needs_authorization', ?, ?)`,
      [
        id,
        input.target,
        input.route,
        input.kind,
        input.owner,
        JSON.stringify(input.settings),
        input.createdBy,
        now,
      ],
    );
    return this.require(id);
  }

  setSettings(id: string, settings: ConnectionRow["settings"]): void {
    this.db.run("update integrations set settings = ? where id = ?", [JSON.stringify(settings), id]);
  }

  setState(id: string, state: ConnectionState, keyRefused = false): void {
    this.db.run("update integrations set state = ?, key_refused = ? where id = ?", [
      state,
      keyRefused ? 1 : 0,
      id,
    ]);
  }

  touch(id: string): void {
    this.db.run("update integrations set last_used_at = ? where id = ?", [this.clock().toISOString(), id]);
  }

  delete(id: string): void {
    this.db.run("delete from integrations where id = ?", [id]);
  }

  private require(id: string): ConnectionRow {
    const row = this.get(id);
    if (!row) throw new Error(`Connection ${id} was not saved.`);
    return row;
  }
}

export interface TemplateRow {
  id: string;
  target: string;
  route: string;
  settings: IntegrationSettings;
  createdBy: string | null;
}

/** Workspace templates in the cluster directory: a route with its non-secret settings, no credentials (integrations.md §2). */
export class TemplateStore {
  constructor(private readonly db: Database) {}

  list(): TemplateRow[] {
    return this.db
      .all<{ id: string; target: string; route: string; settings: string; created_by: string | null }>(
        "select * from integration_templates order by target, id",
      )
      .map((r) => ({
        id: r.id,
        target: r.target,
        route: r.route,
        settings: readJson(integrationSettings, r.settings, "integration_templates.settings"),
        createdBy: r.created_by,
      }));
  }

  get(id: string): TemplateRow | undefined {
    return this.list().find((t) => t.id === id);
  }

  set(input: {
    id?: string;
    target: string;
    route: string;
    settings: IntegrationSettings;
    by: string;
  }): string {
    const id = input.id ?? newId("integration");
    const settings = JSON.stringify(input.settings);
    const existing = this.db.get("select 1 as x from integration_templates where id = ?", [id]);
    if (existing) {
      this.db.run("update integration_templates set target = ?, route = ?, settings = ? where id = ?", [
        input.target,
        input.route,
        settings,
        id,
      ]);
    } else {
      this.db.run(
        "insert into integration_templates (id, target, route, settings, created_by) values (?, ?, ?, ?, ?)",
        [id, input.target, input.route, settings, input.by],
      );
    }
    return id;
  }

  delete(id: string): boolean {
    return this.db.run("delete from integration_templates where id = ?", [id]).changes > 0;
  }
}
