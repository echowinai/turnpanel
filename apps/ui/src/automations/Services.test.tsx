import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { serviceTools } from "@turnpanel/api";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { DirectorServiceReviews } from "../director/DirectorServiceReviews";
import { marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { AutomationsPage } from "./AutomationsPage";
import { ServiceDetail } from "./ServiceDetail";
import { draftOfService, serviceChanges, uptimeWords } from "./service-words";

const definition = serviceTools.serviceDefinition.parse({
  name: "site",
  command: "npm start",
  port: 3000,
  env: { NODE_ENV: "production" },
  runAs: "sam",
});

const service = (over: Partial<serviceTools.ServiceView> = {}): serviceTools.ServiceView => ({
  id: "svc_1",
  name: "site",
  description: null,
  status: "running",
  statusReason: null,
  desired: "running",
  health: null,
  pid: 4242,
  startedAt: "2026-11-20T09:00:00.000Z",
  uptimeSeconds: 3720,
  restartCount: 2,
  retriesInARow: 0,
  nextRestartAt: null,
  lastExitCode: 1,
  lastExitSignal: null,
  lastExitAt: "2026-11-20T08:59:00.000Z",
  port: 3000,
  previewPath: "/spaces/spc_marketing/ports/3000/",
  user: "m-sam",
  runAs: "sam",
  authorization: { state: "space", personId: null, revision: "0".repeat(64) },
  createdBy: { type: "job", id: "job_7", personId: "usr_sam", name: "Set up the site" },
  createdAt: "2026-11-20T08:00:00.000Z",
  updatedBy: null,
  updatedAt: "2026-11-20T08:00:00.000Z",
  definition,
  ...over,
});

describe("service settings", () => {
  it("sends only what changed, so saving untouched settings changes nothing", () => {
    const draft = draftOfService(definition);
    expect(serviceChanges(definition, draft)).toEqual({});
    expect(
      serviceChanges(definition, {
        ...draft,
        policy: "always",
        env: "NODE_ENV=production\nTOKEN=$\u007bAPI_TOKEN}",
      }),
    ).toEqual({
      restart: { ...definition.restart, policy: "always" },
      env: { NODE_ENV: "production", TOKEN: "$\u007bAPI_TOKEN}" },
    });
    expect(serviceChanges(definition, { ...draft, port: "", memoryMiB: "512" })).toEqual({
      port: null,
      limits: { memoryMiB: 512 },
    });
  });

  it("says uptime in a few characters", () => {
    expect([42, 180, 3720, 93_600].map(uptimeWords)).toEqual(["42s", "3m", "1h 2m", "1d 2h"]);
  });
});

describe("services under Automations", () => {
  it("lists each service with its state, uptime, restarts and port, and stops one from its menu", async () => {
    const { callTool } = renderPage(<AutomationsPage />, {
      path: "/?view=services",
      tools: {
        "automations.list": () => ({ items: [] }),
        "services.list": () => ({ items: [service()] }),
        "services.stop": () => ({ service: service({ status: "stopped" }) }),
      },
    });
    const row = (await screen.findByText("site")).closest("li") as HTMLElement;
    expect(within(row).getByText("Running")).toBeInTheDocument();
    expect(within(row).getByText("Up 1h 2m, 2 restarts")).toBeInTheDocument();
    expect(within(row).getByText("npm start · port 3000")).toBeInTheDocument();
    await userEvent.pointer({ keys: "[MouseRight]", target: row });
    await userEvent.click(await screen.findByRole("menuitem", { name: "Stop" }));
    expect(callTool).toHaveBeenCalledWith("services.stop", { id: "svc_1" }, expect.anything());
  });

  it("opens a service with who made it, its logs and settings, and saves an edit", async () => {
    const { callTool } = renderPage(<ServiceDetail />, {
      tools: {
        "services.get": () => ({ service: service(), logs: [] }),
        "services.list": () => ({ items: [service()] }),
        "services.logs": () => ({
          lines: [
            { at: "2026-11-20T09:00:00.000Z", stream: "system", text: "Started (PID 4242)." },
            { at: "2026-11-20T09:00:01.000Z", stream: "stdout", text: "listening on 3000" },
          ],
          truncated: false,
        }),
        "services.update": () => ({ service: service(), restarted: true }),
      },
      routes: [
        {
          element: <Outlet context={marketing} />,
          children: [
            { path: "/spaces/:spaceId/automations/services/:serviceId", element: <ServiceDetail /> },
          ],
        },
      ],
      path: "/spaces/spc_marketing/automations/services/svc_1",
    });
    expect(await screen.findByRole("heading", { name: "site" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set up the site" })).toHaveAttribute(
      "href",
      "/spaces/spc_marketing/jobs/job_7",
    );
    const log = await screen.findByRole("log", { name: "site logs" });
    expect(within(log).getByText("listening on 3000")).toBeInTheDocument();
    const command = screen.getByRole("textbox", { name: /Command/ });
    await userEvent.clear(command);
    await userEvent.type(command, "npm run serve");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(callTool).toHaveBeenCalledWith(
      "services.update",
      { id: "svc_1", changes: { command: "npm run serve" } },
      expect.anything(),
    );
    expect(await screen.findByText("Saved, and restarted so the change takes effect.")).toBeInTheDocument();
  });

  it.each([true, false])("only offers the exact update inline in Director (current %s)", async (current) => {
    const prefix = `npm ${"--silent ".repeat(20)}`;
    const proposalId = "04d51f98-0b5d-4c86-aa87-2ca4de879fc9";
    const reviews = [{ serviceId: "svc_1", spaceId: marketing.id, proposalId }];
    const { callTool } = renderPage(<DirectorServiceReviews reviews={reviews} />, {
      tools: {
        "services.get": () => ({
          service: service({ definition: { ...definition, command: `${prefix}start` } }),
          logs: [],
          pendingUpdate: {
            id: current ? proposalId : "04d51f98-0b5d-4c86-aa87-2ca4de879fc8",
            by: { type: "director", id: "job_director", name: null, personId: sam.id },
            proposedAt: "2026-11-20T09:00:00.000Z",
            requiresRestart: true,
            definition: { ...definition, command: `${prefix}run serve` },
          },
        }),
        "services.reviewUpdate": () => ({ service: service(), restarted: false }),
      },
    });
    if (!current) {
      await waitFor(() =>
        expect(screen.getByRole("region", { name: "Service approvals" })).toBeEmptyDOMElement(),
      );
      expect(callTool).toHaveBeenCalledWith("services.get", { id: "svc_1", lines: 0 }, expect.anything());
      return;
    }
    expect(await screen.findByText(/Startup command/)).toBeVisible();
    expect(screen.queryByText("Proposed")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByText(/Full values/).closest("details")).not.toHaveAttribute("open");
    expect(screen.getAllByText("run serve", { selector: "mark" })[0]).toBeVisible();
    await userEvent.click(screen.getByText(/Full values/));
    expect(screen.getByRole("dialog")).toHaveTextContent(`${prefix}run serve`);
    await userEvent.click(screen.getByRole("button", { name: "Reject update" }));
    expect(callTool).toHaveBeenCalledWith(
      "services.reviewUpdate",
      { id: "svc_1", proposalId, approve: false },
      expect.anything(),
    );
  });

  it("reviews the exact proposed update alongside the active settings", async () => {
    const proposalId = "04d51f98-0b5d-4c86-aa87-2ca4de879fc9";
    const { callTool } = renderPage(<ServiceDetail />, {
      tools: {
        "services.get": () => ({
          service: service({
            authorization: { state: "member", personId: sam.id, revision: "a".repeat(64) },
          }),
          logs: [],
          pendingUpdate: {
            id: proposalId,
            by: { type: "director", id: "job_director", name: null, personId: sam.id },
            proposedAt: "2026-11-20T09:00:00.000Z",
            requiresRestart: true,
            definition: { ...definition, command: "npm run serve" },
          },
        }),
        "services.logs": () => ({ lines: [], truncated: false }),
        "services.reviewUpdate": () => ({ service: service(), restarted: true }),
      },
      routes: [
        {
          element: <Outlet context={marketing} />,
          children: [
            { path: "/spaces/:spaceId/automations/services/:serviceId", element: <ServiceDetail /> },
          ],
        },
      ],
      path: `/spaces/spc_marketing/automations/services/svc_1?proposal=${proposalId}`,
    });
    expect((await screen.findByRole("region", { name: "Update site?" })).parentElement).toHaveFocus();
    expect((await screen.findByText("Current")).parentElement).toHaveTextContent('"npm start"');
    expect(screen.getByText("Proposed").parentElement).toHaveTextContent('"npm run serve"');
    expect(screen.getByRole("button", { name: "Reject update" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Approve and restart" }));
    expect(callTool).toHaveBeenCalledWith(
      "services.reviewUpdate",
      { id: "svc_1", proposalId, approve: true },
      expect.anything(),
    );
  });

  it("asks the assigned member to approve the reviewed service before it starts", async () => {
    const revision = "a".repeat(64);
    const draft = service({
      status: "stopped",
      authorization: { state: "pending", personId: sam.id, revision },
    });
    const authorized = service({ authorization: { state: "member", personId: sam.id, revision } });
    let current = draft;
    const { callTool } = renderPage(<ServiceDetail />, {
      tools: {
        "services.get": () => ({ service: current, logs: [] }),
        "services.logs": () => ({ lines: [], truncated: false }),
        "services.consent": () => {
          current = authorized;
          return { service: current };
        },
      },
      routes: [
        {
          element: <Outlet context={marketing} />,
          children: [
            { path: "/spaces/:spaceId/automations/services/:serviceId", element: <ServiceDetail /> },
          ],
        },
      ],
      path: `/spaces/spc_marketing/automations/services/svc_1?consent=${revision}`,
    });
    const allow = await screen.findByRole("button", { name: "Allow to run as me" });
    expect(allow.closest("[tabindex='-1']")).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    await userEvent.click(allow);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("npm start")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Allow to run as me" }));
    expect(callTool).toHaveBeenCalledWith(
      "services.consent",
      { id: "svc_1", grant: true, revision },
      expect.anything(),
    );
    expect(
      await screen.findByRole("button", { name: "Withdraw authorization and stop" }),
    ).toBeInTheDocument();
  });

  it("says why a failed service stopped restarting and offers to start it", async () => {
    const { callTool } = renderPage(<ServiceDetail />, {
      tools: {
        "services.get": () => ({
          service: service({
            status: "failed",
            statusReason: "It exited with code 1. It was restarted 5 times in a row without staying up.",
            pid: null,
            uptimeSeconds: null,
          }),
          logs: [],
        }),
        "services.logs": () => ({ lines: [], truncated: false }),
        "services.start": () => ({ service: service() }),
      },
      routes: [
        {
          element: <Outlet context={marketing} />,
          children: [
            { path: "/spaces/:spaceId/automations/services/:serviceId", element: <ServiceDetail /> },
          ],
        },
      ],
      path: "/spaces/spc_marketing/automations/services/svc_1",
    });
    expect(await screen.findByText("It stopped restarting")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(callTool).toHaveBeenCalledWith("services.start", { id: "svc_1" }, expect.anything());
  });
});
