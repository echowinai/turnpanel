import { render, screen, within } from "@testing-library/react";
import { parseInlineTags } from "@turnpanel/ui-schema";
import { describe, expect, it, vi } from "vitest";
import { Prose, placeTags, tagRows } from "./prose";

const text = [
  "Here is the chart.",
  '<image path="/work/chart.png">Sales by month</image>',
  '<button path="/work/report.pdf">Open report.pdf</button>',
  '<button href="https://example.org/data">Source data</button>',
  "That's all.",
].join("\n");

const host = (more = {}) => ({ onOutcome: () => {}, fileUrl: (p: string) => `/f?path=${p}`, ...more });

describe("a reply with pictures and buttons", () => {
  it("keeps a picture apart from the buttons after it, and puts buttons in a run on one row", () => {
    const { tags } = placeTags(parseInlineTags(text));
    expect(tagRows(tags.map((tag) => ({ tag }))).map((row) => row.map((r) => r.tag.tag).join("+"))).toEqual([
      "image",
      "button+button",
    ]);
  });

  it("draws file and link buttons as compact chips, not full-width bars", () => {
    const openPath = vi.fn();
    render(<Prose text={text} host={host({ openPath })} />);
    const file = screen.getByRole("button", { name: "Open report.pdf" });
    expect(file.className).toContain("inline-flex");
    expect(file.className.split(" ")).not.toContain("w-full");
    expect(file.querySelector("svg")).not.toBeNull();
    file.click();
    expect(openPath).toHaveBeenCalledWith("/work/report.pdf");
    expect(screen.getByRole("button", { name: "Source data" }).parentElement?.parentElement).toBe(
      file.parentElement?.parentElement,
    );
    expect(screen.getByText("Here is the chart.")).toBeInTheDocument();
    expect(screen.getByText("That's all.")).toBeInTheDocument();
    // A link sends nothing, so no "Sending" line is held open under it.
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("gives a button that ends a sentence a row of its own, with the buttons on the lines after it", () => {
    render(
      <Prose
        text={[
          'Both are ready. <button path="/work/a.csv">a.csv</button>',
          '<button path="/work/b.csv">b.csv</button>',
        ].join("\n")}
        host={host()}
      />,
    );
    const a = screen.getByRole("button", { name: "a.csv" });
    expect(screen.getByText("Both are ready.").tagName).toBe("P");
    expect(screen.getByRole("button", { name: "b.csv" }).parentElement?.parentElement).toBe(
      a.parentElement?.parentElement,
    );
  });
});

describe("a button inside the text", () => {
  it("stays in its table cell, and the table stays one table", () => {
    const table = [
      "Profiles still there:",
      "",
      "| # | Email | Admin page | Note |",
      "|---|---|---|---|",
      '| 1 | ada@example.org | <button href="https://admin.example.org/u/101">101</button> | Team is empty |',
      '| 2 | lin@example.org | <button href="https://admin.example.org/u/202">202</button> (also 203) | CRM lead |',
    ].join("\n");
    render(<Prose text={table} host={host()} />);
    expect(screen.getAllByRole("table")).toHaveLength(1);
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(3);
    const cells = within(rows[2] as HTMLElement).getAllByRole("cell");
    expect(cells).toHaveLength(4);
    expect(within(cells[2] as HTMLElement).getByRole("button", { name: "202" })).toBeInTheDocument();
    expect(cells[2]).toHaveTextContent("(also 203)");
    expect(cells[3]).toHaveTextContent("CRM lead");
    expect(screen.queryByText(/\|/)).toBeNull();
  });

  it("stays in its list item and in the middle of a sentence", () => {
    render(
      <Prose
        text={[
          '- The summary: <button path="/work/summary.md">summary.md</button>',
          '- The data, <button path="/work/data.csv">data.csv</button>, as it came.',
        ].join("\n")}
        host={host()}
      />,
    );
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0] as HTMLElement).getByRole("button", { name: "summary.md" })).toBeInTheDocument();
    expect(items[1]).toHaveTextContent("The data, data.csv, as it came.");
  });

  it("leaves a link that isn't a tag as a link", () => {
    render(<Prose text="See [the notes](https://example.org/notes)." host={host()} />);
    expect(screen.getByRole("link", { name: "the notes" })).toHaveAttribute(
      "href",
      "https://example.org/notes",
    );
  });
});

describe("a button tag the agent wrote loosely", () => {
  it("is still a button: underscores, brackets and single quotes", () => {
    render(
      <Prose
        text={[
          '<button path="/work/user_export_v2.csv">Open user_export_v2.csv</button>',
          "<button href='https://example.org/a'>See [docs]</button>",
        ].join("\n")}
        host={host()}
      />,
    );
    expect(screen.getByRole("button", { name: "Open user_export_v2.csv" })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("button", { name: "See [docs]" })).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/<button/)).toBeNull();
  });

  it("is an inert button with the reason when its target can't be used, never the markup", async () => {
    render(
      <Prose
        text={[
          '<button href="http://localhost:3000/admin">Admin</button>',
          "<button>No target</button>",
        ].join("\n")}
        host={host()}
      />,
    );
    const admin = screen.getByRole("button", { name: "Admin" });
    expect(admin).toHaveAttribute("aria-disabled", "true");
    expect(admin.getAttribute("title")).toContain("https://");
    expect(screen.getByRole("button", { name: "No target" }).getAttribute("title")).toContain("href");
    expect(screen.queryByText(/<button/)).toBeNull();
  });
});

describe("a <br> the agent wrote", () => {
  it("is a line break, not the literal tag, in text and in a table cell", () => {
    const { container } = render(<Prose text={"One<br>two\n\n| a |\n| - |\n| x<br/>y |"} host={host()} />);
    expect(container.textContent).not.toContain("<br");
    expect(container.querySelectorAll("br")).toHaveLength(2);
  });

  it("leaves other HTML as text", () => {
    render(<Prose text="Use <kbd>Tab</kbd> here." host={host()} />);
    expect(screen.getByText(/<kbd>Tab<\/kbd>/)).toBeInTheDocument();
  });
});
