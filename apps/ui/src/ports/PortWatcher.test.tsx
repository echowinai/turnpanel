import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { portTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { clearToasts, Toaster, toast } from "../design/toast";
import type { TauriGlobal } from "../shell/desktop";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { DesktopForwards, resetDesktopForwards } from "./desktop-forwards";
import { PortsPage } from "./PortsPage";
import { PortWatcher } from "./PortWatcher";

const space = { ...marketing, role: "member" as const };

afterEach(() => {
  resetDesktopForwards(undefined);
  clearToasts();
});

function serve(
  state: { listening: portTools.ListeningPort[]; forwards: portTools.PortForward[] },
  settings: Partial<portTools.PortSettings> = {},
) {
  return () => ({
    onHost: false,
    listening: state.listening,
    forwards: state.forwards.map((f) => ({ ...f, lan: portTools.lanStatus(f, true) })),
    settings: { autoForward: false, agentAllowed: false, lanByDefault: false, ...settings },
    lanSharing: true,
  });
}

describe("noticing ports", () => {
  it.each(["browser", "desktop"])(
    "keeps new listeners quiet in %s and leaves unrelated toasts alone",
    async (device) => {
      const opened: string[] = [];
      resetDesktopForwards(
        device === "browser"
          ? null
          : new DesktopForwards(
              {
                core: {
                  invoke: async <T,>(command: string) => {
                    opened.push(command);
                    return { open: [], seen: [] } as T;
                  },
                },
                event: { listen: async () => () => {} },
              },
              "http://127.0.0.1:7337",
            ),
      );
      const state: { listening: portTools.ListeningPort[]; forwards: portTools.PortForward[] } = {
        listening: [{ port: 8000, processName: "node", user: "sam", jobId: null, jobTitle: null }],
        forwards: [],
      };
      const { queryClient, callTool } = renderPage(
        <>
          <PortWatcher space={space} />
          <Toaster />
        </>,
        { space, tools: { "ports.list": serve(state) } },
      );
      await waitFor(() =>
        expect(queryClient.getQueryData(["tool", "ports.list", space.id, {}])).toBeDefined(),
      );
      expect(screen.queryByText(/is open in this space/)).not.toBeInTheDocument();

      act(() => {
        toast("Saved changes");
      });
      state.listening = [
        ...state.listening,
        {
          port: 3000,
          processName: "python3",
          user: "sam",
          jobId: "job_dev",
          jobTitle: "Start the dev server",
        },
      ];
      await act(() => queryClient.invalidateQueries({ queryKey: ["tool", "ports.list", space.id] }));
      expect(screen.queryByText(/is open in this space/)).not.toBeInTheDocument();
      expect(screen.getByText("Saved changes")).toBeInTheDocument();
      expect(opened).not.toContain("forward_open");
      expect(callTool.mock.calls.some(([name]) => name === "ports.forward")).toBe(false);
      renderPage(<PortsPage />, { space, tools: { "ports.list": serve(state) } });
      expect(await screen.findByText("Start the dev server")).toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: "Forward" })).toHaveLength(2);
    },
  );

  it("keeps an agent request in the request panel without a popup, and allows it", async () => {
    resetDesktopForwards(null);
    const answers: unknown[] = [];
    renderPage(
      <>
        <PortWatcher space={space} />
        <PortsPage />
        <Toaster />
      </>,
      {
        space,
        tools: {
          "ports.list": serve({
            listening: [],
            forwards: [
              {
                spaceId: space.id,
                port: 6006,
                localPort: null,
                boundPort: null,
                keep: false,
                allowLan: false,
                bindAddress: null,
                lanRequest: null,
                listenAddress: null,
                lanError: null,
                device: null,
                status: "pending",
                requestedBy: { type: "job", jobId: "job_dev" },
                createdAt: "2026-11-06T10:00:00.000Z",
              },
            ],
          }),
          "ports.confirm": (input) => {
            answers.push(input);
            return { forward: null };
          },
        },
      },
    );
    expect(await screen.findByRole("heading", { name: "Asked by agents" })).toBeInTheDocument();
    expect(screen.queryByText(/An agent wants to open port/)).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(answers).toEqual([{ port: 6006, allow: true, host: "server" }]));
  });
});

describe("forwarding new ports by itself", () => {
  it("never shares an automatic forward on the local network, even with sharing by default on", async () => {
    const calls: string[] = [];
    const tauri: TauriGlobal = {
      core: {
        invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
          calls.push(`${command} ${JSON.stringify(args ?? {})}`);
          if (command === "forward_open")
            return { port: 3000, host: "127.0.0.1", owner: "main", existing: false, mine: true } as T;
          if (command === "forward_list") return { open: [], seen: [] } as T;
          return undefined as T;
        },
      },
      event: { listen: async () => () => {} },
    };
    resetDesktopForwards(new DesktopForwards(tauri, "http://127.0.0.1:7337"));
    const recorded: unknown[] = [];
    const state: { listening: portTools.ListeningPort[]; forwards: portTools.PortForward[] } = {
      listening: [],
      forwards: [],
    };
    const { queryClient } = renderPage(
      <>
        <PortWatcher space={space} />
        <Toaster />
      </>,
      {
        space,
        tools: {
          "ports.list": serve(state, { autoForward: true, lanByDefault: true }),
          "ports.forward": (input) => {
            recorded.push(input);
            return { forward: {}, needsConfirmation: false, previewPath: "" };
          },
        },
      },
    );
    await waitFor(() => expect(queryClient.getQueryData(["tool", "ports.list", space.id, {}])).toBeDefined());
    state.listening = [{ port: 3000, processName: "node", user: "sam", jobId: null, jobTitle: null }];
    await act(() => queryClient.invalidateQueries({ queryKey: ["tool", "ports.list", space.id] }));
    await waitFor(() => expect(recorded).toHaveLength(1));
    expect(screen.queryByText(/Forwarded port/)).not.toBeInTheDocument();
    expect(calls).toContain(`forward_open {"id":"${space.id}:3000","port":3000,"allowLan":false}`);
    expect(recorded).toEqual([
      { port: 3000, device: expect.any(String), boundPort: 3000, listenAddress: "127.0.0.1" },
    ]);
  });

  it("forwards a new port on the TurnPanel server from a browser when the person chose Always forward", async () => {
    resetDesktopForwards(null);
    const recorded: unknown[] = [];
    const state: { listening: portTools.ListeningPort[]; forwards: portTools.PortForward[] } = {
      listening: [],
      forwards: [],
    };
    const { queryClient } = renderPage(
      <>
        <PortWatcher space={space} />
        <Toaster />
      </>,
      {
        space,
        tools: {
          "ports.list": serve(state, { autoForward: true }),
          "ports.forward": (input) => {
            recorded.push(input);
            return { forward: {}, needsConfirmation: false, previewPath: "" };
          },
        },
      },
    );
    await waitFor(() => expect(queryClient.getQueryData(["tool", "ports.list", space.id, {}])).toBeDefined());
    state.listening = [{ port: 3000, processName: "node", user: "sam", jobId: null, jobTitle: null }];
    await act(() => queryClient.invalidateQueries({ queryKey: ["tool", "ports.list", space.id] }));
    await waitFor(() => expect(recorded).toHaveLength(1));
    expect(screen.queryByText(/Forwarded port/)).not.toBeInTheDocument();
    expect(recorded).toEqual([{ port: 3000, host: "server" }]);
  });

  it("points the person at the forward when an agent asks to share it, rather than sharing from a toast", async () => {
    resetDesktopForwards(null);
    renderPage(
      <>
        <PortWatcher space={space} />
        <Toaster />
      </>,
      {
        space,
        tools: {
          "ports.list": serve({
            listening: [],
            forwards: [
              {
                spaceId: space.id,
                port: 8888,
                localPort: null,
                boundPort: 8888,
                keep: false,
                allowLan: false,
                bindAddress: null,
                lanRequest: { bindAddress: null, jobId: "job_dev", at: "2026-11-07T10:00:00.000Z" },
                listenAddress: "127.0.0.1",
                lanError: null,
                device: "app-desktop",
                status: "active",
                requestedBy: { type: "job", jobId: "job_dev" },
                createdAt: "2026-11-07T10:00:00.000Z",
              },
            ],
          }),
        },
      },
    );
    expect(
      await screen.findByText("An agent asks to share port 8888 on your local network"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
  });
});
