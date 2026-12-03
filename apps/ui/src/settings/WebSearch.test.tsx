import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import type { ToolOutput } from "../api/tools";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { WebSearchSettings } from "./WebSearch";

const disconnected: ToolOutput<"web.settings.get"> = {
  effective: { provider: "none", source: "workspace" },
  workspace: { provider: "turnpanel", hasCredential: false, allowedSpaces: "all" },
  space: null,
  turnpanel: { available: false, reason: "not_connected" },
  providers: [
    { id: "turnpanel", label: "TurnPanel", needsCredential: false },
    { id: "byok:brave", label: "Brave Search", needsCredential: true },
    { id: "none", label: "None", needsCredential: false },
  ],
};

function show(connected = false, reason = "not_connected") {
  let data: ToolOutput<"web.settings.get"> = connected
    ? {
        ...disconnected,
        effective: { provider: "turnpanel", source: "workspace" },
        turnpanel: { available: true, reason: "" },
      }
    : { ...disconnected, turnpanel: { available: false, reason } };
  return renderPage(<WebSearchSettings />, {
    space: { ...marketing, role: "admin" },
    tools: {
      "web.settings.get": () => data,
      "machine.get": () => ({}),
      "spaces.list": () => ({ items: [] }),
      "account.get": () => ({ addon: { available: true } }),
      "account.connect": () => ({
        status: "pending",
        attemptId: "attempt",
        interval: 60,
        userCode: "TEST",
        verificationUri: "https://account.example.org",
        expiresIn: 600,
      }),
      "web.settings.set": (input) => {
        data = {
          ...data,
          space: { ...(input as object), hasCredential: false },
        } as ToolOutput<"web.settings.get">;
        return data;
      },
    },
  });
}

describe("web search settings", () => {
  it("explains disconnected fallback and starts account connection", async () => {
    const { callTool } = show();
    expect(await screen.findByText(/In use: Harness built-in/)).toBeInTheDocument();
    expect(screen.getByText(/TurnPanel search isn't connected/)).toHaveTextContent("No API key needed");
    expect(screen.queryByText(/In use: None/)).toBeNull();
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Connect a TurnPanel account" }));
    await waitFor(() => expect(callTool).toHaveBeenCalledWith("account.connect", { action: "start" }, {}));
  });

  it.each([
    ["air_gap", "External search is off in air-gapped mode."],
    ["addon_missing", "This needs the TurnPanel add-on"],
    ["unreachable", "The account service can't be reached"],
  ])("explains %s without offering an ineffective sign-in", async (reason, words) => {
    show(false, reason);
    await screen.findByRole("radiogroup", { name: "Search choice" });
    expect(
      screen.getAllByText((_, element) => element?.textContent?.includes(words) === true).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Connect a TurnPanel account" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
  });

  it("shows connected enhanced search without contradictory copy", async () => {
    show(true);
    expect(await screen.findByText("In use: TurnPanel search. No key needed.")).toBeInTheDocument();
    expect(screen.queryByText(/TurnPanel search isn't connected/)).toBeNull();
    expect(screen.getByRole("button", { name: "Search" })).toBeInTheDocument();
  });

  it("reveals credentials only for an optional provider and makes changed Save enabled", async () => {
    show();
    const user = userEvent.setup();
    const groups = await screen.findAllByRole("radiogroup", { name: "Search choice" });
    await user.click(within(groups[0] as HTMLElement).getByRole("radio", { name: /Your own provider/ }));
    expect(screen.getByLabelText("API key")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
    await user.click(within(groups[0] as HTMLElement).getByRole("radio", { name: /Harness built-in/ }));
    expect(screen.queryByLabelText("API key")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Saved" })[0]).toBeDisabled());
  });
});

const space = { ...marketing, role: "admin" as const };

const settings = {
  effective: { provider: "byok:brave", source: "space" },
  space: { provider: "byok:brave", hasCredential: true },
  workspace: { provider: "none", hasCredential: false, allowedSpaces: "all" },
  turnpanel: { available: false, reason: "not_configured" },
  providers: [
    { id: "turnpanel", label: "TurnPanel", needsCredential: false },
    { id: "byok:brave", label: "Brave Search", needsCredential: true },
    { id: "none", label: "None", needsCredential: false },
  ],
};

describe("web provider testing and organization settings", () => {
  it("says a key is saved and runs a test search with the provider in use", async () => {
    const calls: unknown[] = [];
    renderPage(<WebSearchSettings />, {
      space,
      tools: {
        "web.settings.get": () => settings,
        "web.search": (input) => {
          calls.push(input);
          return {
            provider: "byok:brave",
            results: [{ title: "Example Domain", url: "https://example.org/", snippet: "An example." }],
          };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("One is saved. Enter a new one to replace it.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("Example Domain")).toBeInTheDocument();
    expect(screen.getByText("1 result from byok:brave.")).toBeInTheDocument();
    expect(calls).toEqual([{ query: "example.org", recency: "any", max: 3 }]);
  });

  it("shows the provider's refusal when the test search fails", async () => {
    renderPage(<WebSearchSettings />, {
      space,
      tools: {
        "web.settings.get": () => settings,
        "web.search": () => new ApiError("unavailable", "Brave Search refused the key."),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Search" }));
    expect(await screen.findByText("Brave Search refused the key.")).toBeInTheDocument();
  });

  it("lets an organization admin choose the organization provider and save it", async () => {
    const calls: unknown[] = [];
    renderPage(<WebSearchSettings />, {
      space,
      tools: {
        "web.settings.get": () => settings,
        "spaces.list": () => ({ items: [space] }),
        "web.defaults.set": (input) => {
          calls.push(input);
          return {};
        },
      },
    });
    const user = userEvent.setup();
    await screen.findByText("Organization default");
    await waitFor(() => expect(screen.getAllByRole("radiogroup", { name: "Search choice" })).toHaveLength(2));
    const groups = await screen.findAllByRole("radiogroup", { name: "Search choice" });
    await user.click(within(groups.at(-1) as HTMLElement).getByRole("radio", { name: /Your own provider/ }));
    const save = screen.getAllByRole("button", { name: "Save changes" }).at(-1) as HTMLElement;
    expect(save).toBeEnabled();
    await user.type(
      screen.getByLabelText("API key", { selector: "#web-default-credential" }),
      "brave-test-key",
    );
    await user.click(save);
    await waitFor(() =>
      expect(calls).toEqual([{ provider: "byok:brave", allowedSpaces: "all", credential: "brave-test-key" }]),
    );
  });
});
