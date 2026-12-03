import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parseInlineTags } from "@turnpanel/ui-schema";
import { describe, expect, it, vi } from "vitest";
import { useActionsApi } from "../actions/context";
import type { ActionEnv } from "../actions/handlers";
import type { SurfaceHost } from "../surfaces";
import { makeSpace, owner, sam } from "../testing/fixtures";
import { Prose } from "./prose";

const SPACE = "spc_01hzyabcdefghjkmnpqrstvwxy";
const garden = makeSpace({ id: SPACE, name: "Garden plans" });

/** A reply drawn with the frame's action runner, as the job page does. */
function Reply({ text, env, me = owner }: { text: string; env: ActionEnv; me?: typeof owner }) {
  const actions = useActionsApi({ env, me, spaces: [garden], visible: null });
  const host: SurfaceHost = {
    onOutcome: () => {},
    describeAction: (id, params) => {
      const v = actions.check(id, params, "agent");
      return v.ok
        ? { ok: true, label: v.action.label, icon: v.action.icon }
        : { ok: false, reason: v.reason, label: v.action?.label, icon: v.action?.icon };
    },
    runAction: (id, params) => void actions.run(id, params, "agent"),
  };
  return <Prose text={text} host={host} />;
}

function env(): ActionEnv {
  return {
    navigate: vi.fn(),
    spaceId: SPACE,
    openNewSpace: vi.fn(),
    showShortcuts: vi.fn(),
    toggleTheme: vi.fn(),
    toggleRight: vi.fn(),
  };
}

describe("an agent's action buttons", () => {
  it("parses the tag with params as attributes or JSON, and keeps consecutive buttons on one row", () => {
    const text = [
      'Let\'s create a space. <action id="spaces.new" label="Create a space" />',
      '<action id="files.open" file="/work/plan.md">Show the plan</action>',
      '<action id="settings.open" params=\'{"section": "people"}\' />',
    ].join("\n");
    const tags = parseInlineTags(text).flatMap((s) => (s.kind === "tag" ? [s.tag] : []));
    expect(tags).toEqual([
      { tag: "action", id: "spaces.new", label: "Create a space", params: {} },
      { tag: "action", id: "files.open", label: "Show the plan", params: { file: "/work/plan.md" } },
      { tag: "action", id: "settings.open", params: { section: "people" } },
    ]);
    render(<Prose text={text} host={{ onOutcome: () => {} }} />);
    const rows = ["Create a space", "Show the plan", "settings.open"].map(
      (name) => screen.getByRole("button", { name }).parentElement?.parentElement,
    );
    expect(new Set(rows).size).toBe(1);
  });

  it("draws a compact chip that does the action in this window", async () => {
    const e = env();
    render(
      <Reply
        env={e}
        text={
          'Sure. <action id="spaces.new" label="Create a space" /> <action id="memory.open" tab="archived" />'
        }
      />,
    );
    const create = screen.getByRole("button", { name: "Create a space" });
    expect(create.className).toContain("inline-flex");
    expect(create.querySelector("svg")).not.toBeNull();
    await userEvent.click(create);
    expect(e.openNewSpace).toHaveBeenCalled();
    // No label: the action's own.
    await userEvent.click(screen.getByRole("button", { name: "Memory" }));
    expect(e.navigate).toHaveBeenCalledWith(`/spaces/${SPACE}/memory?tab=archived`);
  });

  it("dims an unknown id, bad params, or what the person can't do, with the reason as its tooltip", async () => {
    const e = env();
    render(
      <Reply
        env={e}
        me={sam}
        text={[
          '<action id="spaces.fly" label="Fly away" />',
          '<action id="settings.open" section="nowhere" label="Somewhere" />',
          '<action id="jobs.open" params=\'{not json}\' label="Broken" />',
          '<action id="spaces.new" label="Create a space" />',
          '<action id="theme.toggle" label="Dark mode" />',
        ].join("\n")}
      />,
    );
    const unknown = screen.getByRole("button", { name: "Fly away" });
    expect(unknown).toHaveAttribute("aria-disabled", "true");
    expect(unknown).toHaveAttribute("title", "There is no action called spaces.fly.");
    expect(screen.getByRole("button", { name: "Somewhere" }).getAttribute("title")).toContain("section");
    expect(screen.getByRole("button", { name: "Broken" }).getAttribute("title")).toContain("JSON");
    // Sam is a member, not an admin: no New space for him.
    expect(screen.getByRole("button", { name: "Create a space" })).toHaveAttribute(
      "title",
      "You can't use New space here.",
    );
    expect(screen.getByRole("button", { name: "Dark mode" }).getAttribute("title")).toContain(
      "command palette",
    );
    for (const name of ["Fly away", "Create a space", "Dark mode"])
      await userEvent.click(screen.getByRole("button", { name }));
    expect(e.openNewSpace).not.toHaveBeenCalled();
    expect(e.toggleTheme).not.toHaveBeenCalled();
  });

  it("is text when it isn't one: no id or a malformed id", () => {
    const text = '<action label="x" /> <action id="Spaces New" />';
    expect(parseInlineTags(text).every((s) => s.kind === "text")).toBe(true);
  });

  it("shows its label as written, Markdown characters and all", () => {
    const [seg] = parseInlineTags('<action id="files.open" file="/work/q3_plan.md">Open q3_plan.md</action>');
    expect(seg?.kind === "tag" && seg.tag.tag === "action" ? seg.tag.label : undefined).toBe(
      "Open q3_plan.md",
    );
  });
});
