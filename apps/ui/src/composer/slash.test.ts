import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionsApi } from "../actions/context";
import {
  harnessSlashCommands,
  mergeSlashCommands,
  needsArguments,
  recentSlash,
  rememberSlash,
  resolveSlash,
  type SlashCommand,
  slashArguments,
  slashMenu,
  slashMenuQuery,
  slashScore,
  slashSuggestions,
  slashToken,
} from "./slash";
import { actionCommandName, pickSuggestion, turnPanelCommands } from "./turnpanel-commands";

const cmd = (
  name: string,
  source: SlashCommand["source"],
  extra: Partial<SlashCommand> = {},
): SlashCommand => ({
  key: `${source}:${name}`,
  name,
  source,
  ...extra,
});

beforeEach(() => window.localStorage.clear());

describe("the slash menu's trigger", () => {
  it("opens only for a slash at the very start, while just a name is typed", () => {
    expect(slashMenuQuery("/")).toBe("");
    expect(slashMenuQuery("/Comp")).toBe("comp");
    expect(slashMenuQuery("/compact now")).toBeNull();
    expect(slashMenuQuery(" /compact")).toBeNull();
    expect(slashMenuQuery("hello /x")).toBeNull();
    expect(slashMenuQuery("see https://example.com/a")).toBeNull();
    expect(slashMenuQuery("/usr/bin")).toBeNull();
    expect(slashMenuQuery("")).toBeNull();
  });

  it("follows a chosen command into its arguments", () => {
    const model = cmd("model", "turnpanel", { argumentHint: "<model>" });
    expect(slashArguments("/model gp", [model])).toEqual({ command: model, args: "gp" });
    expect(slashArguments("/model ", [model])).toEqual({ command: model, args: "" });
    expect(slashArguments("/model", [model])).toBeNull();
    expect(slashArguments("/nope x", [model])).toBeNull();
  });

  it("knows which arguments are required", () => {
    expect(needsArguments(cmd("rename", "turnpanel", { argumentHint: "<title>" }))).toBe(true);
    expect(needsArguments(cmd("new", "turnpanel", { argumentHint: "[what to do]" }))).toBe(false);
    expect(
      needsArguments(
        cmd("compact", "harness", { argumentHint: "<optional custom summarization instructions>" }),
      ),
    ).toBe(false);
    expect(needsArguments(cmd("help", "turnpanel"))).toBe(false);
  });
});

describe("filtering", () => {
  it("ranks the whole name, then its start, then a word in it, then letters in order", () => {
    const score = (q: string, name: string, description?: string) => slashScore(q, { name, description });
    expect(score("compact", "compact")).toBeGreaterThan(score("comp", "compact") ?? 0);
    expect(score("comp", "compact")).toBeGreaterThan(score("notes", "release-notes") ?? 0);
    expect(score("notes", "release-notes")).toBeGreaterThan(score("rnts", "release-notes") ?? 0);
    expect(score("rnts", "release-notes")).not.toBeNull();
    expect(score("xyz", "compact")).toBeNull();
    expect(score("summary", "compact", "Clear history but keep a summary")).toBe(100);
  });

  it("lists matches best first, recent ones ahead of equal matches", () => {
    const rows = [cmd("review", "harness"), cmd("release-notes", "skill"), cmd("rename", "turnpanel")];
    const [group] = slashMenu(rows, "re", ["skill:release-notes"], "Claude Code");
    expect(group?.items.map((c) => c.name)).toEqual(["release-notes", "rename", "review"]);
    expect(slashMenu(rows, "zzz", [], "Claude Code")).toEqual([]);
  });

  it("groups by source with nothing typed, recently used first", () => {
    const rows = [
      cmd("new", "turnpanel"),
      cmd("review", "harness"),
      cmd("compact", "harness"),
      cmd("brand-voice", "skill"),
      cmd("fix", "project"),
    ];
    const groups = slashMenu(rows, "", ["turnpanel:new", "harness:gone"], "Claude Code");
    expect(groups.map((g) => [g.label, g.items.map((c) => c.name)])).toEqual([
      ["Recent", ["new"]],
      ["Claude Code", ["compact", "review"]],
      ["Skills", ["brand-voice"]],
      ["Project", ["fix"]],
    ]);
  });

  it("remembers recently used commands, newest first", () => {
    rememberSlash("turnpanel:new");
    rememberSlash("harness:review");
    rememberSlash("turnpanel:new");
    expect(recentSlash()).toEqual(["turnpanel:new", "harness:review"]);
  });

  it("suggests argument values that start with what is typed, then those that contain it", () => {
    const model = cmd("model", "turnpanel", {
      suggestions: [
        { value: "opus", label: "Opus 5.5" },
        { value: "sonnet", label: "Sonnet 5.5" },
        { value: "haiku", label: "Haiku 5.5 (fast opus helper)" },
      ],
    });
    expect(slashSuggestions(model, "").map((s) => s.value)).toEqual(["opus", "sonnet", "haiku"]);
    expect(slashSuggestions(model, "op").map((s) => s.value)).toEqual(["opus", "haiku"]);
    expect(pickSuggestion(model.suggestions ?? [], "sonnet 5.5")?.value).toBe("sonnet");
  });
});

describe("sources", () => {
  it("lists the harness's commands and the space's skills it doesn't already have", () => {
    const rows = harnessSlashCommands(
      [
        { name: "brand-voice", source: "skill", description: "Our tone" },
        { name: "review", source: "harness" },
      ],
      [{ name: "Brand Voice" }, { name: "write release notes", description: "Draft notes" }],
    );
    expect(rows.map((r) => [r.name, r.source])).toEqual([
      ["brand-voice", "skill"],
      ["review", "harness"],
      ["write-release-notes", "skill"],
    ]);
    expect(slashToken("  Brand  Voice ")).toBe("brand-voice");
  });

  it("prefers TurnPanel's command where a harness has one of the same name, and keeps both", () => {
    const own = cmd("compact", "turnpanel", { run: () => {} });
    const theirs = cmd("compact", "harness");
    const all = mergeSlashCommands([own], [theirs]);
    expect(all).toEqual([own, theirs]);
    expect(resolveSlash(all, "COMPACT")).toBe(own);
    expect(slashArguments("/compact x", all, theirs)?.command).toBe(theirs);
  });
});

describe("TurnPanel's commands", () => {
  const actions = (allowed: (id: string) => boolean = () => true) => {
    const run = vi.fn((id: string) => ({ ok: true as const, action: { id } as never, params: {} }));
    const api: ActionsApi = {
      check: (id) =>
        allowed(id) ? { ok: true, action: { id } as never, params: {} } : { ok: false, reason: "no" },
      run,
    };
    return { api, run };
  };

  it("name registry actions after their ids", () => {
    expect(actionCommandName("memory.open")).toBe("memory");
    expect(actionCommandName("automations.new")).toBe("new-automations");
    expect(actionCommandName("jobs.new")).toBe("new");
    expect(actionCommandName("spaces.settings")).toBe("space-settings");
  });

  it("put the job's own controls first, and the rest of the registry after", () => {
    const { api } = actions();
    const compact = vi.fn();
    const rows = turnPanelCommands({
      actions: api,
      openMenu: () => {},
      job: {
        jobId: "job_1",
        turnActive: false,
        compact,
        stop: () => {},
        model: { run: () => {}, suggestions: [{ value: "opus" }] },
      },
    });
    const names = rows.map((r) => r.name);
    expect(names.slice(0, 4)).toEqual(["new", "model", "compact", "stop"]);
    expect(names).toEqual(
      expect.arrayContaining(["files", "browser", "app", "settings", "help", "memory", "skills"]),
    );
    expect(names).not.toContain("sign-out-session");
    expect(new Set(names).size).toBe(names.length);
    expect(rows.every((r) => r.source === "turnpanel")).toBe(true);
    expect(rows.find((r) => r.name === "stop")?.disabled).toBe("Nothing is running.");
    rows.find((r) => r.name === "compact")?.run?.("");
    expect(compact).toHaveBeenCalled();
  });

  it("run registry actions through the action runner, with what was typed", () => {
    const { api, run } = actions();
    const rows = turnPanelCommands({
      actions: api,
      openMenu: () => {},
      job: { jobId: "job_1", turnActive: true, workdir: "/work/site" },
      apps: [{ id: "app_tracker", name: "Tracker" }],
    });
    const by = (name: string) => rows.find((r) => r.name === name);
    by("new")?.run?.("Write the changelog");
    expect(run).toHaveBeenLastCalledWith("jobs.new", { prompt: "Write the changelog" });
    by("files")?.run?.("");
    expect(run).toHaveBeenLastCalledWith("files.open", { path: "/work/site" });
    by("browser")?.run?.("");
    expect(run).toHaveBeenLastCalledWith("jobs.browser", { jobId: "job_1" });
    by("app")?.run?.("tracker");
    expect(run).toHaveBeenLastCalledWith("apps.open", { appId: "app_tracker" });
    expect(() => by("app")?.run?.("nothing")).toThrow(/no app called/);
    by("settings")?.run?.("signing in");
    expect(run).toHaveBeenLastCalledWith("settings.open", { section: "signing-in" });
  });

  it("leave out what the person can't do", () => {
    const { api } = actions((id) => id !== "jobs.new" && id !== "memory.open");
    const names = turnPanelCommands({ actions: api, openMenu: () => {} }).map((r) => r.name);
    expect(names).not.toContain("new");
    expect(names).not.toContain("memory");
    expect(names).not.toContain("compact");
  });

  it("/help shows the whole menu again", () => {
    const openMenu = vi.fn();
    const rows = turnPanelCommands({ actions: actions().api, openMenu });
    rows.find((r) => r.name === "help")?.run?.("");
    expect(openMenu).toHaveBeenCalled();
  });
});
