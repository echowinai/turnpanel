import { describe, expect, it } from "vitest";
import { TOOLS } from "./registry.js";
import { type AnyTool, directorRuleFor, reachableByDirector } from "./tool.js";

/** The Director rule of every tool (director.md §4, §4.2, §4.3). The tables there are the decisions. */

const PRIVILEGED = new Set(["self", "workspace_admin", "space_admin"]);

const byName = (name: string): AnyTool => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
};

// A static rule is tested with no input; a conditional one is tested by the cases below.
const staticRule = (tool: AnyTool): string | undefined =>
  typeof tool.director === "function" ? undefined : (tool.director ?? "allow");

const staticNames = (rule: string) =>
  TOOLS.filter((t) => staticRule(t) === rule)
    .map((t) => t.name)
    .sort();

const NEVER = [
  "account.connect",
  "automations.consent",
  "automations.setWebhookSecret",
  "backups.targets.add",
  "canvas.interact",
  "github.cancelConnect",
  "github.useToken",
  "harnesses.login",
  "integrations.linkSpace",
  "integrations.setSpaceGrant",
  "keys.create",
  "outcomes.checkNow",
  "people.transferOwnership",
  "people.turnpanelLink",
  "providers.set",
  "push.subscribe",
  "push.unsubscribe",
  "secrets.set",
  "services.consent",
  "services.reviewUpdate",
];

const CONFIRM = [
  "account.disconnect",
  "accounts.remove",
  "apps.uninstall",
  "backups.plan.set",
  "backups.recoveryKey.replace",
  "backups.restore.files",
  "backups.restore.resume",
  "backups.restore.space",
  "backups.targets.remove",
  "baseImage.download",
  "env.delete",
  "extensions.install",
  "extensions.publish",
  "extensions.update",
  "github.signOut",
  "harnesses.logout",
  "harnesses.remove",
  "import.start",
  "integrations.copy",
  "integrations.disconnect",
  "jobs.delete",
  "jobs.takeOver",
  "keys.revoke",
  "move.cancel",
  "move.cleanup",
  "move.code",
  "move.confirm",
  "move.finish",
  "move.start",
  "move.switch",
  "move.undo",
  "nodes.approve",
  "nodes.join",
  "nodes.remove",
  "outcomes.create",
  "people.invite",
  "people.remove",
  "people.revokeInvite",
  "people.setRole",
  "reaching.setAddress",
  "secrets.delete",
  "server.update",
  "server.updateSpace",
  "services.delete",
  "settings.airGap",
  "settings.set",
  "skills.remove",
  "space.migrate",
  "spaces.archive",
  "spaces.delete",
  "spaces.move",
  "tunnel.claim",
  "tunnel.disable",
  "tunnel.domains.add",
  "tunnel.domains.remove",
  "tunnel.enable",
  "tunnel.release",
  "tunnel.rename",
];

describe("Director rules", () => {
  it("gives every reachable privileged tool an explicit decision", () => {
    const undecided = TOOLS.filter(
      (t) => reachableByDirector(t) && PRIVILEGED.has(t.access) && t.director === undefined,
    ).map((t) => t.name);
    expect(undecided).toEqual([]);
  });

  it("refuses exactly the tools director.md §4.2 names, plus tools that always take a secret", () => {
    expect(staticNames("never").filter((n) => !n.startsWith("director."))).toEqual(NEVER);
  });

  it("asks before exactly the tools director.md §4.3 names", () => {
    expect(staticNames("confirm")).toEqual(CONFIRM);
  });

  it("allows what the tables leave out", () => {
    for (const name of [
      "inbox.tasks.pending",
      "tunnel.status",
      "tunnel.checkName",
      "tunnel.domains.list",
      "backups.restore.status",
      "move.get",
      "move.list",
      "move.plan",
    ]) {
      expect(directorRuleFor(byName(name), {}), name).toBe("allow");
    }
  });

  it("never lets Director change its own settings, and lets it read its own work", () => {
    // director.work only reads: the jobs Director started, which it needs to keep track of (director.md section 7).
    const own = TOOLS.filter(
      (t) =>
        t.name.startsWith("director.") &&
        !["director.work", "director.overview", "director.routing", "director.routing.set"].includes(t.name),
    );
    expect(own.length).toBeGreaterThan(0);
    for (const tool of own) expect(directorRuleFor(tool, {}), tool.name).toBe("never");
    expect(directorRuleFor(byName("director.overview"), {})).toBe("allow");
    expect(byName("director.routing").annotations?.readOnlyHint).toBe(true);
    for (const name of ["director.routing", "director.routing.set"]) {
      const tool = byName(name);
      expect(tool.exposure.job).toBe(false);
      expect(directorRuleFor(tool, {})).toBe("allow");
    }
    const work = byName("director.work");
    expect(work.annotations?.readOnlyHint).toBe(true);
    expect(directorRuleFor(work, {})).toBe("allow");
  });

  it("confirms creation under the space identity and leaves member drafts to consent", () => {
    const tool = byName("services.create");
    expect(directorRuleFor(tool, { definition: { runAs: "space" } })).toBe("confirm");
    expect(directorRuleFor(tool, { definition: {} })).toBe("allow");
  });

  it("decides spaces.create from the runtime", () => {
    const tool = byName("spaces.create");
    expect(directorRuleFor(tool, { runtime: "host" })).toBe("confirm");
    expect(directorRuleFor(tool, { runtime: "sandbox" })).toBe("allow");
    expect(directorRuleFor(tool, {})).toBe("allow");
  });

  it("decides ports.confirm from share", () => {
    const tool = byName("ports.confirm");
    expect(directorRuleFor(tool, { port: 3000, allow: true, share: true })).toBe("never");
    expect(directorRuleFor(tool, { port: 3000, allow: true })).toBe("allow");
    expect(directorRuleFor(tool, { port: 3000, allow: true, share: false })).toBe("allow");
  });

  it("confirms a permission mode that runs without asking", () => {
    const harness = byName("harnesses.setPermissionMode");
    expect(directorRuleFor(harness, { harness: "claude-code", mode: "bypassPermissions" })).toBe("confirm");
    expect(directorRuleFor(harness, { harness: "claude-code", mode: "acceptEdits" })).toBe("allow");
    const job = byName("jobs.setPermissionMode");
    expect(directorRuleFor(job, { jobId: "job_1", mode: "bypassPermissions" })).toBe("confirm");
    expect(directorRuleFor(job, { jobId: "job_1", mode: "acceptEdits" })).toBe("allow");
  });

  it("confirms widening autonomy, boundaries, budget or spaces on outcomes.update", () => {
    const tool = byName("outcomes.update");
    expect(directorRuleFor(tool, { outcomeId: "out_1", status: "paused" })).toBe("allow");
    expect(directorRuleFor(tool, { outcomeId: "out_1", autonomy: "propose_each_cycle" })).toBe("allow");
    expect(directorRuleFor(tool, { outcomeId: "out_1", autonomy: "bounded_auto" })).toBe("confirm");
    expect(directorRuleFor(tool, { outcomeId: "out_1", boundaries: "Updated" })).toBe("confirm");
    expect(directorRuleFor(tool, { outcomeId: "out_1", budgetUsd: 50 })).toBe("confirm");
    expect(directorRuleFor(tool, { outcomeId: "out_1", spaceIds: ["spc_1"] })).toBe("confirm");
  });

  it("refuses a call that carries a secret value and allows the same call without one", () => {
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["integrations.authorize", { callback: { code: "x", state: "y" } }, {}],
      ["integrations.connect", { credential: "k" }, { target: "x" }],
      ["integrations.connect", { secretHeaders: { "X-Api-Key": "k" } }, {}],
      ["integrations.connect", { oauthClientSecret: "k" }, {}],
      ["integrations.update", { credential: "k" }, { enabled: false }],
      ["providers.discover", { apiKey: "k" }, { name: "p" }],
      ["providers.test", { headers: [{ name: "X", value: "k" }] }, { name: "p", headers: [] }],
      ["web.defaults.set", { credential: "k" }, { provider: "default" }],
      ["web.settings.set", { credential: "k" }, { provider: "default" }],
      ["backups.targets.update", { secretAccessKey: "k" }, { name: "n" }],
    ];
    for (const [name, secret, plain] of cases) {
      expect(directorRuleFor(byName(name), secret), `${name} with a secret`).toBe("never");
      expect(directorRuleFor(byName(name), plain), `${name} without`).toBe("allow");
    }
  });
});
