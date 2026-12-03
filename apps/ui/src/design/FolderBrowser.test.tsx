import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { HostFolderPicker } from "../settings/HostFolderPicker";
import { renderPage } from "../testing/harness";
import { pathSegments } from "./FolderBrowser";

const roots = [
  { label: "Home", path: "/Users/sam" },
  { label: "Volumes", path: "/Volumes" },
];
const listing = (path: string, names: string[], shareable = true) => ({
  path,
  parent: path === "/" ? null : path.replace(/\/[^/]+$/, "") || "/",
  shareable,
  roots,
  entries: names.map((name) => ({ name, path: `${path === "/" ? "" : path}/${name}`, shareable: true })),
  truncated: false,
});

describe("the host folder browser", () => {
  const tools = {
    "host.folders.list": (input: unknown) => {
      const { path } = input as { path?: string };
      if (!path || path === "/Users/sam") return listing("/Users/sam", ["Projects", "Music"], false);
      if (path === "/Users/sam/Projects") return listing(path, ["site"]);
      if (path === "/Users/sam/Projects/site") return listing(path, []);
      return listing(path, []);
    },
  };

  it("starts at home, opens folders by double click, and returns the path of the folder it is showing", async () => {
    const chosen: string[] = [];
    const { callTool } = renderPage(
      <HostFolderPicker open onOpenChange={() => {}} onChoose={(p) => chosen.push(p)} />,
      { tools },
    );
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog");
    await user.dblClick(await within(dialog).findByRole("option", { name: "Projects" }));
    await user.dblClick(await within(dialog).findByRole("option", { name: "site" }));
    expect(await within(dialog).findByText("No subfolders here.")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith("host.folders.list", {
      path: "/Users/sam/Projects/site",
      showHidden: false,
    });
    await user.click(within(dialog).getByRole("button", { name: "Choose this folder" }));
    expect(chosen).toEqual(["/Users/sam/Projects/site"]);
  });

  it("selects on a single click, opens on a double click or Enter, and chooses what is selected", async () => {
    const chosen: string[] = [];
    renderPage(<HostFolderPicker open onOpenChange={() => {}} onChoose={(p) => chosen.push(p)} />, { tools });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog");
    const projects = await within(dialog).findByRole("option", { name: "Projects" });
    // Home itself can't be shared, so nothing can be chosen until a folder is selected.
    expect(within(dialog).getByRole("button", { name: "Choose this folder" })).toBeDisabled();
    await user.click(projects);
    expect(projects).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByRole("option", { name: "Music" })).toHaveAttribute("aria-selected", "false");
    // A single click did not open it.
    expect(within(dialog).queryByRole("option", { name: "site" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Choose this folder" }));
    expect(chosen).toEqual(["/Users/sam/Projects"]);
    // The arrow keys move the selection and Enter opens.
    within(dialog).getByRole("listbox", { name: "Folders" }).focus();
    await user.keyboard("{ArrowLeft}{Enter}");
    expect(await within(dialog).findByText("No subfolders here.")).toBeInTheDocument();
    expect(within(dialog).getByText("/Users/sam/Music", { selector: "p" })).toBeInTheDocument();
  });

  it("goes up, back and forward, jumps by breadcrumb and quick place, and won't choose a folder that can't be shared", async () => {
    renderPage(<HostFolderPicker open onOpenChange={() => {}} onChoose={() => {}} />, { tools });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("option", { name: "Projects" });
    expect(within(dialog).getByRole("button", { name: "Choose this folder" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Back" })).toBeDisabled();
    await user.dblClick(within(dialog).getByRole("option", { name: "Projects" }));
    await within(dialog).findByRole("option", { name: "site" });
    await user.click(within(dialog).getByRole("button", { name: "Up" }));
    expect(await within(dialog).findByRole("option", { name: "Music" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    expect(await within(dialog).findByRole("option", { name: "site" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Forward" }));
    expect(await within(dialog).findByRole("option", { name: "Music" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Volumes" }));
    expect(await within(dialog).findByText("/Volumes", { selector: "p" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Choose this folder" })).toBeEnabled();
  });

  it("types a path, and keeps the current folder when the path fails", async () => {
    renderPage(<HostFolderPicker open onOpenChange={() => {}} onChoose={() => {}} />, {
      tools: {
        "host.folders.list": (input: unknown) => {
          const { path } = input as { path?: string };
          return path === "/nowhere"
            ? new Error("/nowhere does not exist.")
            : tools["host.folders.list"](input);
        },
      },
    });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("option", { name: "Projects" });
    await user.click(within(dialog).getByRole("button", { name: "Type a path" }));
    const field = within(dialog).getByRole("textbox", { name: "Folder path" });
    await user.clear(field);
    await user.type(field, "/nowhere{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("does not exist");
    expect(within(dialog).getByRole("option", { name: "Projects" })).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, "/Users/sam/Projects{Enter}");
    expect(await within(dialog).findByRole("option", { name: "site" })).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).queryByRole("textbox", { name: "Folder path" })).toBeNull());
    // Escape closes the field and keeps the dialog.
    await user.click(within(dialog).getByRole("button", { name: "Type a path" }));
    await user.keyboard("{Escape}");
    expect(within(dialog).queryByRole("textbox", { name: "Folder path" })).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("switches between grid and list and remembers the choice", async () => {
    window.localStorage.removeItem("turnpanel.fileBrowser.view.folder-picker");
    renderPage(<HostFolderPicker open onOpenChange={() => {}} onChoose={() => {}} />, { tools });
    const user = userEvent.setup();
    let dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("option", { name: "Projects" });
    expect(within(dialog).getByRole("button", { name: "Grid view" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(dialog).getByRole("button", { name: "List view" }));
    expect(within(dialog).getByRole("button", { name: "List view" })).toHaveAttribute("aria-pressed", "true");
    cleanup();
    renderPage(<HostFolderPicker open onOpenChange={() => {}} onChoose={() => {}} />, { tools });
    dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("option", { name: "Projects" });
    expect(within(dialog).getByRole("button", { name: "List view" })).toHaveAttribute("aria-pressed", "true");
    // The list has sortable columns.
    expect(within(dialog).getByRole("button", { name: "Name" })).toBeInTheDocument();
  });

  it("shows the server's refusal in words", async () => {
    renderPage(<HostFolderPicker open onOpenChange={() => {}} onChoose={() => {}} />, {
      tools: { "host.folders.list": () => new Error("/etc can't be shared: it is a system folder.") },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("system folder");
  });

  it("splits POSIX and Windows paths into crumbs", () => {
    expect(pathSegments("/a/b").map((c) => c.path)).toEqual(["/", "/a", "/a/b"]);
    expect(pathSegments("C:\\Users\\sam").map((c) => c.path)).toEqual([
      "C:\\",
      "C:\\Users",
      "C:\\Users\\sam",
    ]);
    expect(pathSegments("/mnt/docs/a", "/mnt/docs").map((c) => c.path)).toEqual(["/mnt/docs", "/mnt/docs/a"]);
  });
});
