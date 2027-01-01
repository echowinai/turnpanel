import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { renderPage, type ToolHandler } from "../testing/harness";
import { SetupContext, type SetupState } from "./context";
import { DonePage } from "./pages";
import { TelemetryChoice } from "./TelemetryChoice";

const settings = (
  telemetry: Partial<{ enabled: boolean; sending: boolean; reason: string | null }> = {},
  managed: { key: string; source: string }[] = [],
) => ({
  telemetry: { enabled: false, sending: false, reason: null, ...telemetry },
  managed,
  email: { configured: false },
  https: { mode: "off" },
});

const preview = (envelope: Partial<{ destination: string; accountLinked: boolean }> = {}) => ({
  events: [{ name: "workspace.harnesses", properties: { kinds: ["pi", "codex"] } }],
  onAction: [
    { name: "space.created", when: "A space is created", properties: {} },
    {
      name: "onboarding.step",
      when: "An admin finishes, skips or reopens a setup page",
      properties: { step: "the page", outcome: "done, skipped or reopened" },
    },
  ],
  envelope: {
    build: { version: "1.2.3", edition: "community", os: "linux", arch: "x64" },
    destination: "turnpanel",
    accountLinked: false,
    ...envelope,
  },
  neverSent: ["Secret values"],
});

const tools = (over: Record<string, ToolHandler> = {}, state = settings()): Record<string, ToolHandler> => ({
  "settings.get": () => state,
  "settings.telemetryPreview": () => preview(),
  ...over,
});

const choice = () => screen.findByRole("switch", { name: "Send product events" });
const writes = (page: { callTool: { mock: { calls: unknown[][] } } }) =>
  page.callTool.mock.calls.filter(([name]) => name === "settings.set");

describe("setup's telemetry choice", () => {
  it("starts off, says when things go, and changes nothing by being shown", async () => {
    const page = renderPage(<TelemetryChoice />, { tools: tools() });
    const toggle = await choice();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    expect(screen.getByText(/can take up to a day after you turn this on/)).toBeInTheDocument();
    expect(screen.getByText(/Off unless you turn it on/)).toBeInTheDocument();
    expect(screen.getByText(/Anonymous counts/)).toBeInTheDocument();
    expect(writes(page)).toHaveLength(0);
  });

  it("shows everything a batch can hold before it is turned on", async () => {
    const page = renderPage(<TelemetryChoice />, { tools: tools() });
    await choice();
    await userEvent.click(screen.getByRole("button", { name: "See what would be sent" }));
    expect(await screen.findByText(/workspace\.harnesses .*"codex"/)).toBeInTheDocument();
    expect(screen.getByText("space.created")).toBeInTheDocument();
    expect(screen.getByText("onboarding.step")).toBeInTheDocument();
    expect(screen.getByText(/A random id made once for this installation/)).toBeInTheDocument();
    expect(screen.getByText(/not linked to an account/)).toBeInTheDocument();
    expect(writes(page)).toHaveLength(0);
  });

  it("turns on only when the switch is used", async () => {
    const page = renderPage(<TelemetryChoice />, { tools: tools({ "settings.set": () => settings() }) });
    const toggle = await choice();
    await waitFor(() => expect(toggle).toBeEnabled());
    await userEvent.click(toggle);
    await waitFor(() => expect(writes(page)).toHaveLength(1));
    expect(writes(page)[0]?.[1]).toEqual({ telemetry: { enabled: true } });
  });

  it("keeps an earlier choice, and can turn it off", async () => {
    const on = settings({ enabled: true, sending: true });
    const page = renderPage(<TelemetryChoice />, { tools: tools({ "settings.set": () => on }, on) });
    const toggle = await choice();
    expect(toggle).toBeChecked();
    expect(writes(page)).toHaveLength(0);
    await userEvent.click(toggle);
    await waitFor(() => expect(writes(page)[0]?.[1]).toEqual({ telemetry: { enabled: false } }));
  });

  it.each([
    ["air-gapped mode", "Air-gapped mode keeps telemetry off."],
    ["DO_NOT_TRACK", "DO_NOT_TRACK is set on the server, so nothing is sent."],
  ])("can't be turned on under %s, and says why", async (_name, reason) => {
    renderPage(<TelemetryChoice />, { tools: tools({}, settings({ reason })) });
    expect(await choice()).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it("is read-only when the server's configuration manages it", async () => {
    renderPage(<TelemetryChoice />, {
      tools: tools({}, settings({}, [{ key: "telemetry", source: "env" }])),
    });
    expect(await choice()).toBeDisabled();
    expect(screen.getByText("Managed by the server's configuration")).toBeInTheDocument();
  });

  it("can't be turned on before it is known whether batches would be linked", async () => {
    renderPage(<TelemetryChoice />, {
      tools: tools({ "settings.telemetryPreview": () => new ApiError("unavailable", "Try again.") }),
    });
    expect(await choice()).toBeDisabled();
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again.");
  });

  it("says when batches would be linked to the account", async () => {
    renderPage(<TelemetryChoice />, {
      tools: tools({ "settings.telemetryPreview": () => preview({ accountLinked: true }) }),
    });
    expect(await screen.findByText(/Counts linked to your TurnPanel account/)).toBeInTheDocument();
    expect(screen.queryByText(/Anonymous counts/)).not.toBeInTheDocument();
  });

  it.each([
    ["none", "This build has no TurnPanel add-on, so nothing is sent."],
    ["collector", "Sent to the collector this server is configured with, not to TurnPanel."],
  ])("says where batches go when it isn't TurnPanel (%s)", async (destination, words) => {
    renderPage(<TelemetryChoice />, {
      tools: tools({ "settings.telemetryPreview": () => preview({ destination }) }),
    });
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it("isn't offered to someone who may not change settings", async () => {
    const page = renderPage(<TelemetryChoice />, {
      tools: tools({ "settings.get": () => new ApiError("forbidden", "Only admins can do that.") }),
    });
    await waitFor(() => expect(page.callTool).toHaveBeenCalledWith("settings.get", {}, expect.anything()));
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("is on setup's last page, and finishing leaves it as it was", async () => {
    const advanced: string[] = [];
    const state = {
      variant: "server",
      steps: [],
      me: null,
      firstSpace: null,
      advance: (from: string) => advanced.push(from),
      back: () => {},
    } as unknown as SetupState;
    const page = renderPage(
      <SetupContext.Provider value={state}>
        <DonePage />
      </SetupContext.Provider>,
      { tools: tools() },
    );
    expect(await choice()).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Open TurnPanel" }));
    expect(advanced).toEqual(["done"]);
    expect(writes(page)).toHaveLength(0);
  });
});
