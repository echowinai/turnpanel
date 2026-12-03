import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { MemoryPage, nameFrom } from "./MemoryPage";

const entry = (name: string, o: Record<string, unknown> = {}) => ({
  name,
  description: `About ${name}`,
  kind: "project",
  pinned: false,
  path: `/space/memory/${name}.md`,
  body: `Text of ${name}.`,
  archived: false,
  ...o,
});

const calls: { tool: string; input: unknown }[] = [];

function page(
  opts: { live?: unknown[]; archived?: unknown[]; settings?: Record<string, boolean>; path?: string } = {},
) {
  calls.length = 0;
  const settings = { inject: true, pastJobSearch: true, curator: true, ...opts.settings };
  const live = opts.live ?? [entry("release-owner", { pinned: true }), entry("office-wifi")];
  const archived = opts.archived ?? [
    entry("old-vendor", { archived: true, path: "/space/memory/archive/old-vendor.md" }),
  ];
  const record = (tool: string) => (input: unknown) => {
    calls.push({ tool, input });
    return tool === "memory.restore"
      ? { memory: live[0] }
      : tool === "memory.settings.set"
        ? { ...settings, ...(input as object) }
        : { ok: true };
  };
  return renderPage(<MemoryPage />, {
    path: opts.path ?? "/",
    tools: {
      "memory.list": (input) => ({
        items: (input as { archived: boolean }).archived ? archived : live,
        archivedCount: archived.length,
        folder: "/space/memory",
      }),
      "memory.settings.get": () => settings,
      "memory.settings.set": record("memory.settings.set"),
      "memory.save": record("memory.save"),
      "memory.archive": record("memory.archive"),
      "memory.restore": record("memory.restore"),
      "memory.forget": record("memory.forget"),
    },
  });
}

describe("memory screen", () => {
  it("lists memories with their text, pin state and counts on the tabs", async () => {
    page();
    expect(await screen.findByText("About release-owner")).toBeInTheDocument();
    expect(screen.getByText("Text of release-owner.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unpin release-owner" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Pin office-wifi" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("tab", { name: /Memories/ })).toHaveTextContent("2");
    expect(screen.getByRole("tab", { name: /Archived/ })).toHaveTextContent("1");
  });

  it("pins a memory with one memory.save", async () => {
    page();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Pin office-wifi" }));
    await waitFor(() =>
      expect(calls).toContainEqual({ tool: "memory.save", input: { name: "office-wifi", pinned: true } }),
    );
  });

  it("searches fuzzily and marks what matched", async () => {
    page();
    const user = userEvent.setup();
    await screen.findByText("About release-owner");
    await user.type(screen.getByRole("searchbox", { name: "Search memory" }), "ofwf");
    await waitFor(() => expect(screen.queryByText("About release-owner")).toBeNull());
    const row = screen.getByText("Text of office-wifi.").closest("li") as HTMLElement;
    expect(row.querySelectorAll("mark").length).toBeGreaterThan(0);
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    await user.type(screen.getByRole("searchbox", { name: "Search memory" }), "zzzz");
    expect(await screen.findByText("Nothing in memory matches that.")).toBeInTheDocument();
  });

  it("edits only when saved", async () => {
    page();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit office-wifi" }));
    const form = screen.getByRole("form", { name: "Edit office-wifi" });
    expect(within(form).getByRole("button", { name: "Save" })).toBeDisabled();
    const text = within(form).getByLabelText(/^Memory text/);
    await user.clear(text);
    await user.type(text, "New text.");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        tool: "memory.save",
        input: { name: "office-wifi", description: "About office-wifi", kind: "project", body: "New text." },
      }),
    );
  });

  it("adds a memory, naming it from its description", async () => {
    page();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a memory" }));
    const form = screen.getByRole("form", { name: "New memory" });
    await user.type(within(form).getByLabelText(/^Memory text/), "Priya Shah signs off releases.");
    await user.type(within(form).getByLabelText(/^One-line description/), "Who signs off releases");
    expect(within(form).getByLabelText(/^Name/)).toHaveValue("who-signs-off-releases");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        tool: "memory.save",
        input: {
          name: "who-signs-off-releases",
          description: "Who signs off releases",
          kind: "reference",
          body: "Priya Shah signs off releases.",
        },
      }),
    );
  });

  it("archives, and deletes only after asking", async () => {
    page();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Archive office-wifi" }));
    await waitFor(() =>
      expect(calls).toContainEqual({ tool: "memory.archive", input: { name: "office-wifi" } }),
    );
    await user.click(screen.getByRole("button", { name: "Delete office-wifi" }));
    expect(calls.some((c) => c.tool === "memory.forget")).toBe(false);
    const ask = screen.getByRole("alertdialog", { name: "Delete office-wifi" });
    await user.click(within(ask).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        tool: "memory.forget",
        input: { name: "office-wifi", archived: false },
      }),
    );
  });

  it("restores and deletes from the archive tab", async () => {
    page({ path: "/?tab=archived" });
    const user = userEvent.setup();
    expect(await screen.findByText("About old-vendor")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Pin / })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Restore old-vendor" }));
    await waitFor(() =>
      expect(calls).toContainEqual({ tool: "memory.restore", input: { name: "old-vendor" } }),
    );
    await user.click(screen.getByRole("button", { name: "Delete old-vendor" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(calls).toContainEqual({ tool: "memory.forget", input: { name: "old-vendor", archived: true } }),
    );
  });

  it("changes the memory settings", async () => {
    page({ path: "/?tab=settings" });
    const user = userEvent.setup();
    const switchOf = async (name: string) =>
      (await screen.findAllByRole("switch", { name }))[0] as HTMLElement;
    expect(await switchOf("Search past jobs")).toBeChecked();
    await user.click(await switchOf("Search past jobs"));
    await waitFor(() =>
      expect(calls).toContainEqual({ tool: "memory.settings.set", input: { pastJobSearch: false } }),
    );
    await user.click(await switchOf("Save memories after a job"));
    await waitFor(() =>
      expect(calls).toContainEqual({ tool: "memory.settings.set", input: { curator: false } }),
    );
  });

  it("says memory is off and switches it from the header", async () => {
    page({ settings: { inject: false } });
    expect(await screen.findByText(/Memory is off/)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("switch", { name: "Give memory to jobs" })[0] as HTMLElement);
    await waitFor(() =>
      expect(calls).toContainEqual({ tool: "memory.settings.set", input: { inject: true } }),
    );
  });
});

describe("nameFrom", () => {
  it("makes a file name from words", () => {
    expect(nameFrom("Who signs off releases?")).toBe("who-signs-off-releases");
    expect(nameFrom("  ")).toBe("");
  });
});
