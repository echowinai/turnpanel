import { type AccessClass, type AnyTool, ApiError, type AuditRecordInput, findTool } from "@turnpanel/api";
import type {
  AuditPolicy,
  AuditSink,
  AuditSinkFactory,
  EnterpriseModule,
  EnterpriseTool,
  IdentityProvider,
  MigrationSet,
  RoleDefinition,
  SettingsPageRef,
} from "@turnpanel/api/enterprise";
import { registerFeatures } from "@turnpanel/edition";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";

/**
 * The seam Enterprise packages register at (editions.md §3). Server Edition defines it and tests every
 * point with a fake module; it holds no Enterprise code. A module is checked in full before any of
 * it is registered, so a refused module leaves nothing behind.
 */

export class EnterpriseModuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnterpriseModuleError";
  }
}

export interface EnterpriseRegistryOptions {
  /** The server's own version. A module must be exactly this. */
  serverVersion: string;
  /** Records `module.loaded`. */
  audit?: { record(input: AuditRecordInput): unknown };
}

/** Built-in roles a module may not redefine. */
const BUILT_IN_ROLES = new Set(["owner", "admin", "member"]);
/** Access classes a module's role may not hold: administering is what the built-in admin role is for. */
const FORBIDDEN_ROLE_ACCESS: ReadonlySet<AccessClass> = new Set(["workspace_admin", "space_admin"]);
const MODULE_NAME = /^(@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SQL_OBJECT =
  /\b(create|alter|drop)\s+(?:unique\s+)?(table|index|view|trigger)\s+(?:if\s+(?:not\s+)?exists\s+)?"?(\w+)"?(?:[^;]*?\bon\s+"?(\w+)"?)?/gi;

/** The names a migration creates, alters or drops, so a module can be held to `ee_*`. */
function touchedObjects(sql: string): string[] {
  const names: string[] = [];
  for (const m of sql.matchAll(SQL_OBJECT)) {
    names.push(m[3] ?? "");
    if (m[4]) names.push(m[4]);
  }
  return names;
}

function checkMigrations(module: string, set: MigrationSet): void {
  set.files.forEach((file, i) => {
    if (file.version !== i + 1) {
      throw new EnterpriseModuleError(
        `${module}'s migrations must be numbered 1, 2, 3 without gaps; found ${file.version} at position ${i + 1}.`,
      );
    }
    if (/\b(attach|detach|pragma|load_extension|vacuum)\b/i.test(file.sql)) {
      throw new EnterpriseModuleError(
        `${module}'s migration ${file.name} uses a statement that changes the whole database. Migrations may only create and change the module's own ee_ tables.`,
      );
    }
    for (const name of touchedObjects(file.sql)) {
      if (!name.startsWith("ee_")) {
        throw new EnterpriseModuleError(
          `${module}'s migration ${file.name} touches ${name}. Every table a module creates or changes must be named ee_<something>.`,
        );
      }
    }
  });
}

export class EnterpriseRegistry {
  private readonly loaded: { name: string; version: string }[] = [];
  private readonly providers = new Map<string, IdentityProvider>();
  private readonly sinks = new Map<string, AuditSinkFactory>();
  private readonly policies = new Map<string, AuditPolicy>();
  private readonly roleDefs = new Map<string, RoleDefinition>();
  private readonly toolImpls = new Map<string, EnterpriseTool>();
  private readonly pages = new Map<string, SettingsPageRef>();
  private readonly migrationSets = new Map<string, MigrationSet>();

  constructor(private readonly options: EnterpriseRegistryOptions) {}

  register(m: EnterpriseModule): void {
    this.validate(m);
    // Nothing above changed anything, so what follows can't half-register a module.
    for (const p of m.identityProviders ?? []) this.providers.set(p.id, p);
    for (const s of m.auditSinks ?? []) this.sinks.set(s.type, s);
    for (const p of m.auditPolicies ?? []) this.policies.set(p.id, p);
    for (const r of m.roles ?? []) this.roleDefs.set(r.id, r);
    for (const t of m.tools ?? []) this.toolImpls.set(t.definition.name, t);
    for (const p of m.settingsPages ?? []) this.pages.set(p.id, p);
    if (m.migrations) this.migrationSets.set(m.name, m.migrations);
    this.loaded.push({ name: m.name, version: m.version });
    if (m.features?.length) {
      // A module that offers features without a licence can't have them switched on.
      registerFeatures(m.features, m.licence ?? { covers: () => "no_licence" });
    }
    this.options.audit?.record({
      actor: { type: "system", id: "enterprise-modules" },
      action: "module.loaded",
      outcome: "success",
      target: { type: "module", name: m.name },
      details: { name: m.name, version: m.version },
    });
  }

  private validate(m: EnterpriseModule): void {
    if (!m.name || !MODULE_NAME.test(m.name))
      throw new EnterpriseModuleError(`"${m.name}" isn't a valid module name.`);
    if (this.loaded.some((l) => l.name === m.name))
      throw new EnterpriseModuleError(`The module ${m.name} is already registered.`);
    if (m.version !== this.options.serverVersion) {
      throw new EnterpriseModuleError(
        `The module ${m.name} is version ${m.version}, but this server is version ${this.options.serverVersion}. Use an Enterprise image built from the same version as the Server Edition image.`,
      );
    }
    const dupe = (kind: string, id: string, taken: boolean) => {
      if (taken)
        throw new EnterpriseModuleError(
          `${m.name} registers a ${kind} called ${id}, which is already registered.`,
        );
    };
    const seen = new Set<string>();
    const once = (kind: string, id: string, existing: boolean) => {
      dupe(kind, id, existing || seen.has(`${kind}:${id}`));
      seen.add(`${kind}:${id}`);
    };
    for (const p of m.identityProviders ?? []) {
      if (!/^(oidc|saml):.+/.test(p.id))
        throw new EnterpriseModuleError(
          `The identity provider id ${p.id} must look like "oidc:<issuer>" or "saml:<entity>". "local" belongs to the core.`,
        );
      once("identity provider", p.id, this.providers.has(p.id));
    }
    for (const s of m.auditSinks ?? []) once("audit sink type", s.type, this.sinks.has(s.type));
    for (const p of m.auditPolicies ?? []) once("audit policy", p.id, this.policies.has(p.id));
    for (const r of m.roles ?? []) {
      if (BUILT_IN_ROLES.has(r.id))
        throw new EnterpriseModuleError(`${m.name} can't redefine the built-in role ${r.id}.`);
      const beyond = r.access.find((a) => FORBIDDEN_ROLE_ACCESS.has(a));
      if (beyond)
        throw new EnterpriseModuleError(
          `The role ${r.id} asks for ${beyond}. Roles can't administer; give the person the admin role instead.`,
        );
      once("role", r.id, this.roleDefs.has(r.id));
    }
    for (const t of m.tools ?? []) {
      const name = t.definition.name;
      if (findTool(name))
        throw new EnterpriseModuleError(
          `${m.name} registers a tool called ${name}, which TurnPanel already has.`,
        );
      if (typeof t.handler !== "function")
        throw new EnterpriseModuleError(`The tool ${name} has no handler.`);
      once("tool", name, this.toolImpls.has(name));
    }
    for (const p of m.settingsPages ?? []) {
      if (!/^[a-z0-9-]+$/.test(p.route))
        throw new EnterpriseModuleError(
          `The settings page ${p.id} has a route that isn't plain lower case letters, digits and dashes.`,
        );
      once("settings page", p.id, this.pages.has(p.id));
    }
    if (m.migrations) checkMigrations(m.name, m.migrations);
  }

  // -- what the core reads --------------------------------------------------------------------

  modules(): readonly { name: string; version: string }[] {
    return this.loaded;
  }

  identityProviders(): IdentityProvider[] {
    return [...this.providers.values()];
  }

  identityProvider(id: string): IdentityProvider | undefined {
    return this.providers.get(id);
  }

  auditSinkTypes(): { type: string; label: string }[] {
    return [...this.sinks.values()].map((s) => ({ type: s.type, label: s.label }));
  }

  /** Makes a sink from saved settings. A sink that can't be made says what to fix. */
  createAuditSink(type: string, settings: Readonly<Record<string, unknown>>): AuditSink {
    const factory = this.sinks.get(type);
    if (!factory) throw new ApiError("not_found", `There is no audit sink of type ${type} in this edition.`);
    return factory.create(settings);
  }

  /** The core's deletion job asks every policy before it deletes. One refusal is enough. */
  mayDeleteAudit(range: { from: string; to: string }): { allowed: boolean; reasons: string[] } {
    const reasons: string[] = [];
    for (const policy of this.policies.values()) {
      const answer = policy.mayDelete(range);
      if (!answer.allowed) reasons.push(`${policy.id}: ${answer.reason}`);
    }
    return { allowed: reasons.length === 0, reasons };
  }

  roles(): RoleDefinition[] {
    return [...this.roleDefs.values()];
  }

  settingsPages(): SettingsPageRef[] {
    return [...this.pages.values()];
  }

  /** The tool definitions to add to the tool list the registry is built with. */
  toolDefinitions(): AnyTool[] {
    return [...this.toolImpls.values()].map((t) => t.definition);
  }

  /** Binds each module tool's handler. Call after the registry was built with `toolDefinitions()`. */
  implementTools(registry: ToolRegistry): void {
    for (const t of this.toolImpls.values()) {
      registry.implement(t.definition, (input, ctx) => t.handler(input, ctx));
    }
  }

  /**
   * Applies every module's pending migrations to the cluster directory. The runner keeps its own
   * record in `ee_migrations`, so modules never touch the core's `schema_migrations`.
   */
  applyMigrations(db: Database): void {
    if (this.migrationSets.size === 0) return;
    db.exec(
      "create table if not exists ee_migrations (module text not null, version integer not null, name text not null, applied_at text not null, primary key (module, version))",
    );
    for (const [module, set] of this.migrationSets) {
      const done =
        db.get<{ version: number | null }>(
          "select max(version) as version from ee_migrations where module = ?",
          [module],
        )?.version ?? 0;
      if (done > set.files.length) {
        throw new EnterpriseModuleError(
          `The directory has ${module} at schema version ${done}, but this ${module} only knows up to ${set.files.length}. It was written by a newer version. Update the module.`,
        );
      }
      for (const file of set.files.filter((f) => f.version > done)) {
        db.transaction(() => {
          db.exec(file.sql);
          db.run("insert into ee_migrations (module, version, name, applied_at) values (?, ?, ?, ?)", [
            module,
            file.version,
            file.name,
            new Date().toISOString(),
          ]);
        });
      }
    }
  }
}

// -- registering from a module -------------------------------------------------------------------

let active: EnterpriseRegistry | undefined;

/**
 * What an Enterprise package calls when the server loads it (editions.md §3). It works only while the
 * server is loading modules; calling it at any other time is a mistake worth a clear error.
 */
export function registerEnterpriseModule(m: EnterpriseModule): void {
  if (!active) {
    throw new EnterpriseModuleError(
      "registerEnterpriseModule was called outside module loading. Enterprise modules register when the server starts them.",
    );
  }
  active.register(m);
}

export interface LoadOptions {
  registry: EnterpriseRegistry;
  /** `modules` from config (TURNPANEL_MODULES). */
  names: readonly string[];
  /** Replaces `import()`, for tests. */
  importer?: (name: string) => Promise<Record<string, unknown>>;
}

/**
 * Loads the modules named in the configuration by dynamic import. A module registers itself while it
 * is imported, or exports a default module (or a function returning one). Any problem stops startup
 * with a message, because an Enterprise image that silently lacks its audit sinks is worse than one
 * that doesn't start.
 */
export async function loadEnterpriseModules(opts: LoadOptions): Promise<void> {
  const importer = opts.importer ?? ((name: string) => import(name) as Promise<Record<string, unknown>>);
  for (const name of opts.names) {
    // Only package names: no paths, no URLs, nothing that would import an arbitrary file.
    if (!MODULE_NAME.test(name)) {
      throw new EnterpriseModuleError(
        `"${name}" in the modules setting isn't a package name. Use names like @example/enterprise-sso.`,
      );
    }
    const before = opts.registry.modules().length;
    let ns: Record<string, unknown>;
    active = opts.registry;
    try {
      try {
        ns = await importer(name);
      } catch (err) {
        if (err instanceof EnterpriseModuleError) throw err;
        throw new EnterpriseModuleError(`The module ${name} couldn't be loaded: ${(err as Error).message}`);
      }
      const exported = typeof ns.default === "function" ? await (ns.default as () => unknown)() : ns.default;
      if (exported && typeof exported === "object") opts.registry.register(exported as EnterpriseModule);
    } finally {
      active = undefined;
    }
    if (opts.registry.modules().length === before) {
      throw new EnterpriseModuleError(
        `The module ${name} loaded but didn't register anything. It should call registerEnterpriseModule or export a module as its default.`,
      );
    }
  }
}
