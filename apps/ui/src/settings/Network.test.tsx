import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { labSpace, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { NetworkSettings } from "./Network";

const space = {
  ...marketing,
  role: "admin" as const,
  networkPolicy: { mode: "allow_list" as const, hosts: ["api.example.org"], extraPorts: [] },
};

describe("network policy", () => {
  it("says a local space has no egress proxy or policy instead of offering controls", async () => {
    renderPage(<NetworkSettings />, { space: { ...labSpace, homeNodeName: "studio-mac" }, tools: {} });
    expect(await screen.findByText("No network policy on the host")).toBeInTheDocument();
    expect(screen.getByText(/so there is no\s+egress proxy/)).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  });

  it("edits the allow-list as rows and saves it after confirming", async () => {
    const updated: unknown[] = [];
    renderPage(<NetworkSettings />, {
      space,
      tools: {
        "spaces.update": (input) => {
          updated.push(input);
          return space;
        },
        "audit.query": () => ({ items: [], next: null }),
      },
    });
    const user = userEvent.setup();
    expect(screen.getByText("api.example.org")).toBeInTheDocument();
    await user.type(await screen.findByLabelText(/^Add a host/), "https://bad");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByText(/without a scheme/)).toBeInTheDocument();
    await user.clear(screen.getByLabelText(/^Add a host/));
    await user.type(screen.getByLabelText(/^Add a host/), "cdn.example.org");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("button", { name: "Save policy" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Change policy" }),
    );
    await waitFor(() =>
      expect(updated).toEqual([
        {
          networkPolicy: {
            mode: "allow_list",
            hosts: ["api.example.org", "cdn.example.org"],
            extraPorts: [],
          },
        },
      ]),
    );
  });

  it("lists recent connections from the audit log", async () => {
    renderPage(<NetworkSettings />, {
      space,
      tools: {
        "audit.query": () => ({
          items: [
            {
              id: "e1",
              details: {
                connections: [
                  { time: new Date().toISOString(), host: "api.example.org", port: 443, outcome: "allowed" },
                  {
                    time: new Date().toISOString(),
                    host: "ads.example.net",
                    port: 443,
                    outcome: "blocked",
                    reason: "not_on_allow_list",
                  },
                ],
              },
            },
          ],
          next: null,
        }),
      },
    });
    expect(await screen.findByText("ads.example.net:443")).toBeInTheDocument();
    expect(screen.getByText("Blocked: not on allow list")).toBeInTheDocument();
  });

  it("adds several pasted hosts together and keeps Save off until something changes", async () => {
    renderPage(<NetworkSettings />, {
      space,
      tools: { "audit.query": () => ({ items: [], next: null }) },
    });
    const user = userEvent.setup();
    const save = await screen.findByRole("button", { name: "Save policy" });
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText(/^Add a host/), "a.example.org, b.example.org");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByText("a.example.org")).toBeInTheDocument();
    expect(screen.getByText("b.example.org")).toBeInTheDocument();
    expect(save).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("a.example.org")).not.toBeInTheDocument();
    expect(save).toBeDisabled();
  });

  it("stages a blocked host onto the allow-list from the connections list", async () => {
    renderPage(<NetworkSettings />, {
      space,
      tools: {
        "audit.query": () => ({
          items: [
            {
              id: "e1",
              details: {
                connections: [
                  {
                    time: new Date().toISOString(),
                    host: "ads.example.net",
                    port: 443,
                    outcome: "blocked",
                    reason: "not_on_allow_list",
                  },
                ],
              },
            },
          ],
          next: null,
        }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Allow" }));
    expect(screen.getAllByText("ads.example.net").length).toBeGreaterThan(0);
    expect(screen.getByText("Unsaved changes.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
  });
});
