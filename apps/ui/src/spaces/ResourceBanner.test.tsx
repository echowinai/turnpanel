import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SpaceRuntimeEvent } from "@turnpanel/api";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { marketing } from "../testing/fixtures";
import { newOomKills, ResourceBanner, resourceWarnings } from "./ResourceBanner";

type Metrics = NonNullable<SpaceRuntimeEvent["metrics"]>;
const state = vi.hoisted(() => ({ metrics: undefined as Metrics | undefined, admin: true }));
vi.mock("./vm", () => ({ useVmLive: () => ({ status: "running", metrics: state.metrics }) }));
vi.mock("../api/capabilities", () => ({ useCan: () => () => state.admin }));
vi.mock("../auth/session", () => ({ useSession: () => ({ data: { id: "usr_sam" } }) }));

const reading = (memoryPct: number, diskPct = 25, workPct?: number): Metrics => ({
  cpuPercent: 10,
  memoryUsedMiB: (1024 * memoryPct) / 100,
  memoryTotalMiB: 1024,
  diskUsedGiB: (20 * diskPct) / 100,
  diskTotalGiB: 20,
  ...(workPct !== undefined ? { workDisk: { used: workPct * 1024 ** 3, total: 100 * 1024 ** 3 } } : {}),
});

describe("resourceWarnings", () => {
  it("warns from 90%, gets critical at 95% for memory and 97% for a disk", () => {
    expect(resourceWarnings(reading(89, 89, 89), new Set())).toEqual([]);
    expect(resourceWarnings(reading(90), new Set()).map((w) => [w.resource, w.level])).toEqual([
      ["memory", "low"],
    ]);
    expect(resourceWarnings(reading(95, 96, 97), new Set()).map((w) => [w.resource, w.level])).toEqual([
      ["memory", "critical"],
      ["disk", "low"],
      ["work", "critical"],
    ]);
  });

  it("keeps a warning that is showing until use falls 5 points below the line", () => {
    const showing = new Set(["memory" as const]);
    expect(resourceWarnings(reading(86), showing)).toHaveLength(1);
    expect(resourceWarnings(reading(84), showing)).toEqual([]);
    expect(resourceWarnings(reading(86), new Set())).toEqual([]);
  });

  it("says nothing without a reading or a size", () => {
    expect(resourceWarnings(undefined, new Set())).toEqual([]);
    expect(resourceWarnings({ ...reading(99), memoryTotalMiB: 0 }, new Set())).toEqual([]);
  });
});

describe("newOomKills", () => {
  it("counts the kills since the ones seen, and all of them after the space started again", () => {
    expect(newOomKills(undefined, 0)).toBe(0);
    expect(newOomKills(0, 0)).toBe(0);
    expect(newOomKills(3, 1)).toBe(2);
    expect(newOomKills(3, 3)).toBe(0);
    // Seen 5 before a restart; the new boot's count starts again from 0.
    expect(newOomKills(1, 5)).toBe(1);
  });
});

describe("ResourceBanner", () => {
  const space = { ...marketing, kind: "regular" as const, sandbox: "vm" as const };
  const show = () =>
    render(
      <MemoryRouter>
        <ResourceBanner space={space} />
      </MemoryRouter>,
    );
  beforeEach(() => {
    state.metrics = reading(50);
    state.admin = true;
    window.localStorage.clear();
  });

  it("ignores a legacy container size and warns only for a full shared disk", () => {
    const banner = () => (
      <MemoryRouter>
        <ResourceBanner space={{ ...space, sandbox: "container" }} />
      </MemoryRouter>
    );
    state.metrics = reading(50, 130);
    const view = render(banner());
    expect(view.container).toBeEmptyDOMElement();
    state.metrics = { ...reading(50, 70), containerDiskBytes: 229e9 };
    view.rerender(banner());
    expect(view.container).toBeEmptyDOMElement();
    state.metrics = { ...reading(50, 98), containerDiskBytes: 1 };
    view.rerender(banner());
    expect(screen.getByRole("alert")).toHaveTextContent("Shared disk is nearly full");
    expect(screen.queryByRole("link", { name: "Change resources" })).not.toBeInTheDocument();
  });

  it("says nothing while there is room", () => {
    const view = show();
    expect(view.container).toBeEmptyDOMElement();
  });

  it("says memory is running low, what happens when it runs out, and where to give the space more", () => {
    state.metrics = reading(92);
    show();
    expect(screen.getByRole("status")).toHaveTextContent(/Memory is running low \(.* of .* in use\)/);
    expect(screen.getByRole("status")).toHaveTextContent(/stops the largest program, often a job's agent/);
    expect(screen.getByRole("link", { name: "Change resources" })).toHaveAttribute(
      "href",
      `/spaces/${space.id}/settings/runtime`,
    );
  });

  it("alerts when a disk is nearly full, and points a member without the right at an admin", () => {
    state.metrics = reading(50, 98);
    state.admin = false;
    show();
    expect(screen.getByRole("alert")).toHaveTextContent(/Disk is nearly full/);
    expect(screen.getByRole("alert")).toHaveTextContent(/ask a space admin for a bigger disk/);
    expect(screen.queryByRole("link", { name: "Change resources" })).not.toBeInTheDocument();
  });

  it("says when the kernel stopped programs for memory, until dismissed, and again when it stops more", async () => {
    state.metrics = { ...reading(60), oomKills: 1 };
    const view = show();
    expect(screen.getByRole("alert")).toHaveTextContent(/The space ran out of memory/);
    expect(screen.getByRole("alert")).toHaveTextContent(/The VM stopped a program to free memory/);
    expect(screen.getByRole("alert")).toHaveTextContent(/send it a message to continue/);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // Remembered in this browser: a reload doesn't bring it back.
    view.unmount();
    const reloaded = show();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    reloaded.unmount();
    state.metrics = { ...reading(60), oomKills: 3 };
    show();
    expect(screen.getByRole("alert")).toHaveTextContent(/stopped 2 programs/);
  });

  it("says nothing about kills when the agent counts none, or doesn't count", () => {
    state.metrics = { ...reading(60), oomKills: 0 };
    expect(show().container).toBeEmptyDOMElement();
  });

  it("stays dismissed while low, and comes back once it gets critical", async () => {
    state.metrics = reading(91);
    const view = show();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    state.metrics = reading(96);
    act(() =>
      view.rerender(
        <MemoryRouter>
          <ResourceBanner space={space} />
        </MemoryRouter>,
      ),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/Memory is nearly full/);
  });
});
