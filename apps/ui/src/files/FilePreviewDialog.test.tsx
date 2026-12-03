import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { JobEvent } from "@turnpanel/api";
import { Outlet } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobPage } from "../jobs/JobPage";
import { SentAttachments } from "../jobs/SentAttachments";
import { makeJob, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { FilePreviewDialog } from "./FilePreviewDialog";
import { FilesPage } from "./FilesPage";
import { previewableKind, TEXT_PREVIEW_BYTES } from "./raw";

/** Records the links the page clicks to download, without the browser leaving the page. */
function watchDownloads() {
  const links: { href: string; download: string }[] = [];
  const spy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    links.push({ href: this.getAttribute("href") ?? "", download: this.download });
  });
  return { links, restore: () => spy.mockRestore() };
}

const read = (content: string, o: { size?: number; more?: boolean } = {}) => ({
  path: "/work/x",
  encoding: "utf8" as const,
  content,
  size: o.size ?? content.length,
  more: o.more ?? false,
});

afterEach(() => vi.restoreAllMocks());

describe("which files preview before they download", () => {
  it("previews pictures, media, PDFs, text and code, and leaves the rest to download", () => {
    expect(previewableKind("/work/chart.png")).toBe("image");
    expect(previewableKind("/work/logo.svg")).toBe("image");
    expect(previewableKind("/work/clip.webm")).toBe("video");
    expect(previewableKind("/work/voice.mp3")).toBe("audio");
    expect(previewableKind("/work/report.pdf")).toBe("pdf");
    for (const name of [
      "notes.txt",
      "plan.md",
      "data.json",
      "rows.csv",
      "page.html",
      "app.tsx",
      "run.py",
      "README",
    ])
      expect(previewableKind(`/work/${name}`)).toBe("text");
    for (const name of ["archive.zip", "setup.exe", "sheet.xlsx", "disk.img"])
      expect(previewableKind(`/work/${name}`)).toBeNull();
  });
});

describe("the file preview", () => {
  it("shows a text file, downloads it from the preview, and closes on Escape", async () => {
    const downloads = watchDownloads();
    const onClose = vi.fn();
    const { callTool } = renderPage(
      <FilePreviewDialog spaceId={marketing.id} path="/work/notes.txt" onClose={onClose} />,
      {
        tools: {
          "files.read": () => read("Buy seedlings on Friday."),
          "search.history.record": () => ({}),
        },
      },
    );
    expect(await screen.findByText("Buy seedlings on Friday.")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "files.read",
      { path: "/work/notes.txt", length: TEXT_PREVIEW_BYTES },
      expect.anything(),
    );
    expect(callTool).toHaveBeenCalledWith(
      "search.history.record",
      { items: [{ type: "file", id: "/work/notes.txt", spaceId: marketing.id }] },
      expect.anything(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(downloads.links).toEqual([
      {
        href: `/api/v1/spaces/${marketing.id}/files/raw?path=%2Fwork%2Fnotes.txt&download=1`,
        download: "notes.txt",
      },
    ]);
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
    downloads.restore();
  });

  it("reads only the start of a huge text file and says it is truncated", async () => {
    renderPage(<FilePreviewDialog spaceId={marketing.id} path="/work/server.log" onClose={() => {}} />, {
      tools: { "files.read": () => read("first line\n", { size: 900_000_000, more: true }) },
    });
    expect(await screen.findByText(/^Truncated: showing the first 262 KB of 900 MB/)).toBeInTheDocument();
    expect(screen.getByText("first line")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download" })).toBeInTheDocument();
  });

  it("shows HTML as its source and SVG as a picture, so nothing in a file runs", async () => {
    const html = '<script>window.ran = true</script><h1 onclick="x()">Hello</h1>';
    renderPage(<FilePreviewDialog spaceId={marketing.id} path="/work/page.html" onClose={() => {}} />, {
      tools: { "files.read": () => read(html) },
    });
    expect(await screen.findByText(html)).toBeInTheDocument();
    expect(document.querySelector("script, iframe, h1")).toBeNull();
    cleanup();

    renderPage(<FilePreviewDialog spaceId={marketing.id} path="/work/logo.svg" onClose={() => {}} />);
    const img = screen.getByRole("img", { name: "logo.svg" });
    expect(img.tagName).toBe("IMG");
    expect(img).toHaveAttribute("src", `/api/v1/spaces/${marketing.id}/files/raw?path=%2Fwork%2Flogo.svg`);
    expect(document.querySelector("object, embed, iframe")).toBeNull();
  });

  it("says a file that turns out to be binary can only be downloaded", async () => {
    renderPage(<FilePreviewDialog spaceId={marketing.id} path="/work/odd.txt" onClose={() => {}} />, {
      tools: { "files.read": () => ({ ...read("AAEC"), encoding: "base64", size: 3 }) },
    });
    expect(await screen.findByText(/A binary file of 3 B/)).toBeInTheDocument();
  });
});

describe("chat attachments", () => {
  const attachment = (name: string, mime: string) => ({
    name,
    mime,
    bytes: 120,
    path: `/space/.jobs/uploads/b1/${name}`,
  });

  it("opens a text attachment in the preview and downloads one it can't show", async () => {
    const downloads = watchDownloads();
    renderPage(
      <SentAttachments
        spaceId={marketing.id}
        attachments={[attachment("plan.md", "text/markdown"), attachment("photos.zip", "application/zip")]}
      />,
      { tools: { "files.read": () => read("# The plan") } },
    );
    await userEvent.click(screen.getByRole("button", { name: /photos\.zip/ }));
    expect(downloads.links).toHaveLength(1);
    expect(downloads.links[0]?.download).toBe("photos.zip");
    expect(screen.queryByRole("dialog")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /plan\.md/ }));
    expect(await screen.findByRole("dialog", { name: "Preview plan.md" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "The plan" })).toBeInTheDocument();
    expect(downloads.links).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Close preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    downloads.restore();
  });
});

describe("a job's file buttons", () => {
  let seq = 0;
  const ev = <K extends JobEvent["kind"]>(kind: K, data: Extract<JobEvent, { kind: K }>["data"]): JobEvent =>
    ({
      id: `evt_${++seq}`,
      jobId: "job_1",
      spaceId: marketing.id,
      seq,
      at: "2026-10-20T09:00:00.000Z",
      kind,
      data,
    }) as JobEvent;

  it.each(["button", "link", "tool"] as const)(
    "opens a folder from a transcript %s without downloading",
    async (source) => {
      const folder = "/work/example-project/dist/review";
      const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
      const text =
        source === "button" ? `<button path="${folder}">Open output</button>` : `[Open output](${folder})`;
      const downloads = watchDownloads();
      const { callTool } = renderPage(<JobPage />, {
        path: `/spaces/${marketing.id}/jobs/job_1`,
        routes: [
          {
            element: <Outlet context={marketing} />,
            children: [
              { path: "/spaces/:spaceId/jobs/:jobId", element: <JobPage /> },
              { path: "/spaces/:spaceId/files", element: <FilesPage /> },
            ],
          },
        ],
        tools: {
          "jobs.get": () => ({
            job: makeJob({ id: "job_1", title: "Report", status: "idle" }),
            events: [
              ev("job.created", { harness: "pi", createdBy: person }),
              ev("turn.started", { by: person, messageId: "u1" }),
              ev("message.user", { messageId: "u1", text: "Build the report", attachments: [] }),
              ...(source === "tool"
                ? [
                    ev("tool.started", {
                      callId: "ls",
                      name: "ls",
                      title: "List output",
                      category: "other",
                      input: {},
                      locations: [{ path: folder }],
                    }),
                  ]
                : [ev("message.assistant", { messageId: "m1", text })]),
              ev("turn.ended", { outcome: "done" }),
            ],
            more: false,
          }),
          "jobs.list": () => ({ items: [], next: null }),
          "harnesses.list": () => ({ items: [] }),
          "voice.settings.get": () => ({ settings: {}, effective: {} }),
          "files.resolve": () => ({ kind: "folder", path: folder }),
          "files.list": () => ({
            path: folder,
            entries: [
              { name: "index.html", path: `${folder}/index.html`, kind: "file", size: 5, modifiedAt: "" },
            ],
          }),
        },
      });
      try {
        if (source === "tool")
          await userEvent.click(await screen.findByRole("button", { name: /list output/i }));
        await userEvent.click(
          await screen.findByRole(source === "button" ? "button" : "link", {
            name: source === "tool" ? folder : "Open output",
          }),
        );
        expect(await screen.findByRole("option", { name: "index.html" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "review" })).toHaveAttribute("aria-current", "location");
        expect(callTool).not.toHaveBeenCalledWith("files.open", expect.anything(), expect.anything());
        expect(downloads.links).toHaveLength(0);
      } finally {
        downloads.restore();
      }
    },
  );

  it("previews a file it can show and opens any other file with the computer's app", async () => {
    const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
    const events = [
      ev("job.created", { harness: "pi", createdBy: person }),
      ev("turn.started", { by: person, messageId: "u1" }),
      ev("message.user", { messageId: "u1", text: "Make the report", attachments: [] }),
      ev("message.assistant", {
        messageId: "m1",
        text: 'Done.\n\n<button path="/work/report.md">Open report.md</button>\n<button path="/work/data.zip">Open data.zip</button>',
      }),
      ev("turn.ended", { outcome: "done" }),
    ];
    const open = vi.fn(() => ({ opened: true }));
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Report", status: "idle" }),
          events,
          more: false,
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "harnesses.list": () => ({ items: [] }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
        "files.read": () => read("Sales rose in **March**."),
        "files.open": open,
        "files.resolve": (input) => ({ kind: "file", path: (input as { path: string }).path }),
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Open data.zip" }));
    expect(open).toHaveBeenCalledWith({ path: "/work/data.zip" }, expect.anything());
    expect(screen.queryByRole("dialog")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Open report.md" }));
    expect(await screen.findByRole("dialog", { name: "Preview report.md" })).toBeInTheDocument();
    expect(await screen.findByText("March")).toBeInTheDocument();
    expect(open).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Open in app" }));
    expect(open).toHaveBeenLastCalledWith({ path: "/work/report.md" }, expect.anything());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
