import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fieldNotes, labSpace, makeSpace, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { BaseImageUpdates } from "./BaseImageUpdates";
import { UpdatesAndAboutSection } from "./UpdatesAndAbout";

const behindSpace = (s: typeof marketing) => ({
  ...s,
  imageVersion: "base-2026.10.1",
  latestImageVersion: "base-2026.10.3",
});
const current = (s: typeof marketing) => ({
  ...s,
  imageVersion: "base-2026.10.3",
  latestImageVersion: "base-2026.10.3",
});
const reports = makeSpace({ id: "spc_reports", name: "Reports", icon: "R" });
const archive = makeSpace({ id: "spc_archive", name: "Archive", icon: "A" });
const admin = { id: "per_admin", role: "admin" as const };

const machine = (baseImage: Record<string, unknown> = {}) => ({
  baseImage: {
    current: "base-2026.10.3",
    kept: ["base-2026.10.3"],
    available: null,
    downloadUnavailable: null,
    download: { state: "idle", version: null, receivedBytes: 0, totalBytes: null, error: null },
    ...baseImage,
  },
});

const base = {
  "jobs.list": (_: unknown, ctx: { space?: string }) => ({
    items:
      ctx.space === "spc_marketing"
        ? [
            { id: "job_1", status: "running" },
            { id: "job_2", status: "idle" },
          ]
        : [],
    next: null,
  }),
};

describe("base images on Updates", () => {
  it("offers the newer published image with Download and shows its progress", async () => {
    let download = {
      state: "idle",
      version: null as string | null,
      receivedBytes: 0,
      totalBytes: null as number | null,
      error: null,
    };
    let starts = 0;
    renderPage(<BaseImageUpdates />, {
      me: admin,
      tools: {
        ...base,
        "spaces.list": () => ({ items: [], next: null }),
        "machine.get": () => machine({ available: "base-2026.11.1", download }),
        "baseImage.download": () => {
          starts += 1;
          download = {
            state: "downloading",
            version: "base-2026.11.1",
            receivedBytes: 50 * 1024 * 1024,
            totalBytes: 200 * 1024 * 1024,
            error: null,
          };
          return download;
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("Base image base-2026.11.1 is available")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Download base-2026.11.1" }));
    expect(await screen.findByRole("meter", { name: "Base image download" })).toHaveAttribute(
      "aria-valuenow",
      String(50 * 1024 * 1024),
    );
    expect(screen.getByText("52.4 MB of 210 MB downloaded.")).toBeInTheDocument();
    expect(starts).toBe(1);
    expect(screen.queryByRole("button", { name: /^Download/ })).not.toBeInTheDocument();
  });

  it("says how to import the file when downloading is unavailable", async () => {
    renderPage(<BaseImageUpdates />, {
      me: admin,
      tools: {
        ...base,
        "spaces.list": () => ({ items: [], next: null }),
        "machine.get": () =>
          machine({
            downloadUnavailable:
              "Air-gapped mode makes no outside calls. Copy the base image file to <data>/images/ instead.",
          }),
      },
    });
    expect(await screen.findByText(/Copy the base image file/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Download/ })).not.toBeInTheDocument();
  });

  it("lists spaces behind with Update, sums up the rest, and updates one", async () => {
    const calls: string[] = [];
    renderPage(<BaseImageUpdates />, {
      me: admin,
      tools: {
        ...base,
        "machine.get": () => machine(),
        "spaces.list": () => ({
          items: [behindSpace(marketing), current(fieldNotes), current(reports), current(archive)],
          next: null,
        }),
        "space.image.update": (_: unknown, ctx: { space?: string }) => {
          calls.push(ctx.space ?? "");
          return { imageVersion: "base-2026.10.3", previous: "base-2026.10.1", rolledBack: false };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("base-2026.10.1 → base-2026.10.3")).toBeInTheDocument();
    expect(await screen.findByText(/1 job running/)).toBeInTheDocument();
    expect(screen.getByText("3 spaces are on the newest image.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Update all/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Update Marketing" }));
    expect(await screen.findByText("Updated to base-2026.10.3")).toBeInTheDocument();
    expect(calls).toEqual(["spc_marketing"]);
  });

  it("confirms Update all once, updates each space in turn and shows a rolled-back row", async () => {
    const order: string[] = [];
    renderPage(<BaseImageUpdates />, {
      me: admin,
      tools: {
        ...base,
        "machine.get": () => machine(),
        "spaces.list": () => ({
          items: [behindSpace(marketing), behindSpace(fieldNotes), behindSpace(reports)],
          next: null,
        }),
        "space.image.update": (_: unknown, ctx: { space?: string }) => {
          order.push(ctx.space ?? "");
          if (ctx.space === "spc_fieldnotes")
            return { imageVersion: "base-2026.10.1", previous: "base-2026.10.3", rolledBack: true };
          if (ctx.space === "spc_reports") return new Error("The VM would not stop.");
          return { imageVersion: "base-2026.10.3", previous: "base-2026.10.1", rolledBack: false };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Update all (3)" }));
    const dialog = await screen.findByRole("dialog");
    expect(order).toEqual([]);
    expect(within(dialog).getByText("Marketing")).toBeInTheDocument();
    expect(await within(dialog).findByText("1 job running")).toBeInTheDocument();
    expect(within(dialog).getAllByText("no jobs running")).toHaveLength(2);
    await user.click(within(dialog).getByRole("button", { name: "Update 3 spaces" }));
    await waitFor(() => expect(order).toEqual(["spc_marketing", "spc_fieldnotes", "spc_reports"]));
    expect(await screen.findByText("Updated to base-2026.10.3")).toBeInTheDocument();
    expect(
      await screen.findByText(/Rolled back to base-2026.10.1: the new image didn't boot/),
    ).toBeInTheDocument();
    expect(await screen.findByText(/Not updated: The VM would not stop/)).toBeInTheDocument();
  });

  it("holds Update all and says it is checking until every space's jobs are read", async () => {
    let release: (value: unknown) => void = () => {};
    renderPage(<BaseImageUpdates />, {
      me: admin,
      tools: {
        "jobs.list": (_: unknown, ctx: { space?: string }) =>
          ctx.space === "spc_marketing"
            ? new Promise((resolve) => {
                release = resolve;
              })
            : { items: [], next: null },
        "machine.get": () => machine(),
        "spaces.list": () => ({ items: [behindSpace(marketing), behindSpace(fieldNotes)], next: null }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Update all (2)" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/Checking for running jobs/)).toBeInTheDocument();
    expect(within(dialog).queryByText("No jobs are running.")).not.toBeInTheDocument();
    expect(within(dialog).getByText("checking jobs…")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Update 2 spaces" })).toBeDisabled();
    release({ items: [{ id: "job_1", status: "running" }], next: null });
    expect(await within(dialog).findByText(/1 job is running/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Update 2 spaces" })).toBeEnabled();
  });

  it("does not claim no jobs are running when a space's jobs could not be read", async () => {
    renderPage(<BaseImageUpdates />, {
      me: admin,
      tools: {
        "jobs.list": (_: unknown, ctx: { space?: string }) =>
          ctx.space === "spc_marketing" ? new Error("The space is asleep.") : { items: [], next: null },
        "machine.get": () => machine(),
        "spaces.list": () => ({ items: [behindSpace(marketing), behindSpace(fieldNotes)], next: null }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Update all (2)" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(/Couldn't check every space for running jobs/),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText("No jobs are running.")).not.toBeInTheDocument();
    expect(within(dialog).getByText("couldn't check jobs")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Update 2 spaces" })).toBeEnabled();
  });

  it("gives no buttons for a space the person may not update", async () => {
    renderPage(<BaseImageUpdates />, {
      me: { id: "per_member", role: "member" },
      tools: {
        ...base,
        "machine.get": () => machine(),
        "spaces.list": () => ({ items: [behindSpace({ ...marketing, role: "member" })], next: null }),
      },
    });
    expect(await screen.findByText("base-2026.10.1 → base-2026.10.3")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Update/ })).not.toBeInTheDocument();
  });

  it("is hidden on the Updates page for members", async () => {
    renderPage(<UpdatesAndAboutSection />, {
      me: { id: "per_member", role: "member" },
      space: labSpace,
      tools: {},
    });
    await screen.findByText("Third-party notices");
    expect(screen.queryByText("Base images")).not.toBeInTheDocument();
  });
});
