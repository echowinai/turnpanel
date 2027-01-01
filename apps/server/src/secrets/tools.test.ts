import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envTools, secretTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, seedPeople, session } from "../testing/fakes.js";
import { PersonSecrets } from "./person-secrets.js";
import { SpaceSecrets } from "./store.js";
import { registerSecretTools } from "./tools.js";

const SPACE = "spc_alpha";
const facts = new FakeFacts()
  .person("usr_ada", "admin")
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .person("usr_lee", "member")
  .space(SPACE)
  .member("usr_sam", SPACE, "admin")
  .member("usr_priya", SPACE, "member")
  .member("usr_lee", SPACE, "viewer");

let dir: string;
let db: Database;
let beta: Database;
let audit: MemoryAudit;
let registry: ToolRegistry;
let stores: SpaceSecrets;
let changed: string[];
let delivered: { spaceId?: string; personId?: string }[];
let cluster: Database;
let person: PersonSecrets;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-secrets-"));
  db = Database.openMemory("space");
  beta = Database.openMemory("space");
  stores = new SpaceSecrets((id) => (id === "spc_beta" ? beta : db), randomBytes(32));
  cluster = Database.openMemory("cluster");
  seedPeople(cluster, ["usr_ada", "usr_sam", "usr_priya", "usr_lee"]);
  person = new PersonSecrets(cluster, randomBytes(32));
  audit = new MemoryAudit();
  changed = [];
  delivered = [];
  registry = new ToolRegistry(
    new Broker(facts),
    audit,
    [...Object.values(secretTools), ...Object.values(envTools)].filter(
      (t): t is (typeof secretTools)["secretsList"] => typeof t === "object" && "exposure" in t,
    ),
  );
  registerSecretTools(registry, {
    stores,
    person,
    isSpaceAdmin: (p) => p === "usr_sam",
    envFilePath: () => join(dir, "space.env.toml"),
    onHost: () => false,
    isContainer: () => true,
    packageRuntime: async (s, action) => {
      if (action === "sync") changed.push(s);
      return undefined;
    },
    deliveryChanged: (c) => delivered.push(c),
  });
});
afterEach(() => {
  db.close();
  cluster.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = (who: string, tool: string, input: unknown) =>
  registry.call({ principal: session(who), tool, space: SPACE, input });

const ENV_BINDING = { mode: "env", env: "OPENAI_API_KEY" };

describe("copying secrets to other spaces", () => {
  it("copies space secrets with their delivery, never showing the value, and skips a name already there", async () => {
    const info = (await call("usr_sam", "secrets.set", {
      name: "OPENAI",
      owner: "space",
      value: "sk-example-1234567890",
      binding: ENV_BINDING,
    })) as { id: string };
    const first = (await call("usr_sam", "secrets.copy", {
      secretIds: [info.id],
      toSpaces: ["spc_beta"],
    })) as {
      results: { status: string }[];
    };
    expect(first.results).toEqual([
      expect.objectContaining({ spaceId: "spc_beta", name: "OPENAI", status: "copied" }),
    ]);
    const copied = stores.secrets("spc_beta").list()[0];
    expect(copied).toMatchObject({ name: "OPENAI", scope: "space", binding: ENV_BINDING });
    expect(stores.secrets("spc_beta").reveal(copied?.id as string)).toBe("sk-example-1234567890");
    expect(JSON.stringify(first)).not.toContain("sk-example");
    expect(JSON.stringify(audit.events)).not.toContain("sk-example");

    const again = (await call("usr_sam", "secrets.copy", {
      secretIds: [info.id],
      toSpaces: ["spc_beta"],
    })) as {
      results: { status: string }[];
    };
    expect(again.results[0]?.status).toBe("skipped");
    const replaced = (await call("usr_sam", "secrets.copy", {
      secretIds: [info.id],
      toSpaces: ["spc_beta"],
      replace: true,
    })) as { results: { status: string }[] };
    expect(replaced.results[0]?.status).toBe("replaced");
  });
});

describe("secrets tools", () => {
  it("stores a secret encrypted and never returns the value", async () => {
    const info = await call("usr_sam", "secrets.set", {
      name: "OPENAI",
      owner: "space",
      value: "sk-example-1234567890",
      binding: ENV_BINDING,
    });
    expect(JSON.stringify(info)).not.toContain("sk-example");
    const raw = db.get<{ ciphertext: Uint8Array }>("select ciphertext from secrets");
    expect(Buffer.from(raw?.ciphertext ?? []).toString("utf8")).not.toContain("sk-example");
    const list = await call("usr_priya", "secrets.list", {});
    expect(JSON.stringify(list)).not.toContain("sk-example");
    expect(audit.actions()).toContain("secret.created");
    expect(JSON.stringify(audit.events)).not.toContain("sk-example");
  });

  it("replaces by name and records secret.replaced", async () => {
    const make = (value: string) =>
      call("usr_sam", "secrets.set", { name: "TOKEN", owner: "space", value, binding: ENV_BINDING });
    const first = (await make("first-value")) as { id: string };
    const second = (await make("second-value")) as { id: string };
    expect(second.id).toBe(first.id);
    expect(audit.actions()).toContain("secret.replaced");
    expect(stores.secrets(SPACE).reveal(first.id)).toBe("second-value");
  });

  it("refuses a proxied secret with no way to apply it, and reserved variable names", async () => {
    await expect(
      call("usr_sam", "secrets.set", {
        name: "API",
        owner: "space",
        value: "v",
        binding: { mode: "proxy", hosts: ["api.example.org"] },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      call("usr_sam", "secrets.set", {
        name: "API",
        owner: "space",
        value: "v",
        binding: { mode: "env", env: "TURNPANEL_TOKEN" },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("env tools", () => {
  it("sets, lists and deletes plain variables at both levels", async () => {
    await call("usr_sam", "env.set", { name: "REGION", owner: "space", value: "eu-west" });
    await call("usr_priya", "env.set", { name: "REGION", owner: "person", value: "us-east" });
    const list = (await call("usr_priya", "env.list", {})) as { items: { owner: string }[] };
    expect(list.items.map((i) => i.owner).sort()).toEqual(["person", "space"]);
    await call("usr_priya", "env.delete", { name: "REGION", owner: "person" });
    await expect(call("usr_priya", "env.delete", { name: "REGION", owner: "person" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      call("usr_priya", "env.set", { name: "PATH", owner: "person", value: "/tmp" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("what jobs get", () => {
  it("is reported changed for the space, or for the one person whose own value changed", async () => {
    await call("usr_sam", "env.set", { name: "REGION", owner: "space", value: "eu-west" });
    await call("usr_priya", "env.set", { name: "REGION", owner: "person", value: "us-east" });
    await call("usr_priya", "env.delete", { name: "REGION", owner: "person" });
    const space = (await call("usr_sam", "secrets.set", {
      name: "OPENAI",
      owner: "space",
      value: "sk-example-value",
      binding: ENV_BINDING,
    })) as { id: string };
    await call("usr_priya", "secrets.set", {
      name: "MINE",
      owner: "person",
      value: "mine-value-123",
      binding: { mode: "env", env: "MINE_KEY" },
    });
    await call("usr_priya", "secrets.set", {
      name: "EVERYWHERE",
      owner: "person_workspace",
      value: "everywhere-value-123",
      binding: { mode: "env", env: "EVERYWHERE_KEY" },
    });
    await call("usr_sam", "secrets.delete", { secretId: space.id, owner: "space" });
    expect(delivered).toEqual([
      { spaceId: SPACE },
      { spaceId: SPACE, personId: "usr_priya" },
      { spaceId: SPACE, personId: "usr_priya" },
      { spaceId: SPACE },
      { spaceId: SPACE, personId: "usr_priya" },
      // A person's secret for every space reaches their jobs everywhere.
      { personId: "usr_priya" },
      { spaceId: SPACE },
    ]);
  });
});

describe("space environment packages", () => {
  it("expands sets once and keeps a stopped space pending through its final removal", async () => {
    const input = { sets: ["browser"], packages: ["chromium"] };
    for (let i = 0; i < 2; i++)
      expect(await call("usr_priya", "space.env.add", input)).toEqual({
        packages: ["chromium", "nss-tools"],
        pending: true,
      });
    expect(audit.actions().filter((a) => a === "space.env_changed")).toHaveLength(1);
    await call("usr_priya", "space.env.remove", { sets: ["browser"] });
    expect(await call("usr_lee", "space.env.get", {})).toEqual({ packages: [], pending: true });
  });

  it("adds and removes packages in the environment file, keeping the rest of it", async () => {
    const file = join(dir, "space.env.toml");
    await call("usr_priya", "space.env.add", { packages: ["ffmpeg", "build-base", "ffmpeg"] });
    expect(readFileSync(file, "utf8")).toContain('apk = ["ffmpeg", "build-base"]');
    const got = (await call("usr_lee", "space.env.get", {})) as { packages: string[] };
    expect(got.packages).toEqual(["ffmpeg", "build-base"]);
    const after = (await call("usr_priya", "space.env.remove", { packages: ["ffmpeg"] })) as {
      packages: string[];
    };
    expect(after.packages).toEqual(["build-base"]);
    expect(changed).toEqual([SPACE, SPACE]);
    expect(audit.actions().filter((a) => a === "space.env_changed")).toHaveLength(2);
    await expect(call("usr_lee", "space.env.add", { packages: ["git"] })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("a person's secrets for every space", () => {
  const KEY = { mode: "proxy", hosts: ["api.example.org"], placeholderEnv: "EXAMPLE_KEY" };

  it("are set by the person, listed only to them in any space, and never shown", async () => {
    await call("usr_priya", "secrets.set", {
      name: "EXAMPLE_KEY",
      owner: "person_workspace",
      value: "everywhere-value-123",
      binding: KEY,
    });
    const mine = (await call("usr_priya", "secrets.list", {})) as {
      items: { name: string; owner: string }[];
    };
    expect(mine.items).toEqual([expect.objectContaining({ name: "EXAMPLE_KEY", owner: "person_workspace" })]);
    expect(JSON.stringify(mine)).not.toContain("everywhere-value-123");
    const sam = (await call("usr_sam", "secrets.list", {})) as { items: unknown[] };
    expect(sam.items).toEqual([]);
    expect(audit.actions()).toContain("secret.created");
  });

  it("can be deleted by the person, and by an organization admin but not a space admin", async () => {
    const saved = (await call("usr_priya", "secrets.set", {
      name: "EXAMPLE_KEY",
      owner: "person_workspace",
      value: "everywhere-value-123",
      binding: KEY,
    })) as { id: string };
    await expect(
      call("usr_sam", "secrets.delete", {
        secretId: saved.id,
        owner: "person_workspace",
        personId: "usr_priya",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await call("usr_ada", "secrets.delete", {
      secretId: saved.id,
      owner: "person_workspace",
      personId: "usr_priya",
    });
    expect(person.list("usr_priya")).toEqual([]);
    const again = (await call("usr_priya", "secrets.set", {
      name: "EXAMPLE_KEY",
      owner: "person_workspace",
      value: "everywhere-value-456",
      binding: KEY,
    })) as { id: string };
    await call("usr_priya", "secrets.delete", { secretId: again.id, owner: "person_workspace" });
    expect(person.list("usr_priya")).toEqual([]);
  });
});
