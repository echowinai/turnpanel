import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { HOST_UNDERSTOOD } from "../spaces/NewSpaceDialog";
import { makeSpace, sam } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { MigrateDialog } from "./Migrate";
import { SettingsPage } from "./SettingsPage";

const alpha = makeSpace({ id: "spc_alpha", name: "Alpha", icon: "A", role: "admin" });
const priya = "usr_01j000000000000000000priya";

const machine = {
  teamLinks: null,
  platform: "linux",
  arch: "x64",
  cpus: 8,
  memory: { totalMiB: 16384, freeMiB: 8000 },
  vms: { available: true, reason: null, howToFix: null, gpu: false },
};

function plan(over: { fits?: boolean; runtime?: "vm" | "container" | "host" } = {}) {
  return {
    source: { id: alpha.id, name: "Alpha", runtime: "vm" },
    target: { name: "Beta", runtime: over.runtime ?? "vm", nodeId: alpha.homeNodeId, nodeName: "studio-mac" },
    comesAlong: [
      { id: "space_files", label: "Space files", detail: "Memory, skills and apps, 1.2 GB", applies: true },
      { id: "work", label: "Shared work", detail: "4.1 GB in /work", applies: true },
      { id: "machine", label: "GPU", detail: "A container has no GPU", applies: false },
    ],
    staysBehind: [{ id: "jobs", label: "Jobs", detail: "312 jobs stay in Alpha", count: 312, applies: true }],
    bytes: {
      copy: 5_300_000_000,
      rebuildable: 2_400_000_000,
      available: over.fits === false ? 1_000_000_000 : 50_000_000_000,
      fits: over.fits ?? true,
    },
    homes: [
      { personId: sam.id, name: "Sam Rivera", bytes: 800_000_000, included: true },
      { personId: priya, name: "Priya Shah", bytes: 300_000_000, included: true },
    ],
    organizationSecrets: [
      { id: "sec_npm", name: "NPM_TOKEN", included: true },
      { id: "sec_maps", name: "MAPS_KEY", included: true },
    ],
    notMembers: [],
    warnings: [{ kind: "outside_work", text: "The Field mail integration needs a new webhook address." }],
  };
}

function tools(extra: Record<string, ToolHandler> = {}, planOver: Parameters<typeof plan>[0] = {}) {
  return {
    "machine.get": () => machine,
    "nodes.list": () => ({ items: [], pending: [], moves: [], discovered: [] }),
    "space.migrate.plan": () => plan(planOver),
    "spaces.list": () => ({ items: [alpha] }),
    ...extra,
  };
}

async function toReview(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByRole("textbox", { name: "Name" }), "Beta");
  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("switch", { name: "Priya Shah's home" });
  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("region", { name: "Comes along" });
}

describe("space settings, Migrate", () => {
  const settingsTools = { "space.settings.get": () => ({ description: null }) };

  it("is in the Machine group for organization admins", async () => {
    const user = userEvent.setup();
    renderPage(<SettingsPage />, {
      space: alpha,
      route: "/spaces/:spaceId/settings/:section?",
      path: `/spaces/${alpha.id}/settings/general`,
      tools: settingsTools,
    });
    const link = await screen.findByRole("link", { name: /Migrate/ });
    expect(link).toHaveAttribute("href", `/spaces/${alpha.id}/settings/migrate`);
    await user.click(link);
    expect(await screen.findByRole("button", { name: "Migrate" })).toBeInTheDocument();
    expect(screen.getByText(/A migration makes a new space where you choose/)).toBeInTheDocument();
  });

  it("isn't shown to anyone else, even a space admin", async () => {
    renderPage(<SettingsPage />, {
      space: alpha,
      me: { id: sam.id, role: "member" },
      route: "/spaces/:spaceId/settings/:section?",
      path: `/spaces/${alpha.id}/settings/general`,
      tools: settingsTools,
    });
    expect(await screen.findAllByText("General")).not.toHaveLength(0);
    expect(screen.queryByRole("link", { name: /Migrate/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Migrate" })).not.toBeInTheDocument();
  });

  it("says where the space was migrated to", async () => {
    const user = userEvent.setup();
    renderPage(<SettingsPage />, {
      space: alpha,
      route: "/spaces/:spaceId/settings/:section?",
      path: `/spaces/${alpha.id}/settings/general`,
      tools: {
        "space.settings.get": () => ({
          description: null,
          migratedTo: {
            spaceId: "spc_beta",
            name: "Beta",
            at: "2026-11-01T10:00:00.000Z",
            migrationId: "mig_1",
          },
        }),
      },
    });
    await user.click(await screen.findByRole("link", { name: /Migrate/ }));
    expect(await screen.findByText("Migrated to Beta")).toBeInTheDocument();
  });
});

describe("the Migrate to a new space dialog", () => {
  it("goes through the new space, what to bring and the plan's two lists", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<MigrateDialog open onOpenChange={() => {}} />, {
      space: alpha,
      tools: tools(),
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Beta");
    expect(screen.getByRole("radio", { name: /^VM/ })).toBeChecked();
    expect(screen.getByRole("spinbutton", { name: "vCPUs" })).toHaveValue(2);
    await user.click(screen.getByRole("button", { name: "Next" }));

    expect(await screen.findByText("Step 2 of 3: What to bring")).toBeInTheDocument();
    expect(await screen.findByRole("switch", { name: "Priya Shah's home" })).toBeChecked();
    expect(screen.getByText("300 MB")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Shared work" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Leave out folders that can be rebuilt" })).toBeChecked();
    expect(screen.getByText(/Saves 2.40 GB/)).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Hand over automations and integrations when done" }),
    ).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "NPM_TOKEN" })).toBeChecked();
    // Asked once on entering the step, with the defaults: every home and every secret.
    expect(callTool).toHaveBeenCalledWith(
      "space.migrate.plan",
      {
        target: { name: "Beta", runtime: "vm", resources: { vcpus: 2, memoryMiB: 2048, diskGiB: 20 } },
        options: { work: true, leaveOutRebuildable: true, handOver: false, stopRunningJobs: false },
      },
      expect.objectContaining({ space: alpha.id }),
    );
    await user.click(screen.getByRole("button", { name: "Next" }));

    const along = await screen.findByRole("region", { name: "Comes along" });
    expect(within(along).getByText("Space files")).toBeInTheDocument();
    expect(within(along).getByText("4.1 GB in /work")).toBeInTheDocument();
    expect(within(along).getByText(/doesn't apply/)).toBeInTheDocument();
    expect(within(along).getByText("A container has no GPU")).toBeInTheDocument();
    const behind = screen.getByRole("region", { name: "Stays behind" });
    expect(within(behind).getByText("312 jobs stay in Alpha")).toBeInTheDocument();
    expect(screen.getByText("The Field mail integration needs a new webhook address.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Alpha pauses while its files are copied. Its jobs, their history and browser sign-ins stay in Alpha. Alpha isn't changed or archived.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Migrate" })).toBeEnabled();
  });

  it("keeps Migrate off while the plan doesn't fit the new space", async () => {
    const user = userEvent.setup();
    renderPage(<MigrateDialog open onOpenChange={() => {}} />, {
      space: alpha,
      tools: tools({}, { fits: false }),
    });
    await toReview(user);
    expect(screen.getByText("Beta is too small")).toBeInTheDocument();
    expect(screen.getByText(/only 1.00 GB of room/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Migrate" })).toBeDisabled();
  });

  it("asks a local target to confirm the missing sandbox first, and sends that it was", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<MigrateDialog open onOpenChange={() => {}} />, {
      space: alpha,
      tools: tools(
        { "space.migrate": () => ({ migrationId: "mig_1", spaceId: "spc_beta" }) },
        { runtime: "host" },
      ),
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Beta");
    await user.click(screen.getByRole("radio", { name: /^Computer/ }));
    // The warning waits for the review, and a local space has no resources to choose.
    expect(screen.queryByRole("checkbox", { name: HOST_UNDERSTOOD })).not.toBeInTheDocument();
    expect(screen.queryByRole("spinbutton", { name: "vCPUs" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("switch", { name: "Priya Shah's home" });
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("region", { name: "Comes along" });

    expect(screen.getByText(/No sandbox/)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Files from the old space, scripts and git hooks included, will run on this computer with no sandbox.",
      ),
    ).toBeInTheDocument();
    const migrate = screen.getByRole("button", { name: "Migrate" });
    expect(migrate).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: HOST_UNDERSTOOD }));
    expect(migrate).toBeEnabled();
    await user.click(migrate);
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "space.migrate",
        {
          target: { name: "Beta", runtime: "host", hostRisksAccepted: true },
          options: { work: true, leaveOutRebuildable: true, handOver: false, stopRunningJobs: false },
        },
        { space: alpha.id },
      ),
    );
  });

  it("sends the chosen options, plans again with them, and opens the new space", async () => {
    const user = userEvent.setup();
    const { callTool, router } = renderPage(<MigrateDialog open onOpenChange={() => {}} />, {
      space: alpha,
      tools: tools({ "space.migrate": () => ({ migrationId: "mig_1", spaceId: "spc_beta" }) }),
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Beta");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("switch", { name: "Priya Shah's home" }));
    await user.click(screen.getByRole("switch", { name: "Shared work" }));
    await user.click(
      screen.getByRole("switch", { name: "Hand over automations and integrations when done" }),
    );
    await user.click(screen.getByRole("checkbox", { name: "MAPS_KEY" }));
    const options = {
      work: false,
      leaveOutRebuildable: true,
      handOver: true,
      stopRunningJobs: false,
      homes: [sam.id],
      organizationSecrets: ["sec_npm"],
    };
    const target = { name: "Beta", runtime: "vm", resources: { vcpus: 2, memoryMiB: 2048, diskGiB: 20 } };
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "space.migrate.plan",
        { target, options },
        expect.objectContaining({ space: alpha.id }),
      ),
    );
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Migrate" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("space.migrate", { target, options }, { space: alpha.id }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/spaces/spc_beta/jobs"));
  });

  it("offers to stop running jobs when the server says they are running", async () => {
    const user = userEvent.setup();
    const sent: { options: { stopRunningJobs: boolean } }[] = [];
    const { router } = renderPage(<MigrateDialog open onOpenChange={() => {}} />, {
      space: alpha,
      tools: tools({
        "space.migrate": (input) => {
          sent.push(input as (typeof sent)[number]);
          return sent.length === 1
            ? new ApiError("conflict", "2 running jobs in Alpha.", { runningJobs: 2 })
            : { migrationId: "mig_1", spaceId: "spc_beta" };
        },
      }),
    });
    await toReview(user);
    await user.click(screen.getByRole("button", { name: "Migrate" }));
    expect(await screen.findByText(/2 running jobs in Alpha\. Wait for them to finish/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Stop running jobs and migrate" }));
    await waitFor(() => expect(sent.map((s) => s.options.stopRunningJobs)).toEqual([false, true]));
    await waitFor(() => expect(router.state.location.pathname).toBe("/spaces/spc_beta/jobs"));
  });

  it("shows what the server refused", async () => {
    const user = userEvent.setup();
    renderPage(<MigrateDialog open onOpenChange={() => {}} />, {
      space: alpha,
      tools: tools({ "space.migrate": () => new ApiError("conflict", "Beta doesn't have room for 5.3 GB.") }),
    });
    await toReview(user);
    await user.click(screen.getByRole("button", { name: "Migrate" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Beta doesn't have room for 5.3 GB.");
  });
});
