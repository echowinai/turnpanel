import { harnessTools } from "@turnpanel/api";
import { expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import type { DirectorService } from "./service.js";
import { registerDirectorTools } from "./tools.js";

it("keeps unavailable preferences in order and rechecks sign-in without disclosing identity", async () => {
  const principal = session("usr_sam");
  const registry = new ToolRegistry(
    new Broker(new FakeFacts().person("usr_sam", "admin")),
    new MemoryAudit(),
  );
  let installed = false;
  let signedIn = false;
  registry.implement(harnessTools.harnessesAccounts, () => ({
    items: [
      {
        harness: "codex",
        label: "Codex",
        loginFlow: "browser",
        accountScope: "person" as const,
        state: signedIn ? ("signed_in" as const) : ("signed_out" as const),
        accountLabel: "sam@example.com",
        method: null,
        checkedAt: null,
        signedInAt: null,
        signInSpace: null,
      },
    ],
  }));
  const agentPreferences = ["codex", "pi", "missing", "blocked"].map((harness) => ({
    harness,
    model: "example",
    guidance: "Reviews",
  }));
  registerDirectorTools(
    registry,
    { settings: () => ({ agentPreferences }) } as unknown as DirectorService,
    undefined,
    async (req) => {
      expect(req).toMatchObject({ principal, space: "spc_garden", tool: "jobs.subAgentOptions" });
      return {
        unrestricted: true,
        default: null,
        notInstalled: [
          ...(!installed ? [{ harness: "codex", label: "Codex", next: "prepare" }] : []),
          { harness: "missing", label: "Missing", next: "ask_admin" },
          { harness: "blocked", label: "Blocked", next: "blocked" },
        ],
        harnesses: (installed ? ["codex", "pi"] : ["pi"]).map((harness) => ({
          harness,
          label: harness,
          allModels: true,
          models: [{ id: "example", name: "Example" }],
        })),
      };
    },
  );
  const check = () =>
    registry.call({ principal, tool: "director.routing", input: { spaceId: "spc_garden" } });
  const before = await check();
  expect(before).toMatchObject({ availability: ["offer_install", "listed", "unavailable", "unavailable"] });
  expect(await check()).toEqual(before);
  installed = true;
  const first = await check();
  expect(first).toMatchObject({ availability: ["sign_in", "listed", "unavailable", "unavailable"] });
  expect(JSON.stringify(first)).not.toContain("sam@example.com");
  signedIn = true;
  expect(await check()).toMatchObject({ availability: ["listed", "listed", "unavailable", "unavailable"] });
});
