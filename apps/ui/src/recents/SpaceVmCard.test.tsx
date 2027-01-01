import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SpaceRuntimeEvent } from "@turnpanel/api";
import { MemoryRouter } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { marketing } from "../testing/fixtures";
import type { Vitals } from "./vitals";
import { StatsCard } from "./Widgets";

const state = vi.hoisted(() => ({ metrics: undefined as SpaceRuntimeEvent["metrics"] }));
vi.mock("../spaces/vm", () => ({
  useVmLive: () => ({ status: "running", metrics: state.metrics }),
  VM_DOT: { running: "ok" },
  VM_WORD: { running: "Running" },
}));
vi.mock("../api/capabilities", () => ({ useCan: () => () => true }));
vi.mock("../api/hooks", () => ({
  useTool: () => ({ data: { presets: [{ label: "Standard", vcpus: 2, memoryMiB: 2048, diskGiB: 20 }] } }),
}));
const specs = {
  processor: "Fixture CPU",
  architecture: "arm64",
  hostCores: 12,
  os: "Fixture Linux",
  kernel: "6.8",
  gpus: [],
};
const vitals = {
  cpu: { usagePct: 10, cores: 12 },
  ram: { usedBytes: 4 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
  disk: { usedBytes: 100 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 },
  specs,
} as unknown as Vitals;
beforeEach(() => {
  state.metrics = {
    cpuPercent: 25,
    cpuCores: 2,
    memoryUsedMiB: 1024,
    memoryTotalMiB: 2048,
    diskUsedGiB: 5,
    diskTotalGiB: 20,
    specs,
    workDisk: { used: 1024 ** 3, total: 10 * 1024 ** 3 },
  };
});

it.each(["container", "vm"] as const)(
  "shows the %s under the computer in one widget, without the computer's specs again",
  async (sandbox) => {
    const space = {
      ...marketing,
      sandbox,
      resources: { ...marketing.resources, vcpus: 2, memoryMiB: 2048, diskGiB: 20 },
      imageVersion: "base-fixture",
    };
    if (sandbox === "container" && state.metrics)
      state.metrics = { ...state.metrics, containerDiskBytes: 12e9 };
    const name = `${space.name} ${sandbox === "container" ? "container" : "VM"}`;
    const view = render(
      <MemoryRouter>
        <StatsCard vitals={vitals} space={space} />
      </MemoryRouter>,
    );
    expect(screen.getAllByRole("region")).toHaveLength(1);
    const vm = screen.getByRole("group", { name });
    expect(screen.getByRole("group", { name: "Computer" })).toHaveTextContent("Fixture CPU");
    expect(vm).not.toHaveTextContent("Fixture CPU");
    if (sandbox === "container") expect(vm).toHaveTextContent("16.1 GB free");
    expect(screen.getAllByText(/Fixture CPU/)).toHaveLength(1);
    expect(screen.getByRole("group", { name }).querySelector('[role="meter"]')).toHaveAccessibleName(
      /^CPU: 2 vCPU, 25%/,
    );
    await userEvent.click(screen.getByRole("button", { name: /Show .* details/ }));
    expect(screen.getAllByText(/Fixture CPU/)).toHaveLength(2);
    expect(screen.queryByText(/of 12 cores/)).not.toBeInTheDocument();
    expect(screen.getByText(/Standard/)).toBeInTheDocument();
    expect(screen.getByText("Base image base-fixture")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Change resources" })).toHaveAttribute(
      "href",
      `/spaces/${space.id}/settings/runtime`,
    );
    const cpu = vm.querySelector('[role="meter"]');
    if (!state.metrics) throw new Error("Missing fixture metrics");
    state.metrics = { ...state.metrics, cpuCores: 4, memoryTotalMiB: 4096 };
    view.rerender(
      <MemoryRouter>
        <StatsCard
          vitals={vitals}
          space={{ ...space, resources: { ...space.resources, vcpus: 4, memoryMiB: 4096 } }}
        />
      </MemoryRouter>,
    );
    const after = screen.getByRole("group", { name }).querySelector('[role="meter"]');
    expect(after).toBe(cpu);
    expect(after).toHaveAccessibleName(/^CPU: 4 vCPU/);
    expect(screen.getByText(/Custom/)).toBeInTheDocument();
  },
);

it("shows the VM when the computer has no readings", () => {
  render(
    <MemoryRouter>
      <StatsCard space={marketing} />
    </MemoryRouter>,
  );
  expect(screen.getByRole("group", { name: `${marketing.name} VM` })).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "Computer" })).not.toBeInTheDocument();
});

it("is left out with nothing to show", () => {
  const { container } = render(
    <MemoryRouter>
      <StatsCard />
    </MemoryRouter>,
  );
  expect(container).toBeEmptyDOMElement();
});
