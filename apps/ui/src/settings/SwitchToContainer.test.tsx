import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { VmMigrationPrompt } from "../spaces/SpaceLayout";
import { makeSpace, sam } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { SwitchToContainer } from "./SwitchToContainer";

const alpha = makeSpace({ id: "spc_alpha", name: "Alpha", icon: "A", role: "admin" });

const linux = {
  platform: "linux",
  arch: "x64",
  vms: { available: true, reason: null, howToFix: null, gpu: false },
  containers: { available: true, reason: null, howToFix: null, limits: true },
};
const mac = {
  platform: "darwin",
  arch: "arm64",
  vms: { available: true, reason: null, howToFix: null, gpu: false },
  containers: {
    available: false,
    reason: "Container spaces need Linux.",
    howToFix: "Use a VM on a Mac.",
    limits: false,
  },
};

const plan = (fits = true) => ({
  source: { id: alpha.id, name: "Alpha", runtime: "vm" },
  target: { name: "Alpha", runtime: "container", nodeId: alpha.homeNodeId, nodeName: "studio-mac" },
  comesAlong: [
    { id: "space_files", label: "Space files", detail: "Memory, skills and apps, 1.2 GB", applies: true },
    { id: "apps", label: "Apps", detail: "3 apps, installed again", applies: true },
  ],
  staysBehind: [{ id: "jobs", label: "Jobs", detail: "312 jobs stay in Alpha", count: 312, applies: true }],
  bytes: { copy: 1_200_000_000, rebuildable: 0, available: fits ? 50_000_000_000 : 1_000, fits },
  homes: [],
  organizationSecrets: [],
  notMembers: [],
  warnings: [],
});

function tools(machine: unknown, extra: Record<string, ToolHandler> = {}) {
  return {
    "machine.get": () => machine,
    "nodes.list": () => ({ items: [], pending: [], moves: [], discovered: [] }),
    "space.migrate.plan": () => plan(),
    "spaces.list": () => ({ items: [alpha] }),
    ...extra,
  };
}

const expected = (stopRunningJobs: boolean) => ({
  target: { name: "Alpha", icon: "A", runtime: "container", nodeId: alpha.homeNodeId },
  options: {
    work: true,
    leaveOutRebuildable: false,
    handOver: true,
    archiveSource: true,
    stopRunningJobs,
  },
});

describe("switching a VM space to a container", () => {
  it("explains what changes, shows the plan, and switches into a container that keeps the name", async () => {
    const user = userEvent.setup();
    const { callTool, router } = renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(linux, { "space.migrate": () => ({ migrationId: "mig_1", spaceId: "spc_alpha2" }) }),
    });
    await user.click(await screen.findByRole("button", { name: "Switch" }));
    const dialog = await screen.findByRole("dialog", { name: "Switch Alpha to a container" });
    const changes = within(dialog).getByRole("region", { name: "What changes" });
    expect(within(changes).getByText(/shares studio-mac's Linux kernel/)).toBeInTheDocument();
    expect(within(changes).getByText(/disk size isn't enforced/)).toBeInTheDocument();
    expect(
      within(changes).getByText(/stay in the VM space, which is archived at the end/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/Alpha pauses while its files are copied/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/If anything fails, Alpha stays on its VM and keeps working/),
    ).toBeInTheDocument();

    const along = await within(dialog).findByRole("region", { name: "Comes along" });
    expect(within(along).getByText("3 apps, installed again")).toBeInTheDocument();
    expect(within(dialog).getByText("312 jobs stay in Alpha")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "space.migrate.plan",
      expected(false),
      expect.objectContaining({ space: alpha.id }),
    );

    await user.click(within(dialog).getByRole("button", { name: "Switch to a container" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("space.migrate", expected(false), { space: alpha.id }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/spaces/spc_alpha2/jobs"));
  });

  it("says the GPU doesn't come along when the VM has one", async () => {
    const user = userEvent.setup();
    renderPage(<SwitchToContainer />, {
      space: { ...alpha, resources: { ...alpha.resources, gpu: true } },
      tools: tools(linux),
    });
    await user.click(await screen.findByRole("button", { name: "Switch" }));
    expect(await screen.findByText(/It has no GPU/)).toBeInTheDocument();
  });

  it("is off, with why, where the node can't run containers", async () => {
    renderPage(<SwitchToContainer />, { space: alpha, tools: tools(mac) });
    const button = await screen.findByRole("button", { name: "Switch" });
    expect(button).toBeDisabled();
    expect(
      screen.getByText(
        "Containers can't run on studio-mac: Container spaces need Linux. Connect a Linux container node to switch this space.",
      ),
    ).toBeInTheDocument();
  });

  it("follows the space's own node when the node list says it has no containers", async () => {
    renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(linux, {
        "nodes.list": () => ({
          items: [
            {
              id: alpha.homeNodeId,
              name: "studio-mac",
              platform: "darwin",
              arch: "arm64",
              capabilities: { vm: true, container: false, gpu: false, public: false },
              role: "voter",
              addresses: [],
              joinedAt: "2026-10-01T09:00:00.000Z",
              removedAt: null,
              self: false,
              primary: true,
              online: true,
              offlineSince: null,
            },
          ],
          pending: [],
          moves: [],
          discovered: [],
        }),
      }),
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch" })).toBeDisabled());
  });

  it("isn't offered for a container space", async () => {
    renderPage(<SwitchToContainer />, { space: { ...alpha, sandbox: "container" }, tools: tools(linux) });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Switch" })).not.toBeInTheDocument();
  });

  it("isn't offered to someone who isn't an organization admin", async () => {
    renderPage(<SwitchToContainer />, {
      space: alpha,
      me: { id: sam.id, role: "member" },
      tools: tools(linux),
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Switch" })).not.toBeInTheDocument();
  });

  it("keeps Switch off while the node has no room", async () => {
    const user = userEvent.setup();
    renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(linux, { "space.migrate.plan": () => plan(false) }),
    });
    await user.click(await screen.findByRole("button", { name: "Switch" }));
    expect(await screen.findByText("studio-mac doesn't have room")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Switch to a container" })).toBeDisabled();
  });

  it("offers to stop running jobs, and leaves the space alone when the server refuses", async () => {
    const user = userEvent.setup();
    const sent: { options: { stopRunningJobs: boolean } }[] = [];
    renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(linux, {
        "space.migrate": (input) => {
          sent.push(input as (typeof sent)[number]);
          return sent.length === 1
            ? new ApiError("conflict", "2 running jobs in Alpha.", { runningJobs: 2 })
            : new ApiError("conflict", "studio-mac can't run container spaces.");
        },
      }),
    });
    await user.click(await screen.findByRole("button", { name: "Switch" }));
    await screen.findByRole("region", { name: "Comes along" });
    await user.click(screen.getByRole("button", { name: "Switch to a container" }));
    expect(await screen.findByText(/2 running jobs in Alpha\. Wait for them to finish/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Stop running jobs and switch" }));
    await waitFor(() => expect(sent.map((s) => s.options.stopRunningJobs)).toEqual([false, true]));
    expect(await screen.findByRole("alert")).toHaveTextContent("studio-mac can't run container spaces.");
  });
});

describe("Switch on a Mac with a paired Linux node", () => {
  const node = {
    id: "node_linux",
    name: "Studio Linux",
    online: true,
    role: "voter",
    capabilities: { container: true },
  };
  it("prompts an admin when the space's home is a Mac", async () => {
    renderPage(<VmMigrationPrompt space={alpha} />, {
      space: alpha,
      tools: tools(linux, {
        "nodes.list": () => ({ items: [{ id: alpha.homeNodeId, platform: "darwin" }], moves: [] }),
      }),
    });
    expect(await screen.findByRole("link", { name: "Review migration" })).toHaveAttribute(
      "href",
      `/spaces/${alpha.id}/settings/runtime`,
    );
  });
  it("keeps identity and polls the move instead of creating a copy", async () => {
    const user = userEvent.setup();
    let moves: unknown[] = [];
    const { callTool } = renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(mac, {
        "nodes.list": () => ({ items: [node], moves }),
        "spaces.move": () => {
          moves = [
            {
              spaceId: alpha.id,
              from: alpha.homeNodeId,
              to: node.id,
              state: "copying",
              transfer: { processed: 250000000, total: 1000000000 },
              startedAt: "2026-12-21T00:00:00Z",
              finishedAt: null,
            },
          ];
          return moves[0];
        },
      }),
    });
    await screen.findByText(/Run on Studio Linux/);
    await user.click(screen.getByRole("button", { name: "Switch" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Studio Linux/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Switching leaves your permission settings unchanged/),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Switch to a container" }));
    expect(await within(dialog).findByText("Copying files")).toBeInTheDocument();
    expect(within(dialog).getByRole("progressbar", { name: "File copy" })).toHaveAttribute("value", "25");
    expect(within(dialog).getByText("250 MB of 1.00 GB processed")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await user.click(await screen.findByRole("button", { name: "View progress" }));
    expect(await screen.findByRole("progressbar")).toHaveAttribute("value", "25");
    expect(callTool.mock.calls.find(([name]) => name === "spaces.move")?.[1]).toEqual({
      space: alpha.id,
      to: node.id,
      convertToContainer: true,
    });
    expect(callTool.mock.calls.some(([name]) => name === "space.migrate")).toBe(false);
  });
  it.each([
    [{ processed: 5, total: 10, hashing: true }, "Checking the VM disk", "Disk check", "50"],
    [{ processed: 10, total: 10 }, "Verifying files and importing the disk", "Switch step", "6"],
  ] as const)("shows progress when reopening a move with %j", async (transfer, label, bar, value) => {
    const user = userEvent.setup();
    renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(mac, {
        "nodes.list": () => ({
          items: [node],
          moves: [
            {
              spaceId: alpha.id,
              from: alpha.homeNodeId,
              to: node.id,
              state: "copying",
              startedAt: new Date().toISOString(),
              finishedAt: null,
              transfer,
            },
          ],
        }),
      }),
    });
    await user.click(await screen.findByRole("button", { name: "View progress" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(label)).toBeInTheDocument();
    expect(dialog.getByRole("progressbar", { name: bar })).toHaveAttribute("value", value);
  });
  it("shows the last failure after reopening and allows a retry", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(mac, {
        "nodes.list": () => ({
          items: [node],
          moves: [
            {
              spaceId: alpha.id,
              from: alpha.homeNodeId,
              to: node.id,
              state: "failed",
              startedAt: "2026-12-21T00:00:00Z",
              finishedAt: "2026-12-21T00:01:00Z",
              error: "The disk could not be verified.",
            },
          ],
        }),
      }),
    });
    await screen.findByText(/Run on Studio Linux/);
    await user.click(screen.getByRole("button", { name: "Switch" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("The disk could not be verified.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Switch to a container" })).toBeEnabled();
    expect(callTool.mock.calls.find(([name]) => name === "nodes.list")?.[1]).toEqual({
      moveSpaceId: alpha.id,
    });
  });
  it("excludes offline, removed and witness nodes", async () => {
    renderPage(<SwitchToContainer />, {
      space: alpha,
      tools: tools(mac, {
        "nodes.list": () => ({
          items: [
            { ...node, online: false },
            { ...node, removedAt: "2026-12-21" },
            { ...node, role: "witness" },
          ],
          moves: [],
        }),
      }),
    });
    expect(await screen.findByRole("button", { name: "Switch" })).toBeDisabled();
  });
});
