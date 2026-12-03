import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { FoldersSettings } from "./Folders";

const space = { ...marketing, role: "admin" as const };
const folder = {
  id: "fld_1",
  hostPath: "/Users/sam/Projects/site",
  mountName: "site",
  mode: "ro",
  addedBy: "usr_sam",
  addedAt: "2026-10-25T10:00:00Z",
};

describe("shared host folders", () => {
  it("lists what is shared with its mode and mount", async () => {
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [folder] }),
        "jobs.list": () => ({ items: [], next: null }),
      },
    });
    expect(await screen.findByText("/Users/sam/Projects/site")).toBeInTheDocument();
    expect(screen.getByText("/mnt/site")).toBeInTheDocument();
    expect(within(screen.getByRole("list")).getByText("Read only")).toBeInTheDocument();
  });

  it("fills the path from the folder browser instead of typing it", async () => {
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "host.folders.list": (input) => {
          const { path } = input as { path?: string };
          return {
            path: path ?? "/Users/sam",
            parent: "/Users",
            shareable: Boolean(path),
            ...(path
              ? {}
              : { notShareable: "it is your home folder, which holds your keys and everything else" }),
            roots: [{ label: "Home", path: "/Users/sam" }],
            entries: path ? [] : [{ name: "Projects", path: "/Users/sam/Projects", shareable: true }],
            truncated: false,
          };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Browse folders" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(
        "This folder can't be chosen: it is your home folder, which holds your keys and everything else. Open one inside it.",
      ),
    ).toBeInTheDocument();
    await user.click(await within(dialog).findByRole("option", { name: "Projects" }));
    await user.click(await within(dialog).findByRole("button", { name: "Choose this folder" }));
    await waitFor(() =>
      expect(screen.getByLabelText(/Folder on the host/)).toHaveValue("/Users/sam/Projects"),
    );
  });

  it("says the space restarts and how many jobs it cuts off before sharing, then shares", async () => {
    const added: unknown[] = [];
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [{ id: "job_1", status: "running" }], next: null }),
        "space.folders.add": (input) => {
          added.push(input);
          return folder;
        },
      },
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Folder on the host/), "/Users/sam/Projects/site");
    await user.click(screen.getByRole("checkbox", { name: /Read only/ }));
    await user.click(screen.getByRole("button", { name: "Share folder" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/restarts to apply it/)).toBeInTheDocument();
    expect(within(dialog).getByText(/1 job is running/)).toBeInTheDocument();
    expect(within(dialog).getByText(/can change or delete its files/)).toBeInTheDocument();
    expect(added).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Share and restart" }));
    await waitFor(() => expect(added).toEqual([{ hostPath: "/Users/sam/Projects/site", mode: "rw" }]));
  });

  it("shows the server's refusal and keeps nothing shared", async () => {
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "space.folders.add": () =>
          new Error("/Users/sam can't be shared: it is, or contains, your home folder."),
      },
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Folder on the host/), "/Users/sam");
    await user.click(screen.getByRole("button", { name: "Share folder" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Share and restart" }),
    );
    expect(await screen.findByText(/your home folder/)).toBeInTheDocument();
  });

  it("stops sharing after saying the folder on the host is not touched", async () => {
    const removed: unknown[] = [];
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [folder] }),
        "jobs.list": () => ({ items: [], next: null }),
        "space.folders.remove": (input) => {
          removed.push(input);
          return { ok: true };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Stop sharing" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/The folder on the host is not touched/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Stop sharing and restart" }));
    await waitFor(() => expect(removed).toEqual([{ folderId: "fld_1" }]));
  });
});

describe("risky folders", () => {
  const DATA_RISK =
    "It is TurnPanel's own data folder. The space could read and change TurnPanel's own databases, its stored secrets and every space's files.";
  const browse = (input: unknown) => {
    const { path } = input as { path?: string };
    const at = path ?? "/var/lib/turnpanel";
    return {
      path: at,
      parent: at === "/" ? null : "/var/lib",
      shareable: true,
      ...(at === "/var/lib/turnpanel" ? { risk: DATA_RISK } : {}),
      roots: [{ label: "Home", path: "/var/lib/turnpanel" }],
      entries: [],
      truncated: false,
    };
  };

  it("shows what a risky folder exposes, and shares it only once that is confirmed", async () => {
    const added: unknown[] = [];
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "host.folders.list": browse,
        "space.folders.add": (input) => {
          added.push(input);
          return folder;
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Browse folders" }));
    const picker = await screen.findByRole("dialog");
    expect(await within(picker).findByText(DATA_RISK)).toBeInTheDocument();
    await user.click(within(picker).getByRole("button", { name: "Choose this folder" }));
    await user.click(screen.getByRole("button", { name: "Share folder" }));
    const confirm = await screen.findByRole("dialog");
    expect(within(confirm).getByText(DATA_RISK)).toBeInTheDocument();
    const share = within(confirm).getByRole("button", { name: "Share and restart" });
    expect(share).toBeDisabled();
    await user.click(within(confirm).getByRole("checkbox", { name: /Share it anyway/ }));
    await user.click(share);
    await waitFor(() =>
      expect(added).toEqual([{ hostPath: "/var/lib/turnpanel", mode: "ro", acknowledgeRisk: true }]),
    );
  });

  it("asks to confirm a typed path the server finds risky, instead of only refusing it", async () => {
    const { ApiError } = await import("@turnpanel/api");
    const added: unknown[] = [];
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "space.folders.add": (input) => {
          added.push(input);
          return (input as { acknowledgeRisk?: boolean }).acknowledgeRisk
            ? folder
            : new ApiError("conflict", `${DATA_RISK} Confirm that you want to share it anyway.`, {
                reason: "risk_unacknowledged",
                risk: DATA_RISK,
              });
        },
      },
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Folder on the host/), "/var/lib/turnpanel/shared");
    await user.click(screen.getByRole("button", { name: "Share folder" }));
    const confirm = await screen.findByRole("dialog");
    await user.click(within(confirm).getByRole("button", { name: "Share and restart" }));
    expect(await within(confirm).findByText(DATA_RISK)).toBeInTheDocument();
    await user.click(within(confirm).getByRole("checkbox", { name: /Share it anyway/ }));
    await user.click(within(confirm).getByRole("button", { name: "Share and restart" }));
    await waitFor(() => expect(added).toHaveLength(2));
    expect(added[1]).toMatchObject({ acknowledgeRisk: true });
  });

  it("offers a way out when the first folder can't be opened", async () => {
    const { ApiError } = await import("@turnpanel/api");
    renderPage(<FoldersSettings />, {
      space,
      tools: {
        "space.folders.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "host.folders.list": (input) =>
          (input as { path?: string }).path
            ? browse(input)
            : new ApiError(
                "forbidden",
                "TurnPanel can't open /home/sam: the host doesn't let it read that folder.",
              ),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Browse folders" }));
    const picker = await screen.findByRole("dialog");
    expect(await within(picker).findByRole("alert")).toHaveTextContent(/can't open/);
    await user.click(within(picker).getByRole("button", { name: "Start from the top" }));
    expect(await within(picker).findByRole("button", { name: "Choose this folder" })).toBeEnabled();
  });
});
