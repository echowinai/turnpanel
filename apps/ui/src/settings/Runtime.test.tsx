import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { labSpace, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { RuntimeSettings } from "./Runtime";

const space = {
  ...marketing,
  role: "admin" as const,
  status: "running" as const,
  imageVersion: "base-2026.10.1",
  latestImageVersion: "base-2026.10.3",
  resources: { vcpus: 2, memoryMiB: 2048, diskGiB: 20 },
};

const machine = {
  cpus: 8,
  vms: { available: true, reason: null, howToFix: null, gpu: false },
  memory: { totalMiB: 16384, freeMiB: 4000 },
  disk: { dataDir: "/data", freeGiB: 100, totalGiB: 500 },
  baseImage: {
    current: "base-2026.10.3",
    kept: ["base-2026.9.4", "base-2026.10.1", "base-2026.10.2", "base-2026.10.3"],
  },
};

const base = {
  "jobs.list": () => ({ items: [], next: null }),
  "space.env.get": () => ({ packages: [], pending: false }),
  "space.settings.get": () => ({
    idleTimeoutMinutes: 30,
    concurrentJobLimit: 0,
    browserMaxTabs: 8,
    browserCdp: false,
    autoContinue: true,
    autoContinueLimit: 5,
  }),
  "machine.get": () => machine,
};

describe("runtime settings", () => {
  it("says a local space has no VM, and offers no VM controls or resources", async () => {
    renderPage(<RuntimeSettings />, {
      space: { ...labSpace, homeNodeName: "studio-mac", status: "running" },
      tools: base,
    });
    expect(await screen.findByText("No VM")).toBeInTheDocument();
    expect(
      screen.getByText(/Lab runs directly on studio-mac, as this computer's user account/),
    ).toBeInTheDocument();
    expect(screen.getByText("studio-mac (the host)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Pause|Restart/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  });

  it("bounds the sliders by the machine and keeps the disk from shrinking", async () => {
    renderPage(<RuntimeSettings />, { space, tools: base });
    const cpu = await screen.findByRole("slider", { name: "vCPUs slider" });
    await waitFor(() => expect(cpu).toHaveAttribute("max", "8"));
    expect(screen.getByRole("slider", { name: "Memory slider" })).toHaveAttribute("max", "16");
    const disk = screen.getByRole("slider", { name: "Disk slider" });
    expect(disk).toHaveAttribute("min", "20");
    expect(disk).toHaveAttribute("max", "120");
  });

  it("bounds the sliders by what the node can give one space, says what is free, and refuses more", async () => {
    const calls: unknown[] = [];
    const tools = {
      ...base,
      "spaces.capacity": () => ({
        nodeId: "node_1",
        nodeName: "this machine",
        presets: [],
        host: { cpus: 8, memoryMiB: 16384, diskTotalGiB: 500, diskFreeGiB: 100, reservedMiB: 4096 },
        given: { spaces: 2, vcpus: 4, memoryMiB: 4096 },
        free: { vcpus: 12, memoryMiB: 8192 },
        limits: { vcpus: 8, memoryMiB: 12288, diskGiB: 500 },
      }),
      "space.resources.set": (input: unknown) => {
        calls.push(input);
        return space;
      },
    };
    renderPage(<RuntimeSettings />, { space, tools });
    const memory = await screen.findByRole("slider", { name: "Memory slider" });
    await waitFor(() => expect(memory).toHaveAttribute("max", "12"));
    expect(screen.getByRole("slider", { name: "Disk slider" })).toHaveAttribute("max", "500");
    expect(
      screen.getByText("12 CPU and 8 GB free on this machine, with 100 GB of disk free."),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    const box = screen.getByRole("spinbutton", { name: /Memory/ });
    await user.clear(box);
    await user.type(box, "10");
    expect(
      await screen.findByText(/Only 8 GB of memory is free beside the other spaces/),
    ).toBeInTheDocument();
    const resources = screen.getByRole("region", { name: "Resources" });
    await user.click(within(resources).getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Memory 2 → 10 GB\. The space restarts now/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save and restart" }));
    await waitFor(() => expect(calls).toEqual([{ vcpus: 2, memoryMiB: 10240, diskGiB: 20 }]));
  });

  it("shows an uncapped container without CPU and memory dials, and caps it again from the switch", async () => {
    const calls: unknown[] = [];
    const container = {
      ...space,
      sandbox: "container" as const,
      resources: { vcpus: 4, memoryMiB: 8192, diskGiB: 20, capped: false },
    };
    renderPage(<RuntimeSettings />, {
      space: container,
      tools: {
        ...base,
        "space.resources.set": (input: unknown) => {
          calls.push(input);
          return container;
        },
      },
    });
    const cap = await screen.findByRole("switch", { name: "Cap CPU and memory" });
    expect(cap).not.toBeChecked();
    expect(screen.queryByRole("slider", { name: "vCPUs slider" })).not.toBeInTheDocument();
    expect(screen.queryByRole("slider", { name: "Memory slider" })).not.toBeInTheDocument();
    expect(screen.getAllByText("All of this computer's")).toHaveLength(2);
    expect(screen.queryByRole("slider", { name: "Disk slider" })).not.toBeInTheDocument();
    expect(screen.getByText("Shared disk")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(cap);
    expect(await screen.findByRole("slider", { name: "vCPUs slider" })).toBeInTheDocument();
    const resources = screen.getByRole("region", { name: "Resources" });
    await user.click(within(resources).getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/CPU and memory capped at 4 CPU and 8 GB\./)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save and restart" }));
    await waitFor(() => expect(calls).toEqual([{ vcpus: 4, memoryMiB: 8192, diskGiB: 20, capped: true }]));
  });

  it("offers a VM no cap switch", async () => {
    renderPage(<RuntimeSettings />, { space, tools: base });
    await screen.findByRole("slider", { name: "vCPUs slider" });
    expect(screen.queryByRole("switch", { name: "Cap CPU and memory" })).not.toBeInTheDocument();
  });

  it("offers the GPU only when the machine can give it, on by default, and saves a change", async () => {
    const calls: unknown[] = [];
    const tools = {
      ...base,
      "space.resources.set": (input: unknown) => {
        calls.push(input);
        return { ...space, resources: { ...space.resources, gpu: false } };
      },
    };
    renderPage(<RuntimeSettings />, { space, tools });
    await screen.findByRole("slider", { name: "vCPUs slider" });
    expect(screen.queryByText("GPU")).not.toBeInTheDocument();
    cleanup();

    renderPage(<RuntimeSettings />, {
      space,
      tools: { ...tools, "machine.get": () => ({ ...machine, vms: { ...machine.vms, gpu: true } }) },
    });
    const user = userEvent.setup();
    const toggle = await screen.findByRole("switch", { name: "Give the space this computer's GPU" });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    const resources = screen.getByRole("region", { name: "Resources" });
    await user.click(within(resources).getByRole("button", { name: "Save" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Save and restart" }),
    );
    await waitFor(() => expect(calls).toEqual([{ vcpus: 2, memoryMiB: 2048, diskGiB: 20, gpu: false }]));
  });

  it("says how far behind the image is and updates after a confirmation", async () => {
    const calls: unknown[] = [];
    renderPage(<RuntimeSettings />, {
      space,
      tools: {
        ...base,
        "space.image.update": (input) => {
          calls.push(input);
          return { imageVersion: "base-2026.10.3", previous: "base-2026.10.1", rolledBack: false };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText(/behind by 2 versions/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Update to base-2026.10.3" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: /Update and restart/ }),
    );
    await waitFor(() => expect(calls).toEqual([{ version: "base-2026.10.3" }]));
  });

  it("tells a member who can't update the image to ask an admin, and marks a security release", async () => {
    renderPage(<RuntimeSettings />, {
      me: { id: "per_member", role: "member" },
      space: {
        ...space,
        role: "member",
        latestImageRelease: { security: true, notes: "Patches OpenSSL.", notesUrl: "https://example.org/n" },
      },
      tools: base,
    });
    expect(
      await screen.findByText("A security update to the base image is on this node"),
    ).toBeInTheDocument();
    expect(screen.getByText("Patches OpenSSL.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "What's new in base-2026.10.3" })).toHaveAttribute(
      "href",
      "https://example.org/n",
    );
    expect(await screen.findByText("Ask an admin to update this space.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Update to/ })).toBeNull();
  });

  it("rolls back to a kept image after a confirmation", async () => {
    const calls: unknown[] = [];
    renderPage(<RuntimeSettings />, {
      space,
      tools: {
        ...base,
        "space.image.update": (input) => {
          calls.push(input);
          return { imageVersion: "base-2026.9.4", previous: "base-2026.10.1", rolledBack: false };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Roll back" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/restarts on base-2026.9.4/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: /Roll back and restart/ }));
    await waitFor(() => expect(calls).toEqual([{ version: "base-2026.9.4" }]));
  });

  it("pauses (stops) the VM only after saying so", async () => {
    const calls: string[] = [];
    renderPage(<RuntimeSettings />, {
      space,
      tools: {
        ...base,
        "space.stop": () => {
          calls.push("stop");
          return { ok: true };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Pause" }));
    expect(calls).toEqual([]);
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(calls).toEqual(["stop"]));
  });

  it("starts a stopped space", async () => {
    const calls: string[] = [];
    renderPage(<RuntimeSettings />, {
      space: { ...space, status: "stopped" },
      tools: {
        ...base,
        "space.start": () => {
          calls.push("start");
          return { ok: true };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Start" }));
    await waitFor(() => expect(calls).toEqual(["start"]));
  });

  it("shows a limit of 0 as unlimited, and saves a number that limits jobs", async () => {
    const calls: unknown[] = [];
    renderPage(<RuntimeSettings />, {
      space,
      tools: {
        ...base,
        "space.settings.set": (input: unknown) => {
          calls.push(input);
          return {};
        },
      },
    });
    const input = await screen.findByRole("textbox", { name: "Jobs running at once" });
    expect(input).toHaveValue("0");
    expect(screen.getByText(/^Unlimited: every job starts right away/)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.clear(input);
    await user.type(input, "3");
    expect(screen.getByText("0 means unlimited. Jobs beyond this wait their turn.")).toBeInTheDocument();
    await user.click(
      within(screen.getByRole("region", { name: "Limits" })).getByRole("button", { name: "Save" }),
    );
    await waitFor(() =>
      expect(calls).toEqual([
        {
          idleTimeoutMinutes: 30,
          concurrentJobLimit: 3,
          maxSubagents: 0,
          autoContinue: true,
          autoContinueLimit: 5,
        },
      ]),
    );
  });

  it("turns off continuing by itself after usage limits, or sets how often in a row", async () => {
    const calls: unknown[] = [];
    renderPage(<RuntimeSettings />, {
      space,
      tools: {
        ...base,
        "space.settings.set": (input: unknown) => {
          calls.push(input);
          return {};
        },
      },
    });
    const times = await screen.findByRole("textbox", { name: "Times a job continues by itself in a row" });
    expect(times).toHaveValue("5");
    const user = userEvent.setup();
    await user.clear(times);
    await user.type(times, "30");
    expect(screen.getByText("Use a whole number from 1 to 20.")).toBeInTheDocument();
    await user.clear(times);
    await user.type(times, "3");
    await user.click(screen.getByRole("switch", { name: "Continue jobs by themselves after a usage limit" }));
    expect(screen.queryByRole("textbox", { name: "Times a job continues by itself in a row" })).toBeNull();
    await user.click(
      within(screen.getByRole("region", { name: "Limits" })).getByRole("button", { name: "Save" }),
    );
    await waitFor(() => expect(calls).toMatchObject([{ autoContinue: false, autoContinueLimit: 3 }]));
  });
});

it("defaults the optional sub-agent cap to unlimited and saves a cap of four", async () => {
  const calls: unknown[] = [];
  renderPage(<RuntimeSettings />, {
    space,
    tools: {
      ...base,
      "space.settings.set": (input: unknown) => {
        calls.push(input);
        return {};
      },
    },
  });
  const input = await screen.findByRole("textbox", { name: "Max sub-agents at once" });
  expect(input).toHaveValue("0");
  const user = userEvent.setup();
  await user.clear(input);
  await user.type(input, "4");
  await user.click(
    within(screen.getByRole("region", { name: "Limits" })).getByRole("button", { name: "Save" }),
  );
  await waitFor(() =>
    expect(calls).toEqual([expect.objectContaining({ maxSubagents: 4, concurrentJobLimit: 0 })]),
  );
});
