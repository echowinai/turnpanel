import { ApiError, harnessTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { testAccounts } from "../testing/accounts.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { acpModelsFrom } from "./acp/acp-adapter.js";
import {
  CLAUDE_CODE_MODELS,
  claudeApiModels,
  claudeInitModels,
  claudeModelArg,
  claudeModelsFor,
  claudeModelsFromApi,
  claudeOptionSettings,
} from "./claude-code/models.js";
import { codexModelsFrom, codexTurnParams } from "./codex/models.js";
import { FakeLauncher, type FakeProcess } from "./fake-process.js";
import { HarnessModelReports } from "./models.js";
import { registerHarnessTools } from "./tools.js";

const SPACE = "spc_alpha";
const facts = new FakeFacts().person("usr_priya", "member").space(SPACE).member("usr_priya", SPACE, "member");

type ModelsOut = ReturnType<typeof harnessTools.harnessesModels.output.parse>;

/** Rows as Claude Code's `initialize` answer lists them for an account without Opus 4.6 or fast mode. */
const INIT_MODELS = {
  models: [
    { value: "default", displayName: "Default", description: "Opus 5.5 · Best for everyday, complex tasks" },
    {
      value: "claude-opus-5-5",
      displayName: "Opus 5.5",
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high"],
      supportsFastMode: false,
    },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", supportsEffort: false },
    { value: "claude-made-up-9", displayName: "Made Up 9" },
  ],
};

describe("Claude Code's models", () => {
  it("lists the curated models with their effort, fast mode and context window options", () => {
    const models = claudeModelsFor(undefined);
    expect(models.map((m) => m.label)).toEqual([
      "Default (recommended)",
      "Opus 5.5",
      "Fable 5.2",
      "Fable 5.1",
      "Sonnet 5.5",
      "Haiku 5.5",
      "Opus 5",
      "Opus 4.6",
      "Sonnet 4.6",
    ]);
    expect(models[0]).toMatchObject({ id: "default", isDefault: true, options: [] });
    const opus = models.find((m) => m.id === "claude-opus-5-5");
    expect(opus?.options.map((o) => o.id)).toEqual(["effort", "fastMode"]);
    const effort = opus?.options[0];
    expect(effort?.kind === "select" ? effort.choices.map((c) => c.id) : []).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultracode",
    ]);
    expect(models.find((m) => m.id === "claude-opus-4-6")?.options.map((o) => o.id)).toEqual([
      "effort",
      "fastMode",
      "contextWindow",
    ]);
  });

  it("adjusts the options of the models the CLI lists, keeps the ones it doesn't, and never adds its own", () => {
    const models = claudeModelsFor(claudeInitModels(INIT_MODELS));
    expect(models.map((m) => m.id)).toEqual(CLAUDE_CODE_MODELS.map((m) => m.id));
    expect(models[0]?.resolvesTo).toBe("Opus 5.5");
    const opus = models.find((m) => m.id === "claude-opus-5-5");
    // Fast mode is gone, and only the effort levels the CLI lists are left, with the curated default kept.
    expect(opus?.options).toEqual([
      {
        kind: "select",
        id: "effort",
        label: "Effort",
        choices: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ]);
    // A model whose effort the CLI says it can't set has no effort control.
    expect(models.find((m) => m.id === "claude-sonnet-5-5")?.options).toEqual([]);
    // A model with no row keeps its curated options.
    expect(models.find((m) => m.id === "claude-fable-5-2")).toEqual(
      CLAUDE_CODE_MODELS.find((m) => m.id === "claude-fable-5-2"),
    );
  });

  describe("from the Models API", () => {
    const NOW = Date.parse("2026-11-10T12:00:00Z");
    const effortOf = (...levels: string[]) => ({
      supported: levels.length > 0,
      ...Object.fromEntries(
        ["low", "medium", "high", "xhigh", "max"].map((l) => [l, { supported: levels.includes(l) }]),
      ),
    });
    const ANSWER = {
      data: [
        {
          id: "claude-fable-9",
          display_name: "Claude Fable 9",
          capabilities: { effort: effortOf("low", "high", "xhigh") },
        },
        {
          id: "claude-opus-4-6",
          display_name: "Claude Opus 4.6",
          capabilities: { effort: effortOf("low", "high") },
        },
        {
          id: "claude-sonnet-9",
          display_name: "Claude Sonnet 9",
          capabilities: { effort: effortOf("xhigh") },
        },
        { id: "claude-haiku-old", display_name: "Claude Haiku Old", capabilities: { effort: effortOf() } },
        { id: "claude-gone", deprecated_at: "2026-01-01T00:00:00Z", capabilities: {} },
        { id: "claude-retired", retires_at: "2026-10-01T00:00:00Z", capabilities: {} },
        { id: "claude-retiring-later", display_name: "Later", retires_at: "2027-06-01T00:00:00Z" },
        { display_name: "No id" },
      ],
    };

    it("reads ids, names and effort, and leaves out what is deprecated or retired", () => {
      expect(claudeApiModels(ANSWER, NOW)).toEqual([
        { id: "claude-fable-9", label: "Fable 9", effort: ["low", "high", "xhigh"] },
        { id: "claude-opus-4-6", label: "Opus 4.6", effort: ["low", "high"] },
        { id: "claude-sonnet-9", label: "Sonnet 9", effort: ["xhigh"] },
        { id: "claude-haiku-old", label: "Haiku Old", effort: [] },
        { id: "claude-retiring-later", label: "Later", effort: [] },
      ]);
      expect(claudeApiModels("nonsense", NOW)).toEqual([]);
      expect(claudeApiModels({ data: "nonsense" }, NOW)).toEqual([]);
    });

    it("offers a model no release has heard of, with effort and ultracode only where it can run", () => {
      const models = claudeModelsFromApi(claudeApiModels(ANSWER, NOW));
      expect(models[0]?.id).toBe("default");
      const choices = (id: string) => {
        const option = models.find((m) => m.id === id)?.options[0];
        return option?.kind === "select" ? option.choices : [];
      };
      expect(choices("claude-fable-9").map((c) => c.id)).toEqual(["low", "high", "xhigh", "ultracode"]);
      expect(choices("claude-fable-9").find((c) => c.isDefault)?.id).toBe("high");
      expect(choices("claude-sonnet-9").map((c) => c.id)).toEqual(["xhigh"]);
      expect(choices("claude-sonnet-9")[0]?.isDefault).toBe(true);
      expect(models.find((m) => m.id === "claude-haiku-old")?.options).toEqual([]);
    });

    it("keeps what only the curated list knows, cut down to the effort the API says", () => {
      const opus = claudeModelsFromApi(claudeApiModels(ANSWER, NOW)).find((m) => m.id === "claude-opus-4-6");
      expect(opus?.options.map((o) => o.id)).toEqual(["effort", "fastMode", "contextWindow"]);
      const effort = opus?.options[0];
      expect(effort?.kind === "select" ? effort.choices.map((c) => c.id) : []).toEqual(["low", "high"]);
    });

    it("takes Default's meaning and a model's fast mode from what a job reported", () => {
      const reported = claudeModelsFor(claudeInitModels(INIT_MODELS));
      const rows = [{ id: "claude-opus-5-5", label: "Opus 5.5", effort: ["low", "medium"] }];
      const models = claudeModelsFromApi(rows, reported);
      expect(models.map((m) => m.id)).toEqual(["default", "claude-opus-5-5"]);
      expect(models[0]?.resolvesTo).toBe("Opus 5.5");
      expect(models[1]?.options.map((o) => o.id)).toEqual(["effort"]);
    });
  });

  it("turns the options into the model argument, the effort level and the session settings", () => {
    expect(claudeModelArg("default")).toBeUndefined();
    expect(claudeModelArg("claude-opus-4-6", { contextWindow: "1m" })).toBe("claude-opus-4-6[1m]");
    expect(claudeModelArg("claude-opus-4-6[1m]", { contextWindow: "200k" })).toBe("claude-opus-4-6");
    expect(claudeOptionSettings({ effort: "high" })).toEqual({
      effort: "high",
      fastMode: false,
      ultracode: false,
    });
    expect(claudeOptionSettings({ effort: "ultracode", fastMode: true })).toEqual({
      effort: "xhigh",
      fastMode: true,
      ultracode: true,
    });
    expect(claudeOptionSettings({ effort: "turbo" })).toEqual({ fastMode: false, ultracode: false });
  });
});

describe("Codex's models", () => {
  it("reads model/list: hidden entries left out, reasoning efforts as the option, Codex's default marked", () => {
    const models = codexModelsFrom([
      {
        id: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        defaultReasoningEffort: "high",
      },
      { id: "gpt-old", hidden: true },
      { id: "gpt-5.6-luna" },
    ]);
    expect(models).toEqual([
      {
        id: "gpt-5.6-sol",
        label: "GPT-5.6-Sol",
        isDefault: true,
        options: [
          {
            kind: "select",
            id: "effort",
            label: "Reasoning",
            choices: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ],
      },
      { id: "gpt-5.6-luna", label: "gpt-5.6-luna", options: [] },
    ]);
  });

  it("asks a turn for the model and effort, and for no model on Codex's default", () => {
    expect(codexTurnParams("gpt-5.6-sol", { effort: "high" })).toEqual({
      model: "gpt-5.6-sol",
      effort: "high",
    });
    expect(codexTurnParams("default", {})).toEqual({});
  });
});

describe("ACP harnesses' models", () => {
  it("reads the model config option, or else the older models field", () => {
    expect(
      acpModelsFrom({
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "big",
            options: [{ group: "A", options: [{ value: "big", name: "Big model" }] }, { value: "small" }],
          },
        ],
      }),
    ).toEqual({
      items: [
        { id: "big", label: "Big model", options: [] },
        { id: "small", label: "small", options: [] },
      ],
      defaultModel: "big",
    });
    expect(
      acpModelsFrom({
        models: {
          currentModelId: "m1",
          availableModels: [{ modelId: "m1", name: "M One", description: "Fast" }],
        },
      }),
    ).toEqual({
      items: [{ id: "m1", label: "M One", description: "Fast", options: [] }],
      defaultModel: "m1",
    });
  });
});

describe("harnesses.models", () => {
  let db: Database;
  let launcher: FakeLauncher;
  let reports: HarnessModelReports;
  let registry: ToolRegistry;
  let codex: ((p: FakeProcess) => void) | undefined;
  let vm: "running" | "starting";

  beforeEach(() => {
    vm = "running";
    db = Database.openMemory("space");
    launcher = new FakeLauncher();
    reports = new HarnessModelReports();
    codex = undefined;
    launcher.prepare = (process) => codex?.(process);
    registry = new ToolRegistry(
      new Broker(facts),
      new MemoryAudit(),
      Object.values(harnessTools).filter(
        (t): t is typeof harnessTools.harnessesList => typeof t === "object" && t !== null && "exposure" in t,
      ),
    );
    const { accounts, broker } = testAccounts(["usr_priya"]);
    registerHarnessTools(registry, {
      db: () => db,
      accounts,
      broker,
      launcher: () => {
        if (vm !== "running")
          throw new ApiError(
            "space_offline",
            `The space's VM is ${vm}. It starts on its own; try again shortly.`,
          );
        return launcher;
      },
      linuxUser: (p) => `m-${p.slice(4)}`,
      home: (_s, u) => `/home/${u}`,
      envFilePath: () => "/nowhere/space.env.toml",
      members: () => ["usr_priya"],
      isSpaceAdmin: () => false,
      modelReports: reports,
      modelProbeTimeoutMs: 200,
    });
  });
  afterEach(() => db.close());

  const models = async (harness: string) =>
    (await registry.call({
      principal: session("usr_priya"),
      tool: "harnesses.models",
      space: SPACE,
      input: { harness },
    })) as ModelsOut;
  const install = (id: string) =>
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values (?, ?, ?, ?)",
      [id, "1.0.0", "2026-10-25T12:00:00Z", "usr_priya"],
    );

  it("gives Claude Code's curated list until a job reports the account's own", async () => {
    const before = await models("claude-code");
    expect(before).toMatchObject({ harness: "claude-code", source: "catalogue", defaultModel: "default" });
    expect(before.items.map((m) => m.id)).toEqual(CLAUDE_CODE_MODELS.map((m) => m.id));
    expect(before.items.some((m) => m.id.startsWith("local/"))).toBe(false);

    reports.report(SPACE, "claude-code", {
      items: claudeModelsFor(claudeInitModels(INIT_MODELS)),
      defaultModel: "default",
    });
    const after = await models("claude-code");
    expect(after.source).toBe("reported");
    expect(after.items.map((m) => m.id)).toEqual(CLAUDE_CODE_MODELS.map((m) => m.id));
  });

  it("lists nothing for pi, which uses TurnPanel's models", async () => {
    expect(await models("pi")).toMatchObject({ items: [], source: "none" });
  });

  it("asks Codex for its models as the person, and falls back to the curated list when it can't", async () => {
    install("codex");
    codex = (p) => {
      p.onWrite = (record, proc) => {
        if (record.method === "initialize") proc.emit({ id: record.id, result: {} });
        if (record.method === "model/list") {
          proc.emit({
            id: record.id,
            result: {
              data: [{ id: "gpt-5.6-terra", displayName: "GPT-5.6-Terra", isDefault: true }],
              nextCursor: null,
            },
          });
        }
      };
    };
    const asked = await models("codex");
    expect(asked).toMatchObject({ source: "harness", defaultModel: "gpt-5.6-terra" });
    expect(asked.items.map((m) => m.id)).toEqual(["gpt-5.6-terra"]);
    expect(launcher.starts[0]).toMatchObject({ user: "m-priya", cwd: "/home/m-priya" });
    expect(launcher.starts[0]?.argv.slice(1, 2)).toEqual(["app-server"]);
    // The answer is kept for a while, so Codex isn't started again for every picker.
    expect((await models("codex")).source).toBe("reported");
    expect(launcher.starts).toHaveLength(1);
  });

  it("falls back to the curated Codex list when Codex doesn't answer", async () => {
    install("codex");
    codex = () => {}; // never answers
    const out = await models("codex");
    expect(out.source).toBe("catalogue");
    expect(out.items.map((m) => m.id)).toContain("gpt-5.6-sol");
    expect(out.note).toMatch(/couldn't be asked/);
  });

  // Found 2026-12-06: a picker opened while the VM was starting kept "The space's VM is starting" for good.
  it("falls back while the VM is starting, then asks Codex once it is up", async () => {
    install("codex");
    vm = "starting";
    const early = await models("codex");
    expect(early.source).toBe("catalogue");
    expect(early.note).toMatch(/couldn't be asked/);
    expect(launcher.starts).toHaveLength(0);

    vm = "running";
    codex = (p) => {
      p.onWrite = (record, proc) => {
        if (record.method === "initialize") proc.emit({ id: record.id, result: {} });
        if (record.method === "model/list")
          proc.emit({
            id: record.id,
            result: { data: [{ id: "gpt-6.2-sol", isDefault: true }], nextCursor: null },
          });
      };
    };
    expect(await models("codex")).toMatchObject({ source: "harness", defaultModel: "gpt-6.2-sol" });
  });

  it("offers an ACP harness's models once a job has reported them", async () => {
    expect(await models("opencode")).toMatchObject({ items: [], source: "none" });
    reports.report(SPACE, "opencode", {
      items: [{ id: "big", label: "Big", options: [] }],
      defaultModel: "big",
    });
    expect(await models("opencode")).toMatchObject({ source: "reported", defaultModel: "big" });
  });

  /** An ACP agent that answers `initialize` and `session/new`, or refuses the session as signed out. */
  const acpAgent =
    (session: "models" | "signed_out") =>
    (p: FakeProcess): void => {
      p.onWrite = (record, proc) => {
        if (record.method === "initialize") {
          proc.emit({ jsonrpc: "2.0", id: record.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        }
        if (record.method === "session/new") {
          proc.emit(
            session === "models"
              ? {
                  jsonrpc: "2.0",
                  id: record.id,
                  result: {
                    sessionId: "cur_probe",
                    models: {
                      currentModelId: "auto",
                      availableModels: [
                        { modelId: "auto", name: "Auto" },
                        { modelId: "gpt-x", name: "GPT X" },
                      ],
                    },
                  },
                }
              : {
                  jsonrpc: "2.0",
                  id: record.id,
                  error: { code: -32000, message: "Authentication required" },
                },
          );
        }
      };
    };

  it("asks an ACP harness for its models as the person before any job has, without a prompt", async () => {
    install("cursor");
    codex = acpAgent("models");
    const asked = await models("cursor");
    expect(asked).toMatchObject({ source: "harness", defaultModel: "auto" });
    expect(asked.items.map((m) => m.id)).toEqual(["auto", "gpt-x"]);
    const start = launcher.starts[0];
    expect(start).toMatchObject({ user: "m-priya", cwd: "/home/m-priya" });
    expect(start?.argv.slice(1)).toEqual(["acp"]);
    // In a config folder of its own, with the default mode's restrictive config, never the person's own.
    expect(start?.env.CURSOR_CONFIG_DIR).toBe("/home/m-priya/.cursor-turnpanel/models/config");
    expect(launcher.files.has("/home/m-priya/.cursor-turnpanel/models/config/cli-config.json")).toBe(true);
    const sent = (launcher.processes[0]?.written ?? []).map((r) => r.method);
    expect(sent).not.toContain("session/prompt");
    // Kept for the space, so the next picker doesn't start it again.
    expect((await models("cursor")).source).toBe("reported");
    expect(launcher.starts).toHaveLength(1);
  });

  it("says to sign in when an ACP harness refuses the session, and doesn't start one that isn't installed", async () => {
    expect((await models("cursor")).note).toMatch(/isn't installed/);
    expect(launcher.starts).toHaveLength(0);
    install("cursor");
    codex = acpAgent("signed_out");
    expect(await models("cursor")).toMatchObject({ items: [], source: "none" });
    expect((await models("cursor")).note).toMatch(/Sign in to Cursor/);
  });

  it("doesn't keep an ACP harness's failure from while the VM was starting", async () => {
    install("cursor");
    vm = "starting";
    expect(await models("cursor")).toMatchObject({ items: [], source: "none" });
    vm = "running";
    codex = acpAgent("models");
    expect(await models("cursor")).toMatchObject({ source: "harness", defaultModel: "auto" });
  });

  it("says when an ACP harness doesn't answer in time", async () => {
    install("opencode");
    codex = () => {};
    const out = await models("opencode");
    expect(out).toMatchObject({ items: [], source: "none" });
    expect(out.note).toMatch(/couldn't be asked/);
  });
});
