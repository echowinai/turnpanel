import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearToasts, Toaster } from "../design/toast";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { DangerSettings } from "./PlacementDanger";

const space = { ...marketing, role: "admin" as const };

describe("deleting a space", () => {
  afterEach(clearToasts);
  it("asks what would be lost, then needs the name typed before it deletes", async () => {
    const calls: unknown[] = [];
    renderPage(<DangerSettings />, {
      space,
      tools: {
        "jobs.list": () => ({ items: [], next: null }),
        "spaces.delete": (input) => {
          calls.push(input);
          return (input as { confirmationToken?: string }).confirmationToken
            ? { deleted: true, confirmationToken: null, willDelete: "" }
            : {
                deleted: false,
                confirmationToken: "1.sig",
                willDelete: "Everything in Marketing. Nothing can be recovered afterwards.",
              };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Delete space" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Continue" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/Nothing can be recovered/)).toBeInTheDocument();
    // Typing the wrong name doesn't delete.
    await user.type(within(dialog).getByLabelText(/Type Marketing to confirm/), "Marketin");
    await user.click(within(dialog).getByRole("button", { name: "Delete for good" }));
    expect(calls).toEqual([{}]);
    await user.type(within(dialog).getByLabelText(/Type Marketing to confirm/), "g");
    await user.click(within(dialog).getByRole("button", { name: "Delete for good" }));
    await waitFor(() => expect(calls).toEqual([{}, { confirmationToken: "1.sig" }]));
  });

  it("reports leftover runtime files and retries after the space is gone", async () => {
    const cleanup = {
      nodeId: "node_example",
      sandbox: "vm",
      token: "receipt",
      warnings: [
        "Couldn't clean up the space's VM (/srv/example/spaces/example). The resource is still in use.",
      ],
    };
    const retry = vi.fn(() => ({ warnings: [] }));
    renderPage(
      <>
        <DangerSettings />
        <Toaster />
      </>,
      {
        space,
        tools: {
          "jobs.list": () => ({ items: [], next: null }),
          "spaces.delete": (input) =>
            (input as { confirmationToken?: string }).confirmationToken
              ? { deleted: true, confirmationToken: null, willDelete: "", cleanup }
              : { deleted: false, confirmationToken: "token", willDelete: "All space data" },
          "spaces.retryCleanup": retry,
        },
      },
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Delete space" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Continue" }));
    await user.type(await dialog.findByLabelText(/Type Marketing to confirm/), space.name);
    await user.click(dialog.getByRole("button", { name: "Delete for good" }));
    const warning = within(await screen.findByRole("alert"));
    expect(warning.getByText("Marketing was deleted. Some clean-up is still needed.")).toBeInTheDocument();
    expect(warning.getByText(cleanup.warnings[0] as string)).toBeInTheDocument();
    await user.click(warning.getByRole("button", { name: "Retry clean-up" }));
    expect(retry).toHaveBeenCalledWith(
      { spaceId: space.id, nodeId: cleanup.nodeId, sandbox: "vm", token: cleanup.token },
      {},
    );
    expect(await screen.findByText("Space clean-up complete")).toBeInTheDocument();
  });

  it("hides the button from people who aren't space admins", async () => {
    renderPage(<DangerSettings />, {
      space: { ...marketing, role: "member" },
      me: { id: "usr_priya", role: "member" },
      tools: { "jobs.list": () => ({ items: [], next: null }) },
    });
    expect(await screen.findByText("Only a space admin can delete a space.")).toBeInTheDocument();
  });
});
