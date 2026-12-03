import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { defaultKeys, loadShortcutOverrides, saveShortcutOverrides, shortcut } from "../shell/shortcuts";
import { ShortcutSettings } from "./ShortcutSettings";

afterEach(() => saveShortcutOverrides({}));

describe("keyboard shortcut settings", () => {
  it("adds a binding alongside the defaults and saves it", async () => {
    const user = userEvent.setup();
    render(<ShortcutSettings />);
    await user.click(screen.getByRole("button", { name: "Add shortcut for New job" }));
    await user.keyboard("{Control>}{Shift>}j{/Shift}{/Control}");
    expect(shortcut("newJob").keys).toEqual(["Mod+N", "Alt+'", "Alt+N", "Mod+Shift+J"]);
    expect(loadShortcutOverrides().newJob).toEqual(shortcut("newJob").keys);
    expect(screen.getByRole("button", { name: "Reset all" })).toBeEnabled();
  });

  it("refuses a binding another entry uses and says which", async () => {
    const user = userEvent.setup();
    render(<ShortcutSettings />);
    await user.click(screen.getByRole("button", { name: "Add shortcut for New job" }));
    await user.keyboard("{Control>}k{/Control}");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      'already used by "Search conversations across spaces"',
    );
    expect(shortcut("newJob").keys).toContain("Mod+N");
  });

  it("removes one binding at a time and restores defaults", async () => {
    const user = userEvent.setup();
    render(<ShortcutSettings />);
    await user.click(screen.getByRole("button", { name: "Remove Ctrl+E from Archive the open job" }));
    expect(shortcut("archiveJob").keys).toEqual(["Alt+Shift+X"]);
    await user.click(screen.getByRole("button", { name: "Remove Alt+Shift+X from Archive the open job" }));
    expect(shortcut("archiveJob").keys).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Reset all" }));
    expect(shortcut("archiveJob").keys).toEqual(defaultKeys("archiveJob"));
  });

  it("cancels a recording with Escape", async () => {
    const user = userEvent.setup();
    render(<ShortcutSettings />);
    await user.click(screen.getByRole("button", { name: "Add shortcut for Archive the open job" }));
    await user.keyboard("{Escape}");
    expect(shortcut("archiveJob").keys).toEqual(defaultKeys("archiveJob"));
  });
});
