import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { personKey } from "../shell/persist";
import { fieldNotes, makeJob, marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { RecentsSidebar } from "./RecentsSidebar";
import type { Vitals } from "./vitals";

const GIB = 1024 ** 3;

const withGpu: Vitals = {
  specs: {
    processor: "Fixture Processor 9000",
    architecture: "arm64",
    hostCores: 8,
    os: "Fixture OS",
    kernel: "6.8",
    gpus: [],
  },
  cpu: { usagePct: 42, cores: 8, speedGHz: 3.2 },
  ram: { usedBytes: 12 * GIB, totalBytes: 16 * GIB },
  gpu: {
    name: "Fixture GPU 9000",
    usagePct: 73,
    vramUsedBytes: 4 * GIB,
    vramTotalBytes: 8 * GIB,
    temperatureC: 55,
  },
  disk: { usedBytes: 100 * GIB, totalBytes: 500 * GIB },
  sampledAt: "2026-10-25T10:00:00.000Z",
};
const noGpu: Vitals = { ...withGpu, gpu: null };
const unmeasurable: Vitals = {
  ...withGpu,
  gpu: {
    name: "Basic Display Adapter",
    usagePct: null,
    vramUsedBytes: null,
    vramTotalBytes: null,
    temperatureC: null,
  },
};

const _model = (over: Record<string, unknown>) => ({
  kind: "local",
  alsoOn: [],
  capabilities: { vision: false, tools: true, reasoning: false, embedding: false },
  nodeName: "studio",
  bytes: 5 * GIB,
  ...over,
});

async function show(
  vitals: Vitals | Error,
  props: Partial<Parameters<typeof RecentsSidebar>[0]> = {},
  o: { role?: "member" | "owner"; models?: unknown[]; unload?: (input: unknown) => unknown } = {},
) {
  // These are the Widgets page's tests: the column opens on it.
  localStorage.setItem(personKey(sam.id, "sidebarPage"), JSON.stringify("widgets"));
  const page = renderPage(<RecentsSidebar spaces={[marketing, fieldNotes]} {...props} />, {
    me: { id: sam.id, role: o.role ?? "member" },
    route: "/spaces/:spaceId/jobs/:jobId",
    path: `/spaces/${marketing.id}/jobs/new`,
    tools: {
      "jobs.recent": () => ({
        items: [makeJob({ id: "j1", title: "Draft the launch note", status: "running" })],
        next: null,
      }),
      "harnesses.list": () => ({ items: [] }),
      "machine.vitals": () => vitals,
      "models.list": () => ({ items: o.models ?? [], hostedModels: { available: false } }),
      "models.unload": (input: unknown) => o.unload?.(input) ?? { ok: true },
    },
  });
  await waitFor(() => expect(page.callTool).toHaveBeenCalledWith("people.me", {}, expect.anything()));
  return page;
}

beforeEach(() => localStorage.clear());

/** The computer's part of the stats widget: the open space's VM below it has CPU and Disk meters of its own. */
const host = () => {
  const node = document
    .querySelector<HTMLElement>('[data-sidebar-widget="vitals"]')
    ?.querySelector<HTMLElement>('[role="group"][aria-label="Computer"]');
  return node ? within(node) : within(document.createElement("div"));
};
/** The whole stats widget, the computer and the VM together. */
const stats = () =>
  within(document.querySelector<HTMLElement>('[data-sidebar-widget="vitals"]') ?? document.body);
const hostMeter = (name: string) =>
  waitFor(() => host().getByRole("meter", { name: new RegExp(`^${name}:`) }), { timeout: 4000 });

describe("system widgets", () => {
  it("ignores the retired local-model widget in saved preferences", async () => {
    await show(withGpu);
    await hostMeter("CPU");
    expect(screen.queryByRole("region", { name: "Loaded models" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
    expect(screen.queryByRole("button", { name: "Drag Loaded models to reorder" })).not.toBeInTheDocument();
  });

  it("shows the host's CPU, memory, GPU, video memory and disk in the expanded sidebar", async () => {
    await show(withGpu);
    expect(await hostMeter("CPU")).toHaveAttribute("aria-valuenow", "42");
    expect(host().getByRole("meter", { name: /^Memory:/ })).toHaveAttribute("aria-valuenow", "75");
    expect(host().getByRole("meter", { name: /^GPU:/ })).toHaveAttribute("aria-valuenow", "73");
    expect(host().getByRole("meter", { name: /^Disk:/ })).toHaveAttribute("aria-valuenow", "20");
    // Each reading is labelled in words on its own line above its bar.
    expect(host().getByText("CPU", { selector: ".tp-wbar-caption" })).toBeInTheDocument();
    expect(
      host()
        .getByText(/Fixture Processor 9000/)
        .closest("p"),
    ).toHaveAttribute("title", expect.stringContaining("6.8"));
    await userEvent.click(stats().getByRole("button", { name: "Show Computer stats details" }));
    expect(stats().getByText("Fixture OS · 6.8")).toBeInTheDocument();
    expect(stats().getByText(/Fixture GPU 9000/)).toBeInTheDocument();
    await userEvent.click(stats().getByRole("button", { name: "Hide Computer stats details" }));
    expect(stats().queryByText("Fixture OS · 6.8")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Widgets" })).toBeInTheDocument();
  });

  it("hides the GPU rows when there is no GPU", async () => {
    await show(noGpu);
    await hostMeter("CPU");
    expect(screen.queryByText("GPU usage")).not.toBeInTheDocument();
    expect(screen.queryByRole("meter", { name: "VRAM" })).not.toBeInTheDocument();
  });

  it("draws no empty gauge for a GPU that cannot be measured", async () => {
    await show(unmeasurable);
    await hostMeter("CPU");
    expect(screen.queryByText("GPU usage")).not.toBeInTheDocument();
    expect(screen.queryByRole("meter", { name: "VRAM" })).not.toBeInTheDocument();
  });

  it("keeps the widget editor available when the server gives no readings", async () => {
    await show(new Error("nope"));
    expect(await screen.findByRole("button", { name: "Edit widgets" })).toBeInTheDocument();
  });

  it("draws the same readings as dots in the folded strip, GPU first and only what exists", async () => {
    await show(withGpu, { collapsed: true });
    // The card remounts when the signed-in person arrives, so the strip is looked up afresh.
    await screen.findByRole("img", { name: "CPU 42%" });
    const strip = screen.getByLabelText("Recent jobs, folded");
    for (const name of ["GPU 73%", "RAM 75%", "VRM 50%", "DSK 20%"])
      expect(within(strip).getByRole("img", { name })).toBeInTheDocument();
  });

  it("leaves the GPU dots out of the strip when there is no GPU", async () => {
    await show(noGpu, { collapsed: true });
    // The card remounts when the signed-in person arrives, so the strip is looked up afresh.
    await screen.findByRole("img", { name: "CPU 42%" });
    const strip = screen.getByLabelText("Recent jobs, folded");
    expect(within(strip).queryByRole("img", { name: /^GPU|^VRM/ })).not.toBeInTheDocument();
  });
});
