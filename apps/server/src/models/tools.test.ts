import type { AnyTool } from "@turnpanel/api";
import { modelTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { apiKey, FakeFacts, jobToken, session } from "../testing/fakes.js";
import { type FakeHub, fakeHuggingFace, ggufBytes, redirectFetch } from "./testing/fakes.js";
import { type Harness, harness, NODE } from "./testing/harness.js";
import { registerModelTools } from "./tools.js";

type ResourceNode = {
  nodeId: string;
  memory: Record<string, number | boolean>;
  spaces: unknown;
  loadedModels: unknown;
  cpu: { cores: number };
};
const REPO = "example-org/tiny-chat-GGUF";
const file = ggufBytes({ context: 16384, padBytes: 10_000 });

const facts = new FakeFacts()
  .person("usr_sam", "admin")
  .person("usr_priya", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "admin")
  .member("usr_priya", "spc_alpha", "member");

let h: Harness;
let hf: FakeHub;
let registry: ToolRegistry;
let _moved: { id: string; to: string }[];

async function setup(o: Parameters<typeof harness>[0] = {}) {
  hf = await fakeHuggingFace({ [REPO]: [{ path: "tiny-chat-Q4_K_M.gguf", content: file }] });
  h = await harness({ fetch: redirectFetch(hf.url), ...o });
  _moved = [];
  facts.airGap = Boolean(o.config?.TURNPANEL_AIR_GAP);
  registry = new ToolRegistry(
    new Broker(facts),
    h.audit,
    (Object.values(modelTools) as unknown[]).filter(
      (t): t is AnyTool => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  registerModelTools(
    registry,
    h.models.toolDeps({
      spaceUsage: () => [
        { spaceId: "spc_alpha", reservedMemoryMiB: 2048, usedMemoryMiB: 900, cpuPercent: 4 },
      ],
      mayAccessSpace: (person, space) => facts.membershipRole(person, space) !== undefined,
      cluster: undefined,
    }),
  );
}
afterEach(async () => {
  facts.airGap = false;
  await h?.close();
  await hf?.close();
});

const admin = session("usr_sam");
const member = session("usr_priya");
const call = (who: ReturnType<typeof session>, tool: string, input: unknown = {}) =>
  registry.call({ principal: who, tool, input });
const _actions = () => h.audit.actions().filter((a) => a !== "tool.called");

describe("who may do what", () => {
  beforeEach(() => setup());

  it("lists providers for members and retires local model management", async () => {
    await h.install("old-chat", 5);
    expect(await call(member, "models.list")).toMatchObject({
      items: [],
    });
    for (const tool of [
      "models.download",
      "models.place",
      "models.keepLoaded",
      "models.remove",
      "models.unload",
      "models.import",
      "models.search",
      "hardware.benchmark",
    ]) {
      await expect(call(admin, tool, {})).rejects.toMatchObject({
        code: "not_found",
      });
    }
    await expect(call(member, "providers.list", {})).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("limits a job to its own space's list", async () => {
    await expect(
      call(jobToken("usr_priya", "spc_alpha"), "models.list", { spaceId: "spc_other" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(member, "models.list", { spaceId: "spc_other" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("shows resources to members and keys with read scope", async () => {
    await call(member, "resources.get");
    await call(apiKey("usr_priya", "read", ["spc_alpha"]), "resources.get");
  });
});

describe("providers", () => {
  beforeEach(() => setup());

  const input = {
    name: "acme",
    kind: "openai_compatible",
    baseUrl: "https://llm.example.org/v1",
    apiKey: "sk-example-secret-777",
    models: ["big-1"],
  };

  it("keeps keys write-only: stored as a secret, never returned or audited", async () => {
    const info = (await call(admin, "providers.set", input)) as { hasKey: boolean; name: string };
    expect(info).toMatchObject({
      name: "acme",
      hasKey: true,
      kind: "openai_compatible",
      models: [expect.objectContaining({ id: "big-1", tools: true, vision: false })],
      spaceId: null,
    });
    expect(h.secrets.values.get("workspace:models.provider.acme")).toBe("sk-example-secret-777");

    const list = await call(admin, "providers.list");
    expect(JSON.stringify(list)).not.toContain("sk-example");
    expect(JSON.stringify(h.audit.events)).not.toContain("sk-example");
    expect(h.audit.events.find((e) => e.target?.name === "providers.set")?.details).toEqual({
      name: "acme",
      kind: "openai_compatible",
      baseUrl: "https://llm.example.org/v1",
    });
  });

  it("changes models without resending the key, and insists on a key the first time for named providers", async () => {
    await expect(
      call(admin, "providers.set", { name: "claude", kind: "anthropic", models: [] }),
    ).rejects.toThrow(/has no key yet/);
    await call(admin, "providers.set", input);
    const again = (await call(admin, "providers.set", {
      ...input,
      apiKey: undefined,
      models: ["big-1", "big-2"],
    })) as { models: { id: string }[]; hasKey: boolean };
    expect(again.models.map((m) => m.id)).toEqual(["big-1", "big-2"]);
    expect(again.hasKey).toBe(true);
    expect(h.secrets.values.get("workspace:models.provider.acme")).toBe("sk-example-secret-777");
  });

  it("scopes a provider to one space with its own secret", async () => {
    await call(admin, "providers.set", { ...input, spaceId: "spc_alpha" });
    expect(h.secrets.values.has("spc_alpha:models.provider.acme")).toBe(true);
    expect(h.secrets.values.has("workspace:models.provider.acme")).toBe(false);
    await call(admin, "providers.remove", { name: "acme", spaceId: "spc_alpha" });
    expect(h.secrets.values.size).toBe(0);
  });

  it("deletes the key with the provider", async () => {
    await call(admin, "providers.set", input);
    await call(admin, "providers.remove", { name: "acme" });
    expect(h.secrets.values.size).toBe(0);
    await expect(call(admin, "providers.remove", { name: "acme" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("needs an address for OpenAI-compatible endpoints, and uses defaults for the named providers", async () => {
    await expect(call(admin, "providers.set", { ...input, baseUrl: undefined })).rejects.toThrow(
      /needs its base address/,
    );
    const claude = (await call(admin, "providers.set", {
      name: "claude",
      kind: "anthropic",
      apiKey: "sk-ant-example",
      models: ["claude-example"],
    })) as { baseUrl: string };
    expect(claude.baseUrl).toBe("https://api.anthropic.com/v1");
    await expect(
      call(admin, "providers.set", { ...input, baseUrl: "https://user:pw@llm.example.org/v1" }),
    ).rejects.toThrow(/Put the key in the key field/);
  });
});

describe("resources and the benchmark", () => {
  beforeEach(() => setup());

  it("reports the memory budget shared by VMs, models and the host", async () => {
    h.vmReserved.bytes = 4 * 1024 ** 3;
    const row = await h.install("qwen-8b", 5, {
      embedding: true,
    });
    await h.models.manager.acquire(row, { spaceId: "spc_alpha" }).then((r) => r());
    const { nodes } = (await call(member, "resources.get")) as { nodes: ResourceNode[] };
    const node = nodes[0] as ResourceNode;
    expect(node).toMatchObject({ nodeId: NODE, name: "studio-mac", online: true });
    expect(node.memory.totalBytes).toBe(64 * 1024 ** 3);
    expect(node.memory.vmReservedBytes).toBe(4 * 1024 ** 3);
    expect(node.memory.hostReserveBytes).toBe(Math.ceil(6.4 * 1024 ** 3));
    expect(node.memory.modelsLoadedBytes).toBeGreaterThan(5 * 1024 ** 3);
    expect(node.memory.tight).toBe(false);
    expect(node.spaces).toEqual([
      { spaceId: "spc_alpha", reservedMemoryMiB: 2048, usedMemoryMiB: 900, cpuPercent: 4 },
    ]);
    expect(node.loadedModels).toMatchObject([{ id: "local/qwen-8b", keepLoaded: true }]);
    expect(node.cpu.cores).toBeGreaterThan(0);
  });

  it("flags a tight budget", async () => {
    h.vmReserved.bytes = 55 * 1024 ** 3;
    const { nodes } = (await call(member, "resources.get")) as { nodes: { memory: { tight: boolean } }[] };
    expect(nodes[0]?.memory.tight).toBe(true);
  });
});
