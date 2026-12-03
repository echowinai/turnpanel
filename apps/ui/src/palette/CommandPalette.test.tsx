import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CommandPalette } from "./CommandPalette";
import { filterItems, type PaletteItem } from "./filter";

const items: PaletteItem[] = [
  { id: "p-people", group: "Pages", label: "People", hint: "Organization", to: "/workspace/people" },
  {
    id: "j-1",
    group: "Jobs",
    label: "Draft the launch post",
    hint: "Marketing",
    to: "/spaces/spc_marketing/jobs",
  },
  { id: "s-m", group: "Spaces", label: "Marketing", to: "/spaces/spc_marketing/jobs", shortcut: "Ctrl 1" },
  { id: "s-f", group: "Spaces", label: "Field notes", to: "/spaces/spc_fieldnotes/jobs", shortcut: "Ctrl 2" },
];

describe("filterItems", () => {
  it("lists recent jobs first, then spaces and actions, when nothing is typed", () => {
    expect(filterItems(items, "").map((i) => i.id)).toEqual(["j-1", "s-m", "s-f", "p-people"]);
  });

  it("matches every typed word, in any case", () => {
    expect(filterItems(items, "FIELD no").map((i) => i.id)).toEqual(["s-f"]);
  });

  it("matches the hint too, so a space's name finds its jobs", () => {
    expect(filterItems(items, "marketing").map((i) => i.id)).toEqual(["s-m", "j-1"]);
  });

  it("returns nothing when no item matches", () => {
    expect(filterItems(items, "zzz")).toEqual([]);
  });
});

describe("fuzzy search", () => {
  it("matches letters in order and ranks a word start first", () => {
    const list: PaletteItem[] = [
      { id: "a", group: "Jobs", label: "Gallery workspace yield" },
      { id: "b", group: "Jobs", label: "Gateway" },
    ];
    expect(filterItems(list, "gwy").map((i) => i.id)).toEqual(["b", "a"]);
  });

  it("cuts long groups short until something is typed, newest first", () => {
    const jobs: PaletteItem[] = Array.from({ length: 9 }, (_, i) => ({
      id: `j${i}`,
      group: "Jobs" as const,
      label: `Job ${i}`,
    }));
    expect(filterItems(jobs, "").map((i) => i.id)).toEqual(["j0", "j1", "j2", "j3", "j4"]);
    expect(filterItems(jobs, "job")).toHaveLength(9);
  });

  it("keeps server hits only once something is typed", () => {
    const list: PaletteItem[] = [{ id: "h", group: "Jobs", label: "Budget", always: true }];
    expect(filterItems(list, "")).toEqual([]);
    expect(filterItems(list, "zz").map((i) => i.id)).toEqual(["h"]);
  });
});

describe("CommandPalette rows", () => {
  it("marks the matched letters, and shows a message snippet and a job's state", async () => {
    const list: PaletteItem[] = [
      {
        id: "h",
        group: "Jobs",
        label: "Launch plan",
        hint: "Marketing",
        snippet: "the budget is due Friday",
        status: { look: "attention", label: "Needs you" },
        always: true,
      },
    ];
    render(<CommandPalette open onOpenChange={() => {}} items={list} onSelect={() => {}} />);
    await userEvent.type(screen.getByRole("combobox"), "lau");
    expect(screen.getByText("Lau", { selector: "mark" })).toBeInTheDocument();
    expect(screen.getByText("the budget is due Friday")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Needs you");
  });
});

describe("CommandPalette", () => {
  function setup() {
    const onSelect = vi.fn();
    render(<CommandPalette open onOpenChange={() => {}} items={items} mode="go" onSelect={onSelect} />);
    return onSelect;
  }

  it("filters as you type and says when nothing matches", async () => {
    setup();
    const box = screen.getByRole("combobox", { name: /Go to/i });
    expect(screen.getAllByRole("option")).toHaveLength(4);
    await userEvent.type(box, "field");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Field notesCtrl 2"]);
    await userEvent.clear(box);
    await userEvent.type(box, "nothing like this");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText(/Nothing matches/)).toBeInTheDocument();
  });

  it("opens the highlighted item with Enter, and moves with the arrow keys", async () => {
    const onSelect = vi.fn();
    render(<CommandPalette open onOpenChange={() => {}} items={items} mode="go" onSelect={onSelect} />);
    await userEvent.type(screen.getByRole("combobox"), "{Enter}");
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: "j-1" }));
    await userEvent.type(screen.getByRole("combobox"), "{ArrowDown}{Enter}");
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: "s-m" }));
  });

  it("opens a result when it is clicked", async () => {
    const onSelect = setup();
    await userEvent.click(screen.getByRole("option", { name: /People/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "p-people" }));
  });
});

it("keeps the keyboard selection on the same item when background results arrive", async () => {
  const onSelect = vi.fn();
  const props = { open: true, onOpenChange: () => {}, onSelect };
  const { rerender } = render(<CommandPalette {...props} items={items} />);
  const input = screen.getByRole("combobox");
  await userEvent.type(input, "{ArrowDown}");
  rerender(
    <CommandPalette {...props} items={[{ id: "new", group: "Jobs", label: "Plan the launch" }, ...items]} />,
  );
  await userEvent.type(input, "{Enter}");
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "s-m" }));
});
