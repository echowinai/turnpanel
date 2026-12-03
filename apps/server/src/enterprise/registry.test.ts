import { defineTool, exposedTo } from "@turnpanel/api";
import type { EnterpriseModule, EnterpriseToolContext } from "@turnpanel/api/enterprise";
import { edition, has, resetEdition, why } from "@turnpanel/edition";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import {
  EnterpriseModuleError,
  EnterpriseRegistry,
  loadEnterpriseModules,
  registerEnterpriseModule,
} from "./registry.js";

afterEach(resetEdition);

const VERSION = "0.0.0";

const whoAmI = defineTool({
  name: "enterprise.whoAmI",
  description: "Says who is asking. A fake module's tool.",
  input: z.object({}),
  output: z.object({ person: z.string().nullable() }),
  access: "workspace_admin",
  exposure: exposedTo("session"),
  scope: "workspace",
});

/** A fake Enterprise module that uses every extension point. */
function fakeModule(over: Partial<EnterpriseModule> = {}, delivered: unknown[][] = []): EnterpriseModule {
  return {
    name: "@example/enterprise-fake",
    version: VERSION,
    features: ["sso", "audit_streams", "audit_retention", "legal_hold", "auditor_role"],
    licence: { covers: (f) => (f === "audit_streams" ? "licence_expired" : null) },
    identityProviders: [
      {
        id: "oidc:https://login.example.org",
        label: "Example SSO",
        async start(req) {
          return { url: `https://login.example.org/auth?state=${req.state}` };
        },
        async finish(req) {
          return {
            provider: "oidc:https://login.example.org",
            subject: req.params.sub ?? "s",
            email: "priya@example.org",
            emailVerified: true,
            groups: ["sales"],
          };
        },
      },
    ],
    auditSinks: [
      {
        type: "https",
        label: "HTTPS endpoint",
        create(settings) {
          if (!settings.url) throw new Error("Give the sink a url.");
          return {
            async deliver(batch) {
              delivered.push([...batch]);
            },
          };
        },
      },
    ],
    auditPolicies: [
      {
        id: "retention",
        mayDelete: (r) =>
          r.to < "2026-01-01"
            ? { allowed: true }
            : { allowed: false, reason: "newer than the retention window" },
      },
      { id: "legal-hold", mayDelete: () => ({ allowed: false, reason: "a legal hold is active" }) },
    ],
    roles: [{ id: "auditor", label: "Auditor", access: ["auditor"] }],
    tools: [
      {
        definition: whoAmI,
        handler: (_input: unknown, ctx: EnterpriseToolContext) => ({
          person: ctx.principal.personId ?? null,
        }),
      },
    ],
    settingsPages: [{ id: "sso", title: "Single sign-on", route: "sso", bundle: "/modules/fake/sso.js" }],
    migrations: {
      files: [
        {
          version: 1,
          name: "init",
          sql: "create table ee_sso_links (subject text primary key, user_id text not null); create index ee_sso_links_user on ee_sso_links (user_id);",
        },
        { version: 2, name: "add_column", sql: "alter table ee_sso_links add column note text;" },
      ],
    },
    ...over,
  };
}

const newRegistry = (audit = new MemoryAudit()) => ({
  registry: new EnterpriseRegistry({ serverVersion: VERSION, audit }),
  audit,
});

describe("the Enterprise extension points", () => {
  it("registers a module at every seam, and Server Edition reads each one", async () => {
    const delivered: unknown[][] = [];
    const { registry, audit } = newRegistry();
    registry.register(fakeModule({}, delivered));

    // Identity providers
    expect(registry.identityProviders().map((p) => p.id)).toEqual(["oidc:https://login.example.org"]);
    const provider = registry.identityProvider("oidc:https://login.example.org");
    expect(
      (await provider?.start({ redirectUri: "https://tp.example.org/cb", state: "abc" }))?.url,
    ).toContain("state=abc");
    expect(await provider?.finish({ redirectUri: "", state: "abc", params: { sub: "u1" } })).toMatchObject({
      email: "priya@example.org",
      emailVerified: true,
    });

    // Audit sinks
    expect(registry.auditSinkTypes()).toEqual([{ type: "https", label: "HTTPS endpoint" }]);
    const sink = registry.createAuditSink("https", { url: "https://siem.example.org" });
    await sink.deliver([]);
    expect(delivered).toHaveLength(1);
    expect(() => registry.createAuditSink("https", {})).toThrow(/Give the sink a url/);
    expect(() => registry.createAuditSink("syslog", {})).toThrow(/no audit sink of type syslog/);

    // Audit policies: one refusal is enough, and the reasons are kept
    expect(registry.mayDeleteAudit({ from: "2025-01-01", to: "2025-06-01" })).toEqual({
      allowed: false,
      reasons: ["legal-hold: a legal hold is active"],
    });
    expect(registry.mayDeleteAudit({ from: "2026-01-01", to: "2026-02-01" }).reasons).toHaveLength(2);

    // Roles, settings pages
    expect(registry.roles()).toEqual([{ id: "auditor", label: "Auditor", access: ["auditor"] }]);
    expect(registry.settingsPages()[0]).toMatchObject({ route: "sso" });

    // Features and the edition, through @turnpanel/edition
    expect(edition()).toBe("enterprise");
    expect(has("sso")).toBe(true);
    expect(has("audit_streams")).toBe(false);
    expect(why("audit_streams")).toBe("licence_expired");
    expect(why("scim")).toBe("not_in_edition");

    // module.loaded
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      action: "module.loaded",
      details: { name: "@example/enterprise-fake", version: VERSION },
    });
    expect(registry.modules()).toEqual([{ name: "@example/enterprise-fake", version: VERSION }]);
  });

  it("serves the module's tools through the registry, classified per caller like any other", async () => {
    const { registry } = newRegistry();
    registry.register(fakeModule());
    const facts = new FakeFacts().person("usr_ada", "admin").person("usr_priya", "member");
    const tools = new ToolRegistry(new Broker(facts), new MemoryAudit(), registry.toolDefinitions());
    registry.implementTools(tools);
    await expect(
      tools.call({ principal: session("usr_ada"), tool: "enterprise.whoAmI", input: {} }),
    ).resolves.toEqual({ person: "usr_ada" });
    await expect(
      tools.call({ principal: session("usr_priya"), tool: "enterprise.whoAmI", input: {} }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("applies a module's migrations once, in order, only to ee_ tables", () => {
    const { registry } = newRegistry();
    registry.register(fakeModule());
    const db = Database.openMemory("cluster");
    registry.applyMigrations(db);
    registry.applyMigrations(db);
    expect(
      db.all<{ version: number }>("select version from ee_migrations order by version").map((r) => r.version),
    ).toEqual([1, 2]);
    db.run("insert into ee_sso_links (subject, user_id, note) values ('s1', 'usr_priya', 'x')");
    expect(db.get("select * from ee_sso_links")).toMatchObject({ subject: "s1", note: "x" });
    // The core's own migration record is untouched.
    expect(
      db.get<{ n: number }>("select count(*) as n from schema_migrations where name like '%sso%'")?.n,
    ).toBe(0);
    db.close();
  });

  it("refuses a newer module schema than the module knows", () => {
    const { registry } = newRegistry();
    registry.register(
      fakeModule({
        migrations: { files: [{ version: 1, name: "init", sql: "create table ee_a (x text);" }] },
      }),
    );
    const db = Database.openMemory("cluster");
    db.exec(
      "create table ee_migrations (module text not null, version integer not null, name text not null, applied_at text not null, primary key (module, version))",
    );
    db.run("insert into ee_migrations values ('@example/enterprise-fake', 5, 'future', 'now')");
    expect(() => registry.applyMigrations(db)).toThrow(/written by a newer version/);
    db.close();
  });

  it("refuses a module whose version doesn't match, and registers none of it", () => {
    const { registry, audit } = newRegistry();
    expect(() => registry.register(fakeModule({ version: "0.0.1" }))).toThrow(
      /version 0\.0\.1, but this server is version 0\.0\.0/,
    );
    expect(registry.modules()).toEqual([]);
    expect(registry.identityProviders()).toEqual([]);
    expect(edition()).toBe("community");
    expect(audit.events).toEqual([]);
  });

  it("refuses modules that overreach, and leaves nothing half registered", () => {
    const { registry } = newRegistry();
    const bad: [Partial<EnterpriseModule>, RegExp][] = [
      [
        {
          identityProviders: [
            {
              id: "local",
              label: "x",
              start: async () => ({ url: "" }),
              finish: async () => ({ provider: "local", subject: "", email: "", emailVerified: false }),
            },
          ],
        },
        /oidc:<issuer>/,
      ],
      [{ roles: [{ id: "admin", label: "Admin", access: ["read"] }] }, /built-in role admin/],
      [{ roles: [{ id: "root", label: "Root", access: ["workspace_admin"] }] }, /can't administer/],
      [
        {
          tools: [
            {
              definition: defineTool({ ...whoAmI, name: "jobs.start", accessFor: undefined }),
              handler: () => ({}),
            },
          ],
        },
        /already has/,
      ],
      [
        {
          migrations: { files: [{ version: 1, name: "bad", sql: "alter table people add column x text;" }] },
        },
        /touches people/,
      ],
      [
        {
          migrations: {
            files: [{ version: 1, name: "bad", sql: "create table ee_ok (x text); drop table spaces;" }],
          },
        },
        /touches spaces/,
      ],
      [
        {
          migrations: {
            files: [
              { version: 1, name: "bad", sql: "create table ee_ok (x text); pragma foreign_keys = off;" },
            ],
          },
        },
        /whole database/,
      ],
      [
        { migrations: { files: [{ version: 2, name: "gap", sql: "create table ee_ok (x text);" }] } },
        /without gaps/,
      ],
      [{ settingsPages: [{ id: "p", title: "P", route: "../x", bundle: "/x.js" }] }, /route/],
      [{ name: "../../evil" }, /isn't a valid module name/],
    ];
    for (const [over, message] of bad) {
      expect(() => registry.register(fakeModule(over)), message.source).toThrow(message);
    }
    expect(registry.modules()).toEqual([]);
    expect(registry.roles()).toEqual([]);
    expect(registry.toolDefinitions()).toEqual([]);
    expect(edition()).toBe("community");
  });

  it("refuses duplicates across modules", () => {
    const { registry } = newRegistry();
    registry.register(fakeModule());
    expect(() => registry.register(fakeModule({ name: "@example/other" }))).toThrow(/identity provider/);
    expect(() => registry.register(fakeModule())).toThrow(/already registered/);
  });

  it("offers features without a licence as unavailable", () => {
    const { registry } = newRegistry();
    registry.register(fakeModule({ licence: undefined, features: ["sso"] }));
    expect(edition()).toBe("enterprise");
    expect(has("sso")).toBe(false);
    expect(why("sso")).toBe("no_licence");
  });
});

describe("loading modules named in the configuration", () => {
  it("loads a module that registers itself while it is imported", async () => {
    const { registry, audit } = newRegistry();
    await loadEnterpriseModules({
      registry,
      names: ["@example/enterprise-fake"],
      importer: async () => {
        registerEnterpriseModule(fakeModule());
        return {};
      },
    });
    expect(registry.modules()).toHaveLength(1);
    expect(audit.actions()).toEqual(["module.loaded"]);
  });

  it("loads a module that exports one, or a function returning one", async () => {
    const a = newRegistry().registry;
    await loadEnterpriseModules({
      registry: a,
      names: ["@example/a"],
      importer: async () => ({ default: fakeModule({ name: "@example/a", identityProviders: [] }) }),
    });
    expect(a.modules().map((m) => m.name)).toEqual(["@example/a"]);
    const b = newRegistry().registry;
    await loadEnterpriseModules({
      registry: b,
      names: ["@example/b"],
      importer: async () => ({ default: async () => fakeModule({ name: "@example/b" }) }),
    });
    expect(b.modules().map((m) => m.name)).toEqual(["@example/b"]);
  });

  it("stops with a message for a version mismatch, a missing package, a silent module or a path", async () => {
    const mismatch = newRegistry().registry;
    await expect(
      loadEnterpriseModules({
        registry: mismatch,
        names: ["@example/x"],
        importer: async () => ({ default: fakeModule({ version: "9.9.9" }) }),
      }),
    ).rejects.toThrow(/version 9\.9\.9/);
    expect(mismatch.modules()).toEqual([]);

    const r = newRegistry().registry;
    await expect(
      loadEnterpriseModules({
        registry: r,
        names: ["@example/missing"],
        importer: async () => {
          throw new Error("Cannot find package");
        },
      }),
    ).rejects.toThrow(/@example\/missing couldn't be loaded: Cannot find package/);
    await expect(
      loadEnterpriseModules({ registry: r, names: ["@example/silent"], importer: async () => ({}) }),
    ).rejects.toThrow(/didn't register anything/);
    for (const name of ["./local.js", "/abs/path.js", "file:///x.js", "https://example.org/x.js"]) {
      await expect(
        loadEnterpriseModules({ registry: r, names: [name], importer: async () => ({}) }),
      ).rejects.toThrow(EnterpriseModuleError);
    }
  });

  it("does nothing when no modules are named, as in Server Edition", async () => {
    const { registry } = newRegistry();
    await loadEnterpriseModules({ registry, names: [] });
    expect(registry.modules()).toEqual([]);
    expect(edition()).toBe("community");
  });

  it("rejects registering outside module loading", () => {
    expect(() => registerEnterpriseModule(fakeModule())).toThrow(/outside module loading/);
  });
});
