import { describe, expect, it } from "vitest";
import { piCommands } from "../pi/commands.js";
import { acpCommands } from "./commands.js";

describe("an ACP agent's commands", () => {
  it("come from its available_commands_update, with the hint for their input", () => {
    expect(
      acpCommands("cursor", {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "web", description: "Search the web", input: { hint: "query to search for" } },
          { name: "plan", description: "Plan before acting" },
          { name: "login", description: "Sign in" },
          { name: "team:deploy", description: "Deploy" },
          { name: "", description: "nameless" },
        ],
      }),
    ).toEqual([
      { name: "web", source: "harness", description: "Search the web", argumentHint: "query to search for" },
      { name: "plan", source: "harness", description: "Plan before acting" },
      { name: "team:deploy", source: "plugin", description: "Deploy" },
    ]);
  });
});

describe("pi's commands", () => {
  it("come from get_commands: skills without their prefix, prompts by scope, and never TurnPanel's own", () => {
    expect(
      piCommands(
        {
          commands: [
            {
              name: "fix-tests",
              description: "Fix failing tests",
              source: "prompt",
              sourceInfo: { scope: "project" },
            },
            {
              name: "standup",
              description: "Write a standup",
              source: "prompt",
              sourceInfo: { scope: "user" },
            },
            { name: "skill:brand-voice", description: "Our tone", source: "skill" },
            { name: "llama", source: "extension" },
            { name: "turnpanel-permission-mode", source: "extension" },
          ],
        },
        ["turnpanel-permission-mode"],
      ),
    ).toEqual([
      { name: "fix-tests", source: "project", description: "Fix failing tests" },
      { name: "standup", source: "user", description: "Write a standup" },
      { name: "brand-voice", source: "skill", description: "Our tone" },
      { name: "llama", source: "plugin" },
    ]);
  });
});
