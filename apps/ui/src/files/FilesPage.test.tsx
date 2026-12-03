import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { superSpace } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { crumbs, FilesPage } from "./FilesPage";
import { csvPreview } from "./TextPreview";

vi.mock("./CodeEditor", () => ({
  default: ({
    path,
    value,
    onChange,
    onSave,
  }: {
    path: string;
    value: string;
    onChange: (value: string) => void;
    onSave: () => void;
  }) => (
    <textarea
      aria-label={`Edit ${path.split("/").pop()}`}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "s") onSave();
      }}
    />
  ),
}));

const entry = (name: string, kind: "file" | "dir") => ({
  name,
  path: `/work/${name}`,
  kind,
  size: kind === "file" ? 1480 : 0,
  modifiedAt: new Date(Date.now() - 3600_000).toISOString(),
});

const resolveFile = (input: unknown) => ({ kind: "file", path: (input as { path: string }).path });

const drop = (target: Element, files: File[]) =>
  fireEvent.drop(target, { dataTransfer: { files, types: ["Files"] } });

describe("FilesPage", () => {
  beforeEach(() => {
    window.localStorage.removeItem("turnpanel.fileBrowser.view.files");
  });

  it("on a phone, keeps the path to one row and shows each file's size under its name", async () => {
    vi.stubGlobal(
      "matchMedia",
      (query: string) =>
        ({
          matches: query.includes("max-width"),
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    try {
      renderPage(<FilesPage />, {
        tools: {
          "files.list": () => ({ path: "/work", entries: [entry("notes", "dir"), entry("plan.md", "file")] }),
        },
      });
      expect(await screen.findByText("plan.md")).toBeInTheDocument();
      expect(screen.getByText(/1\.4\d? KB ·/)).toBeInTheDocument();
      // Typing a path is one tap away instead of always taking a row.
      expect(screen.queryByRole("textbox", { name: "File path" })).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Type a path" }));
      expect(screen.getByRole("textbox", { name: "File path" })).toHaveValue("/work");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists a folder with its row actions", async () => {
    const { callTool } = renderPage(<FilesPage />, {
      tools: {
        "files.list": (input) =>
          (input as { path: string }).path === "/mnt"
            ? new ApiError("not_found", "No shares.")
            : { path: "/work", entries: [entry("notes", "dir"), entry("plan.md", "file")] },
        "files.write": () => ({ path: "/work/plan.md", size: 0 }),
      },
    });
    expect(await screen.findByText("plan.md")).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Path" })).toHaveTextContent("/work");
    expect(screen.queryByRole("radio", { name: "Work" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Actions for plan.md" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      { path: "/work/plan.md", delete: true },
      expect.anything(),
    );
  });

  it("says plainly that the space is stopped, with the one action", async () => {
    renderPage(<FilesPage />, {
      tools: {
        "files.list": () =>
          new ApiError("space_offline", "/work lives in the space's VM and it isn't running."),
      },
    });
    expect(await screen.findByText(/Files live in the space's VM, which is stopped/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Start a job" })).toBeInTheDocument();
    expect(screen.queryByText(/Upload here/)).not.toBeInTheDocument();
  });

  it("plays a video and shows a picture from the file's own address, and downloads any file from it", async () => {
    const list = {
      "files.resolve": resolveFile,
      "files.list": (input: unknown) =>
        (input as { path: string }).path === "/mnt"
          ? new ApiError("not_found", "No shares.")
          : { path: "/work", entries: [entry("demo clip.mp4", "file"), entry("chart.png", "file")] },
    };
    renderPage(<FilesPage />, {
      path: "/?path=/work&open=/work/demo%20clip.mp4",
      tools: list,
    });
    const player = await screen.findByLabelText("File preview").then((s) => s.querySelector("video"));
    expect(player?.getAttribute("src")).toBe(
      "/api/v1/spaces/spc_marketing/files/raw?path=%2Fwork%2Fdemo+clip.mp4",
    );
    expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      "/api/v1/spaces/spc_marketing/files/raw?path=%2Fwork%2Fdemo+clip.mp4&download=1",
    );
    cleanup();
    renderPage(<FilesPage />, {
      path: "/?path=/work&open=/work/chart.png",
      tools: list,
    });
    expect(await screen.findByRole("img", { name: "chart.png" })).toHaveAttribute(
      "src",
      "/api/v1/spaces/spc_marketing/files/raw?path=%2Fwork%2Fchart.png",
    );
    await userEvent.click(screen.getByRole("button", { name: "Open full-size preview of chart.png" }));
    expect(await screen.findByRole("dialog", { name: "Preview chart.png" })).toBeInTheDocument();
  });

  it.each(["path", "open"])("lists a folder opened from a %s deep link", async (parameter) => {
    const folder = "/work/outputs/review.pdf";
    const { callTool } = renderPage(<FilesPage />, {
      path: `/?${parameter}=${encodeURIComponent(folder)}`,
      tools: {
        "files.resolve": () => ({ kind: "folder", path: folder }),
        "files.list": () => ({
          path: folder,
          entries: [{ ...entry("index.html", "file"), path: `${folder}/index.html` }],
        }),
      },
    });
    expect(await screen.findByText("index.html")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "review.pdf" })).toHaveAttribute("aria-current", "location");
    expect(screen.queryByLabelText("File preview")).toBeNull();
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    expect(callTool).toHaveBeenCalledWith("files.list", { path: folder }, expect.anything());
  });

  it("offers a working link to the closest existing parent of a deleted folder", async () => {
    const folder = "/work/outputs/deleted";
    renderPage(<FilesPage />, {
      path: `/?open=${folder}`,
      tools: {
        "files.resolve": (input) =>
          (input as { path: string }).path === folder
            ? { kind: "missing", path: folder, parent: "/work" }
            : { kind: "folder", path: "/work" },
        "files.list": () => ({ path: "/work", entries: [entry("plan.md", "file")] }),
      },
    });
    expect(await screen.findByText("This folder no longer exists")).toBeInTheDocument();
    expect(screen.queryByText(/Use files\.list/)).toBeNull();
    await userEvent.click(screen.getByRole("link", { name: "Open /work" }));
    expect(await screen.findByText("plan.md")).toBeInTheDocument();
  });

  it("builds the path trail", () => {
    expect(crumbs("/work/a/b").map((c) => c.path)).toEqual(["/work", "/work/a", "/work/a/b"]);
    expect(csvPreview('name,detail\n"A, B","two\nlines"\n')).toEqual([
      ["name", "detail"],
      ["A, B", "two\nlines"],
    ]);
  });

  it("starts Computer at the host user home with no Work or Space tabs", async () => {
    const { callTool } = renderPage(<FilesPage />, {
      space: superSpace,
      tools: { "files.list": () => ({ path: "/Users/sam", entries: [] }) },
    });
    await screen.findByText("This folder is empty");
    expect(callTool).toHaveBeenCalledWith("files.list", { path: "~" }, expect.anything());
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Path" })).toHaveTextContent("sam"));
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByText("Upload here")).not.toBeInTheDocument();
  });

  it("creates a folder and uploads without replacing an existing file", async () => {
    const { callTool } = renderPage(<FilesPage />, {
      tools: {
        "files.list": () => ({ path: "/work", entries: [] }),
        "files.mkdir": () => ({ path: "/work/drafts" }),
        "files.write": () => ({ path: "/work/note.txt", size: 4 }),
      },
    });
    await screen.findByText("This folder is empty");
    await userEvent.click(screen.getByRole("button", { name: "New folder" }));
    await userEvent.type(screen.getByRole("textbox", { name: "New name" }), "drafts");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("files.mkdir", { path: "/work/drafts" }, expect.anything()),
    );
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    await userEvent.upload(
      fileInput as HTMLInputElement,
      new File(["note"], "note.txt", { type: "text/plain" }),
    );
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "files.write",
        {
          path: "/work/note.txt",
          content: "bm90ZQ==",
          encoding: "base64",
          makeDirs: true,
          ifAbsent: true,
        },
        expect.anything(),
      ),
    );
  });

  it("edits text with a version check and saves the new contents", async () => {
    let content = "First note";
    const { callTool } = renderPage(<FilesPage />, {
      path: "/?path=/work&open=/work/notes.txt",
      tools: {
        "files.resolve": resolveFile,
        "files.list": () => ({ path: "/work", entries: [entry("notes.txt", "file")] }),
        "files.read": () => ({
          path: "/work/notes.txt",
          encoding: "utf8",
          content,
          size: content.length,
          more: false,
          etag: content === "First note" ? "first" : "second",
        }),
        "files.write": (input) => {
          content = (input as { content: string }).content;
          return { path: "/work/notes.txt", size: content.length };
        },
      },
    });
    await screen.findByText("First note");
    await userEvent.click(screen.getByRole("button", { name: "Edit text" }));
    const editor = await screen.findByRole("textbox", { name: "Edit notes.txt" });
    await userEvent.clear(editor);
    await userEvent.type(editor, "Revised note");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "files.write",
        { path: "/work/notes.txt", content: "Revised note", ifMatch: "first" },
        expect.anything(),
      ),
    );
    expect(await screen.findByDisplayValue("Revised note")).toBeInTheDocument();
  });

  it("moves a file to a path without replacing it", async () => {
    const { callTool } = renderPage(<FilesPage />, {
      tools: {
        "files.resolve": resolveFile,
        "files.list": () => ({ path: "/work", entries: [entry("notes.txt", "file")] }),
        "files.transfer": (input) => ({ ...(input as object), size: 10 }),
      },
    });
    await screen.findByText("notes.txt");
    await userEvent.click(screen.getByRole("button", { name: "Actions for notes.txt" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Move to…" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Destination path" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Destination path" }), "/work/renamed.txt");
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "files.transfer",
        { from: "/work/notes.txt", to: "/work/renamed.txt", operation: "move" },
        expect.anything(),
      ),
    );
  });

  it("asks before leaving an edited file with unsaved changes", async () => {
    renderPage(<FilesPage />, {
      path: "/?path=/work&open=/work/notes.txt",
      tools: {
        "files.resolve": resolveFile,
        "files.list": () => ({ path: "/work", entries: [entry("notes.txt", "file")] }),
        "files.read": () => ({
          path: "/work/notes.txt",
          encoding: "utf8",
          content: "Original",
          size: 8,
          more: false,
          etag: "first",
        }),
      },
    });
    await screen.findByText("Original");
    await userEvent.click(screen.getByRole("button", { name: "Edit text" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "Edit notes.txt" }), " changed");
    await userEvent.click(screen.getByRole("button", { name: "Up" }));
    expect(await screen.findByRole("dialog", { name: "Discard unsaved changes?" })).toBeInTheDocument();
  });

  describe("the browser", () => {
    const tree = (input: unknown) => {
      const { path } = input as { path: string };
      if (path === "/nowhere") return new ApiError("not_found", "/nowhere does not exist.");
      if (path === "/work/notes")
        return { path, entries: [{ ...entry("a.txt", "file"), path: "/work/notes/a.txt" }] };
      return {
        path: "/work",
        entries: [entry("notes", "dir"), entry("plan.md", "file"), entry("chart.png", "file")],
      };
    };

    const resolveFolder = (input: unknown) => ({ kind: "folder", path: (input as { path: string }).path });

    it("shows a grid by default, switches to a list with sortable columns, and remembers the choice", async () => {
      renderPage(<FilesPage />, { tools: { "files.list": tree, "files.resolve": resolveFolder } });
      const listbox = await screen.findByRole("listbox", { name: "Files" });
      expect(screen.getByRole("button", { name: "Grid view" })).toHaveAttribute("aria-pressed", "true");
      expect(
        within(listbox)
          .getAllByRole("option")
          .map((o) => o.getAttribute("aria-label")),
      ).toEqual(["notes", "chart.png", "plan.md"]);
      expect(screen.queryByRole("button", { name: "Size" })).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "List view" }));
      expect(screen.getByRole("button", { name: "Size" })).toBeInTheDocument();
      // Sorting by name again flips it, with the folder still first.
      await userEvent.click(screen.getByRole("button", { name: "Name" }));
      expect(
        within(screen.getByRole("listbox", { name: "Files" }))
          .getAllByRole("option")
          .map((o) => o.getAttribute("aria-label")),
      ).toEqual(["notes", "plan.md", "chart.png"]);
      expect(window.localStorage.getItem("turnpanel.fileBrowser.view.files")).toBe("list");
      cleanup();
      renderPage(<FilesPage />, { tools: { "files.list": tree, "files.resolve": resolveFolder } });
      await screen.findByRole("listbox", { name: "Files" });
      expect(screen.getByRole("button", { name: "List view" })).toHaveAttribute("aria-pressed", "true");
    });

    it("shows a thumbnail for a small picture from its own address", async () => {
      renderPage(<FilesPage />, {
        tools: {
          "files.list": () => ({
            path: "/work",
            entries: [
              { ...entry("chart.png", "file"), size: 40_000 },
              { ...entry("huge.png", "file"), size: 9_000_000 },
            ],
          }),
        },
      });
      const small = await screen.findByRole("option", { name: "chart.png" });
      expect(small.querySelector("img")?.getAttribute("src")).toBe(
        "/api/v1/spaces/spc_marketing/files/raw?path=%2Fwork%2Fchart.png",
      );
      expect(screen.getByRole("option", { name: "huge.png" }).querySelector("img")).toBeNull();
    });

    it("selects on a single click and opens on a double click or Enter", async () => {
      renderPage(<FilesPage />, {
        tools: { "files.list": tree, "files.resolve": resolveFolder, "files.read": () => new Error("later") },
      });
      const folder = await screen.findByRole("option", { name: "notes" });
      await userEvent.click(folder);
      expect(folder).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("navigation", { name: "Path" })).not.toHaveTextContent("notes");
      await userEvent.dblClick(folder);
      expect(await screen.findByRole("option", { name: "a.txt" })).toBeInTheDocument();
      expect(screen.getByRole("navigation", { name: "Path" })).toHaveTextContent("notes");
      // Back, then the keyboard: the arrows select, Enter opens, Backspace goes up.
      await userEvent.click(screen.getByRole("button", { name: "Up" }));
      await screen.findByRole("option", { name: "plan.md" });
      screen.getByRole("listbox", { name: "Files" }).focus();
      await userEvent.keyboard("{ArrowRight}{ArrowRight}");
      expect(screen.getByRole("option", { name: "chart.png" })).toHaveAttribute("aria-selected", "true");
      await userEvent.keyboard("{Home}{Enter}");
      expect(await screen.findByRole("option", { name: "a.txt" })).toBeInTheDocument();
      screen.getByRole("listbox", { name: "Files" }).focus();
      await userEvent.keyboard("{Backspace}");
      expect(await screen.findByRole("option", { name: "plan.md" })).toBeInTheDocument();
    });

    it("goes Up, Back and Forward through the folders visited", async () => {
      renderPage(<FilesPage />, {
        path: "/?path=/work/notes",
        tools: { "files.list": tree, "files.resolve": resolveFolder },
      });
      await screen.findByRole("option", { name: "a.txt" });
      expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: "Up" }));
      await screen.findByRole("option", { name: "plan.md" });
      await userEvent.click(screen.getByRole("button", { name: "Back" }));
      expect(await screen.findByRole("option", { name: "a.txt" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Forward" })).toBeEnabled();
      await userEvent.click(screen.getByRole("button", { name: "Forward" }));
      expect(await screen.findByRole("option", { name: "plan.md" })).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });

    it("types a path with Enter, and a path that fails keeps the listing and says why", async () => {
      renderPage(<FilesPage />, { tools: { "files.list": tree, "files.resolve": resolveFolder } });
      await screen.findByRole("option", { name: "plan.md" });
      await userEvent.click(screen.getByRole("button", { name: "Type a path" }));
      const field = screen.getByRole("textbox", { name: "File path" });
      expect(field).toHaveValue("/work");
      await userEvent.clear(field);
      await userEvent.type(field, "/nowhere{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent("/nowhere does not exist.");
      expect(screen.getByRole("option", { name: "plan.md" })).toBeInTheDocument();
      await userEvent.clear(field);
      await userEvent.type(field, "/work/notes{Enter}");
      expect(await screen.findByRole("option", { name: "a.txt" })).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "File path" })).toBeNull());
      // Ctrl+L types again and Escape cancels.
      screen.getByRole("listbox", { name: "Files" }).focus();
      await userEvent.keyboard("{Control>}l{/Control}");
      expect(screen.getByRole("textbox", { name: "File path" })).toHaveValue("/work/notes");
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("textbox", { name: "File path" })).toBeNull();
    });

    it("narrows the folder by name", async () => {
      renderPage(<FilesPage />, { tools: { "files.list": tree, "files.resolve": resolveFolder } });
      await screen.findByRole("option", { name: "plan.md" });
      await userEvent.type(screen.getByRole("searchbox", { name: "Filter this folder" }), "pla");
      expect(screen.getByRole("option", { name: "plan.md" })).toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "notes" })).toBeNull();
    });

    it("offers the actions on a right-click", async () => {
      renderPage(<FilesPage />, { tools: { "files.list": tree, "files.resolve": resolveFolder } });
      fireEvent.contextMenu(await screen.findByRole("option", { name: "plan.md" }));
      const menu = await screen.findByRole("menu");
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((i) => i.textContent),
      ).toEqual(["Open", "Download", "Rename", "Move to…", "Copy to…", "Copy path", "Delete"]);
      expect(screen.getByRole("option", { name: "plan.md" })).toHaveAttribute("aria-selected", "true");
    });

    it("uploads dropped files into the folder under them, or into this folder from the empty area", async () => {
      const { callTool } = renderPage(<FilesPage />, {
        tools: { "files.list": tree, "files.write": () => ({ path: "/work/x", size: 4 }) },
      });
      const folder = await screen.findByRole("option", { name: "notes" });
      const note = new File(["note"], "note.txt", { type: "text/plain" });
      fireEvent.dragOver(folder, { dataTransfer: { types: ["Files"] } });
      expect(await screen.findByRole("status", { name: "" })).toHaveTextContent(
        "Drop to upload to /work/notes",
      );
      drop(folder, [note]);
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "files.write",
          {
            path: "/work/notes/note.txt",
            content: "bm90ZQ==",
            encoding: "base64",
            makeDirs: true,
            ifAbsent: true,
          },
          expect.anything(),
        ),
      );
      expect(await screen.findByText("1 file added")).toBeInTheDocument();
      drop(screen.getByRole("region", { name: "Folder" }), [new File(["x"], "top.txt")]);
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "files.write",
          expect.objectContaining({ path: "/work/top.txt" }),
          expect.anything(),
        ),
      );
    });

    it("says in words why a dropped file is refused, and still adds the others", async () => {
      const { callTool } = renderPage(<FilesPage />, {
        tools: {
          "files.list": tree,
          "files.write": (input) =>
            (input as { path: string }).path.endsWith("taken.txt")
              ? new ApiError("conflict", "/work/taken.txt already exists.")
              : { path: "/work/ok.txt", size: 2 },
        },
      });
      await screen.findByRole("option", { name: "plan.md" });
      const big = new File(["x"], "big.bin");
      Object.defineProperty(big, "size", { value: 1.1 * 1024 ** 3 });
      drop(screen.getByRole("region", { name: "Folder" }), [
        big,
        new File(["a"], "taken.txt"),
        new File(["ok"], "ok.txt"),
      ]);
      expect(await screen.findByText(/Files can be up to 1 GB/)).toBeInTheDocument();
      expect(
        await screen.findByText(/A file named taken\.txt is already in \/work\. Nothing was replaced\./),
      ).toBeInTheDocument();
      expect(await screen.findByText("2 of 3 could not be added")).toBeInTheDocument();
      expect(callTool).toHaveBeenCalledWith(
        "files.write",
        expect.objectContaining({ path: "/work/ok.txt" }),
        expect.anything(),
      );
      expect(callTool).not.toHaveBeenCalledWith(
        "files.write",
        expect.objectContaining({ path: "/work/big.bin" }),
        expect.anything(),
      );
    });
  });
});
