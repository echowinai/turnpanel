import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { SkillEditor } from "./SkillEditor";

// CodeMirror's geometry is covered in the browser. This fixture keeps its file text and edit contract.
vi.mock("../files/CodeEditor", () => ({
  default: ({
    path,
    value,
    readOnly,
    onChange,
  }: {
    path: string;
    value: string;
    readOnly: boolean;
    onChange: (text: string) => void;
  }) => (
    <textarea
      aria-label={`Edit ${path}`}
      value={value}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

async function source(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Markdown source" }));
  return screen.findByRole("textbox", { name: "SKILL.md" });
}

const space = { ...marketing, role: "admin" as const };
const skill = {
  name: "standup",
  description: "Daily notes",
  instructions: "---\nname: standup\ndescription: Daily notes\n---\nCollect updates.\n",
  path: "/space/skills/standup/SKILL.md",
  files: ["SKILL.md", "scripts/run.sh"],
  thirdParty: false,
  imported: false,
  triggers: [],
  scripts: ["scripts/run.sh"],
  scriptWarning: null,
  selfEvolving: true,
  selfEvolvingLocked: null,
};

describe("skill editor", () => {
  it("saves an edited SKILL.md as one skills.edit call", async () => {
    const edits: unknown[] = [];
    renderPage(<SkillEditor spaceId={space.id} name="standup" />, {
      space,
      tools: {
        "skills.use": () => skill,
        "skills.edit": (input) => {
          edits.push(input);
          return {
            revision: {
              id: "r1",
              skill: "standup",
              revision: 2,
              status: "applied",
              author: "Sam Rivera",
              createdAt: "2026-10-01T09:00:00.000Z",
              files: ["SKILL.md"],
            },
          };
        },
      },
    });
    const user = userEvent.setup();
    const box = await source(user);
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await user.type(box, "More.");
    expect(screen.getByText(/SKILL\.md \(unsaved\)/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(edits).toHaveLength(1));
    expect(edits[0]).toEqual({
      skill: "standup",
      path: "SKILL.md",
      content: "---\nname: standup\ndescription: Daily notes\n---\nCollect updates.\nMore.",
      expectedContent: skill.instructions,
    });
  });

  it("opens another file of the skill and can delete it", async () => {
    const edits: unknown[] = [];
    renderPage(<SkillEditor spaceId={space.id} name="standup" />, {
      space,
      tools: {
        "skills.use": () => skill,
        "files.read": (input) => ({
          path: (input as { path: string }).path,
          encoding: "utf8",
          content: "echo hi\n",
          size: 8,
          more: false,
        }),
        "skills.edit": (input) => {
          edits.push(input);
          return {
            revision: {
              id: "r2",
              skill: "standup",
              revision: 3,
              status: "applied",
              author: "Sam Rivera",
              createdAt: "2026-10-01T09:00:00.000Z",
              files: [],
            },
          };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "scripts/run.sh" }));
    expect(await screen.findByDisplayValue(/echo hi/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete file" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete file" }));
    await waitFor(() =>
      expect(edits).toEqual([
        { skill: "standup", path: "scripts/run.sh", delete: true, expectedContent: "echo hi\n" },
      ]),
    );
  });

  it("is read only without edit access", async () => {
    renderPage(<SkillEditor spaceId={space.id} name="standup" />, {
      space: { ...marketing, role: "viewer" as const },
      tools: { "skills.use": () => skill },
      visible: ["skills.use"],
    });
    expect(await source(userEvent.setup())).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

describe("skill editor checks and history", () => {
  const revision = (n: number, status = "applied") => ({
    id: `rev_${n}`,
    skill: "standup",
    revision: n,
    status,
    author: '{"person":"usr_sam","via":"session"}',
    createdAt: "2026-10-01T09:00:00.000Z",
    files: ["SKILL.md"],
  });
  const withFront = {
    ...skill,
    instructions: "---\nname: standup\ndescription: Daily notes\n---\n\nCollect **updates**.\n",
  };

  it("marks scripts, previews Markdown without its front matter and warns about the platform", async () => {
    renderPage(<SkillEditor spaceId={space.id} name="standup" />, {
      space,
      tools: {
        "skills.use": () => ({
          ...withFront,
          scriptWarning: "Ships shell scripts, which don't run on Windows.",
        }),
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("Platform note")).toBeInTheDocument();
    expect(screen.getByText("script")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Preview" }));
    const preview = screen.getByLabelText("Preview");
    expect(within(preview).getByText("updates").tagName).toBe("STRONG");
    expect(within(preview).queryByText(/description: Daily notes/)).toBeNull();
  });

  it("blocks saving a SKILL.md whose name does not match, and says why", async () => {
    renderPage(<SkillEditor spaceId={space.id} name="standup" />, {
      space,
      tools: { "skills.use": () => withFront },
    });
    const user = userEvent.setup();
    const box = await source(user);
    await user.clear(box);
    await user.type(box, "just words");
    expect(await screen.findByRole("alert")).toHaveTextContent(/front matter/);
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("saves with Cmd+S", async () => {
    const edits: unknown[] = [];
    renderPage(<SkillEditor spaceId={space.id} name="standup" />, {
      space,
      tools: {
        "skills.use": () => withFront,
        "skills.edit": (input) => {
          edits.push(input);
          return { revision: revision(3) };
        },
      },
    });
    const user = userEvent.setup();
    await user.type(await source(user), "More.");
    await user.keyboard("{Meta>}s{/Meta}");
    await waitFor(() => expect(edits).toHaveLength(1));
  });

  it("lists revisions and restores an earlier one", async () => {
    const rollbacks: unknown[] = [];
    renderPage(<SkillEditor spaceId={space.id} name="standup" />, {
      space,
      tools: {
        "skills.use": () => withFront,
        "skills.history": () => ({ items: [revision(3), revision(2, "proposed"), revision(1)], current: 3 }),
        "skills.rollback": (input) => {
          rollbacks.push(input);
          return { revision: revision(4) };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "History" }));
    const list = await screen.findByRole("list", { name: "Revisions" });
    expect(within(list).getByText("Current")).toBeInTheDocument();
    expect(within(list).getByText("Waiting")).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: "Restore revision 3" })).toBeNull();
    expect(within(list).queryByRole("button", { name: "Restore revision 2" })).toBeNull();
    await user.click(within(list).getByRole("button", { name: "Restore revision 1" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(rollbacks).toEqual([{ skill: "standup", revision: 1 }]));
  });

  it("is read only when asked, whatever the person may do", async () => {
    renderPage(<SkillEditor spaceId={space.id} name="standup" readOnly />, {
      space,
      tools: { "skills.use": () => withFront },
    });
    expect(await source(userEvent.setup())).toHaveAttribute("readonly");
    expect(screen.getByText("Read only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New file" })).toBeNull();
  });
});
