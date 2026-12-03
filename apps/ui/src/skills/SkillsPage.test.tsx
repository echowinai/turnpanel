import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { fieldNotes, makeSpace, marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { SkillsPage } from "./SkillsPage";

const space = { ...marketing, role: "admin" as const };

const skill = (name: string, o: Record<string, unknown> = {}) => ({
  name,
  description: `Does ${name}`,
  path: `/space/skills/${name}/SKILL.md`,
  thirdParty: false,
  imported: false,
  triggers: [],
  fileCount: 1,
  scripts: [],
  scriptWarning: null,
  selfEvolving: true,
  selfEvolvingLocked: null,
  ...o,
});

const SKILLS = [
  skill("release-notes", {
    triggers: ["release notes", "changelog"],
    fileCount: 3,
    scripts: ["scripts/collect.sh"],
    scriptWarning: "Ships shell scripts.",
  }),
  skill("standup", {
    imported: true,
    thirdParty: true,
    selfEvolving: false,
    selfEvolvingLocked: "Changes wait for review until someone here has read this skill.",
  }),
  skill("triage", { imported: true, selfEvolving: false }),
];

const calls: { tool: string; input: unknown }[] = [];

function page(
  extra: Record<string, (input: unknown) => unknown> = {},
  proposals: unknown[] = [],
  me?: { id: string; role: "member" },
) {
  calls.length = 0;
  const record = (tool: string, out: unknown) => (input: unknown) => {
    calls.push({ tool, input });
    return out;
  };
  return renderPage(<SkillsPage />, {
    space,
    ...(me ? { me } : {}),
    tools: {
      "skills.find": () => ({ items: SKILLS }),
      "skills.review": (input) => {
        const i = input as { decision: string };
        if (i.decision === "list") return { items: proposals };
        calls.push({ tool: "skills.review", input });
        return { items: [] };
      },
      "skills.remove": record("skills.remove", { ok: true }),
      "skills.configure": (input) => {
        calls.push({ tool: "skills.configure", input });
        return input;
      },
      "skills.install": (input) => {
        calls.push({ tool: "skills.install", input });
        return { installed: ["pull-requests"] };
      },
      ...extra,
    },
  });
}

describe("skills screen", () => {
  it("shows each skill with its source, triggers, files, script note and lock", async () => {
    page();
    const card = await screen.findByRole("article", { name: "release-notes" });
    expect(within(card).getByText("TurnPanel")).toBeInTheDocument();
    expect(within(card).getByText("release notes")).toBeInTheDocument();
    expect(within(card).getByText("changelog")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "3 files" })).toBeInTheDocument();
    expect(within(card).getByText("Platform note")).toBeInTheDocument();
    expect(within(card).getByText("scripts")).toBeInTheDocument();
    const locked = screen.getByRole("article", { name: "standup" });
    expect(within(locked).getByText("Not reviewed")).toBeInTheDocument();
    expect(within(locked).getByText("locked")).toBeInTheDocument();
    expect(within(locked).queryByRole("switch")).toBeNull();
  });

  it("filters by source and keeps the counts", async () => {
    page();
    const user = userEvent.setup();
    await screen.findByRole("article", { name: "standup" });
    expect(screen.getByRole("button", { name: /Imported/ })).toHaveTextContent("2");
    await user.click(screen.getByRole("button", { name: /Imported/ }));
    expect(screen.queryByRole("article", { name: "release-notes" })).toBeNull();
    expect(screen.getByRole("article", { name: "triage" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Written here/ }));
    expect(screen.getByRole("article", { name: "release-notes" })).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "triage" })).toBeNull();
  });

  it("combines fuzzy search with source filters and marks matches", async () => {
    page();
    const user = userEvent.setup();
    await screen.findByRole("article", { name: "standup" });
    await user.click(screen.getByRole("button", { name: /Written here/ }));
    await user.type(screen.getByRole("searchbox", { name: "Search skills" }), "stdp");
    expect(screen.queryByRole("article", { name: "standup" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Imported/ }));
    expect(await screen.findByRole("article", { name: "standup" })).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "release-notes" })).toBeNull();
    expect(
      within(screen.getByRole("article", { name: "standup" })).getAllByText(/./, { selector: "mark" }).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("1 found")).toBeInTheDocument();
    await user.clear(screen.getByRole("searchbox", { name: "Search skills" }));
    await user.click(screen.getByRole("button", { name: /Written here/ }));
    await user.type(screen.getByRole("searchbox", { name: "Search skills" }), "changelog");
    expect(await screen.findByRole("article", { name: "release-notes" })).toBeInTheDocument();
  });

  it("turns self-evolving off with skills.configure", async () => {
    page();
    const user = userEvent.setup();
    const card = await screen.findByRole("article", { name: "release-notes" });
    await user.click(within(card).getByRole("switch", { name: "Self-evolving for release-notes" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        tool: "skills.configure",
        input: { skill: "release-notes", selfEvolving: false },
      }),
    );
  });

  it("removes a skill only after asking", async () => {
    page();
    const user = userEvent.setup();
    const card = await screen.findByRole("article", { name: "triage" });
    await user.click(within(card).getByRole("button", { name: "Remove triage" }));
    expect(calls.some((c) => c.tool === "skills.remove")).toBe(false);
    await user.click(within(within(card).getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls).toContainEqual({ tool: "skills.remove", input: { skill: "triage" } }));
  });

  it("installs from a folder and says the skill is not reviewed", async () => {
    page();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Import" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Install" })).toBeDisabled();
    await user.type(within(dialog).getByPlaceholderText(/skills\/standup/), "/home/sam/skills/pull-requests");
    await user.click(within(dialog).getByRole("button", { name: "Install" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        tool: "skills.install",
        input: { from: "/home/sam/skills/pull-requests" },
      }),
    );
    expect(await within(dialog).findByText("Installed 1 skill")).toBeInTheDocument();
    expect(within(dialog).getByText(/pull-requests/)).toBeInTheDocument();
  });

  it("applies a proposed change and counts it on the skill", async () => {
    page({}, [
      {
        id: "rev_9",
        skill: "triage",
        revision: 4,
        status: "proposed",
        author: '{"job":"job_1"}',
        createdAt: "2026-10-01T09:00:00.000Z",
        files: ["SKILL.md"],
      },
    ]);
    const user = userEvent.setup();
    expect(await screen.findByText("Proposed changes (1)")).toBeInTheDocument();
    expect(screen.getByText(/by a job/)).toBeInTheDocument();
    expect(
      within(screen.getByRole("article", { name: "triage" })).getByText("Change proposed"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        tool: "skills.review",
        input: { revisionId: "rev_9", decision: "apply" },
      }),
    );
  });

  it("opens an unreviewed import to read only, with a way to mark it reviewed", async () => {
    page({
      "skills.use": () => ({
        ...skill("standup", { thirdParty: true, imported: true }),
        instructions: "---\nname: standup\ndescription: d\n---\nx\n",
        files: ["SKILL.md"],
      }),
    });
    const user = userEvent.setup();
    const card = await screen.findByRole("article", { name: "standup" });
    await user.click(within(card).getByRole("button", { name: "View skill standup" }));
    expect(await screen.findByRole("heading", { name: "standup" })).toBeInTheDocument();
    expect(await screen.findByText("Not reviewed yet")).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Markdown source" }));
    expect(await screen.findByRole("textbox", { name: "SKILL.md" })).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Mark as reviewed" })).toBeInTheDocument();
  });

  it("copies a skill to a space the person can add skills to, asking before it touches a taken name", async () => {
    const viewing = makeSpace({ id: "spc_board", name: "Board", icon: "B", role: "viewer" });
    const archived = {
      ...makeSpace({ id: "spc_old", name: "Old", icon: "O" }),
      archivedAt: "2026-10-01T00:00:00Z",
    };
    const sent: unknown[] = [];
    page(
      {
        "spaces.list": () => ({ items: [space, { ...fieldNotes, role: "member" }, viewing, archived] }),
        "skills.copy": (input) => {
          sent.push(input);
          const i = input as { onConflict: string };
          return i.onConflict === "ask"
            ? {
                status: "conflict",
                name: "release-notes",
                spaceId: "spc_fieldnotes",
                suggestedName: "release-notes-copy",
              }
            : {
                status: "copied",
                name: "release-notes-copy",
                spaceId: "spc_fieldnotes",
                suggestedName: null,
              };
        },
      },
      [],
      { id: sam.id, role: "member" },
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Copy release-notes to another space" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("radio", { name: "Field notes" }));
    expect(within(dialog).queryByRole("radio", { name: "Board" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("radio", { name: "Old" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("radio", { name: "Marketing" })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));

    expect(await within(dialog).findByText(/already has a skill called release-notes/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Replace theirs" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Keep both, as release-notes-copy" }));
    expect(await within(dialog).findByText(/Field notes now has release-notes-copy/)).toBeInTheDocument();
    expect(sent).toEqual([
      { skill: "release-notes", toSpace: "spc_fieldnotes", onConflict: "ask" },
      { skill: "release-notes", toSpace: "spc_fieldnotes", onConflict: "keep_both" },
    ]);
  });

  it("shows the server's refusal when a copy fails", async () => {
    page({
      "spaces.list": () => ({ items: [space, { ...fieldNotes, role: "member" }] }),
      "skills.copy": () =>
        new ApiError("not_found", "That space doesn't exist, or you aren't a member of it."),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Copy triage to another space" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("radio", { name: "Field notes" }));
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(await within(dialog).findByText(/aren't a member of it/)).toBeInTheDocument();
  });
});
