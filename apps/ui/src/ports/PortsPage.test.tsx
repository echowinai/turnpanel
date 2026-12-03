import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { portTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import type { TauriGlobal } from "../shell/desktop";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { DesktopForwards, deviceId, resetDesktopForwards } from "./desktop-forwards";
import { PortsPage } from "./PortsPage";

const space = { ...marketing, role: "member" as const };

const listening: portTools.ListeningPort[] = [
  { port: 3000, processName: "python3", user: "sam", jobId: "job_dev", jobTitle: "Start the dev server" },
  { port: 5432, processName: "postgres", user: "space-runner", jobId: null, jobTitle: null },
];

function listWith(
  forwards: portTools.PortForward[] = [],
  more: { lanSharing?: boolean; settings?: Partial<portTools.PortSettings> } = {},
) {
  return () => ({
    onHost: false,
    listening,
    forwards: forwards.map((f) => ({ ...f, lan: portTools.lanStatus(f, more.lanSharing ?? true) })),
    settings: { autoForward: false, agentAllowed: false, lanByDefault: false, ...more.settings },
    lanSharing: more.lanSharing ?? true,
  });
}

const active = (fields: Partial<portTools.PortForward> = {}): portTools.PortForward => ({
  spaceId: space.id,
  port: 3000,
  localPort: null,
  boundPort: 3000,
  keep: false,
  allowLan: false,
  bindAddress: null,
  lanRequest: null,
  listenAddress: null,
  lanError: null,
  device: deviceId(),
  status: "active",
  requestedBy: { type: "person" },
  createdAt: "2026-11-06T10:00:00.000Z",
  ...fields,
});

afterEach(() => {
  resetDesktopForwards(undefined);
  localStorage.clear();
});

describe("Ports in a browser", () => {
  it("lists what listens with the job that started it, offers private previews and identifies the server TCP forwarding host", async () => {
    resetDesktopForwards(null);
    renderPage(<PortsPage />, { space, tools: { "ports.list": listWith() } });
    expect(await screen.findByText("Start the dev server")).toHaveAttribute(
      "href",
      `/spaces/${space.id}/jobs/job_dev`,
    );
    expect(screen.getByText("postgres, run by space-runner")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open a private preview of port 3000" })).toHaveAttribute(
      "href",
      `/spaces/${space.id}/ports/3000/`,
    );
    expect(screen.getByText(/Forward TCP ports on the TurnPanel server/)).toBeInTheDocument();
    expect(screen.getByText(`turnpanel forward "${space.name}" <port>`)).toBeInTheDocument();
    // The browser can request server TCP listeners, while previews remain a distinct option.
    expect(screen.getAllByRole("button", { name: "Forward" })).toHaveLength(2);
  });

  it("answers an agent's request", async () => {
    resetDesktopForwards(null);
    const answers: unknown[] = [];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": listWith([
          {
            spaceId: space.id,
            port: 8080,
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
        ]),
        "ports.confirm": (input) => {
          answers.push(input);
          return { forward: null };
        },
      },
    });
    const user = userEvent.setup();
    const group = (await screen.findByRole("heading", { name: "Asked by agents" })).closest(
      "section",
    ) as HTMLElement;
    await user.click(within(group).getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(answers).toEqual([{ port: 8080, allow: false, host: "server" }]));
  });
});

describe("Ports in the desktop app", () => {
  function shell(opts: { rebindFails?: string } = {}) {
    const calls: string[] = [];
    const tauri: TauriGlobal = {
      core: {
        invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
          calls.push(`${command} ${JSON.stringify(args ?? {})}`);
          if (command === "forward_open")
            return { port: 3000, host: "127.0.0.1", owner: "main", existing: false, mine: true } as T;
          if (command === "forward_list") return { open: [], seen: [] } as T;
          if (command === "forward_rebind" && opts.rebindFails) throw new Error(opts.rebindFails);
          if (command === "forward_rebind")
            return {
              port: Number(String(args?.id).split(":").pop()),
              host: args?.allowLan ? "::" : "127.0.0.1",
              owner: "main",
              existing: true,
              mine: true,
            } as T;
          if (command === "forward_lan_addresses")
            return [
              { address: "192.168.1.23", ipv6: false, interface: "en7", vpn: false, active: true },
              { address: "10.8.0.2", ipv6: false, interface: "utun3", vpn: true, active: false },
            ] as T;
          return undefined as T;
        },
      },
      event: { listen: async () => () => {} },
    };
    return { tauri, calls };
  }

  it("forwards a listening port to localhost, opening it here before recording it", async () => {
    const { tauri, calls } = shell();
    resetDesktopForwards(new DesktopForwards(tauri, "http://127.0.0.1:7337"));
    const recorded: unknown[] = [];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": listWith(),
        "ports.forward": (input) => {
          recorded.push(input);
          return { forward: {}, needsConfirmation: false, previewPath: "" };
        },
      },
    });
    const user = userEvent.setup();
    expect(screen.queryByText(/In a browser/)).not.toBeInTheDocument();
    const row = (await screen.findByText("Start the dev server")).closest("li") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Forward" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText(/Port in the space/)).toHaveValue("3000");
    expect(within(dialog).getByRole("checkbox", { name: /Share on local network/ })).not.toBeChecked();
    await user.click(within(dialog).getByRole("button", { name: "Forward" }));
    await waitFor(() =>
      expect(recorded).toEqual([
        {
          port: 3000,
          device: deviceId(),
          boundPort: 3000,
          listenAddress: "127.0.0.1",
          keep: false,
          allowLan: false,
        },
      ]),
    );
    expect(calls[0]).toBe(`forward_open {"id":"${space.id}:3000","port":3000,"allowLan":false}`);
  });

  it("shows an active forward with its address and stops it", async () => {
    const { tauri, calls } = shell();
    const fw = new DesktopForwards(tauri, "http://127.0.0.1:7337");
    resetDesktopForwards(fw);
    await fw.open(space.id, 3000);
    const stopped: unknown[] = [];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": listWith([
          {
            spaceId: space.id,
            port: 3000,
            localPort: null,
            boundPort: 3000,
            keep: true,
            allowLan: false,
            bindAddress: null,
            lanRequest: null,
            listenAddress: null,
            lanError: null,
            device: deviceId(),
            status: "active",
            requestedBy: { type: "person" },
            createdAt: "2026-11-06T10:00:00.000Z",
          },
        ]),
        "ports.stop": (input) => {
          stopped.push(input);
          return { stopped: 1 };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("3000 → localhost:3000")).toBeInTheDocument();
    expect(screen.getByText(/Forwarding · 0 connections/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open localhost:3000 in your browser" })).toBeInTheDocument();
    expect(screen.getByText("Kept")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(stopped).toEqual([{ port: 3000, device: deviceId() }]));
    await waitFor(() => expect(calls.at(-1)).toBe(`forward_close {"id":"${space.id}:3000"}`));
  });

  it("shares a forward on the local network after confirming once, shows its LAN address, and takes it back", async () => {
    const { tauri, calls } = shell();
    const fw = new DesktopForwards(tauri, "http://127.0.0.1:7337");
    resetDesktopForwards(fw);
    await fw.open(space.id, 3000);
    const recorded: Record<string, unknown>[] = [];
    let forwards = [active()];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": () => listWith(forwards)(),
        "ports.forward": (input) => {
          recorded.push(input as Record<string, unknown>);
          const i = input as { allowLan?: boolean };
          forwards = [active({ allowLan: i.allowLan === true })];
          return { forward: forwards[0], needsConfirmation: false, previewPath: "" };
        },
      },
    });
    const user = userEvent.setup();
    const toggle = await screen.findByRole("button", { name: "Share port 3000 on local network" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText("LAN")).not.toBeInTheDocument();

    // The first time, it says what sharing means; nothing moves until the person agrees.
    await user.click(toggle);
    const confirm = await screen.findByRole("dialog", { name: "Share on your local network?" });
    expect(
      within(confirm).getByText(
        "Anyone on your network can reach this port. Only use it on networks you trust.",
      ),
    ).toBeInTheDocument();
    expect(calls.some((c) => c.startsWith("forward_rebind"))).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Share" }));
    await waitFor(() =>
      expect(recorded).toEqual([
        {
          port: 3000,
          device: deviceId(),
          boundPort: 3000,
          listenAddress: "::",
          lanError: null,
          allowLan: true,
          bindAddress: null,
        },
      ]),
    );
    expect(calls).toContain(`forward_rebind {"id":"${space.id}:3000","allowLan":true}`);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "true"));
    expect(screen.getByText("LAN")).toBeInTheDocument();
    // The active interface's address comes first, the VPN's is marked.
    expect(await screen.findByText("http://192.168.1.23:3000")).toBeInTheDocument();
    expect(screen.getByText("utun3, VPN, not your local network")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show a QR code for http://192.168.1.23:3000" }));
    expect(
      await screen.findByRole("img", { name: "QR code for http://192.168.1.23:3000" }),
    ).toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Turning it off asks nothing, and the forward stays, on this computer only.
    await user.click(toggle);
    await waitFor(() => expect(recorded.at(-1)).toMatchObject({ port: 3000, allowLan: false }));
    expect(calls).toContain(`forward_rebind {"id":"${space.id}:3000","allowLan":false}`);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "false"));
    expect(screen.queryByText("LAN")).not.toBeInTheDocument();
    expect(calls.some((c) => c.startsWith("forward_close"))).toBe(false);
    expect(screen.getByText("3000 → localhost:3000")).toBeInTheDocument();

    // Confirmed once on this device: the next time it shares at once.
    await user.click(toggle);
    await waitFor(() => expect(recorded.at(-1)).toMatchObject({ allowLan: true }));
    expect(screen.queryByRole("dialog", { name: "Share on your local network?" })).not.toBeInTheDocument();
  });

  it("starts a new forward shared when the person chose sharing by default", async () => {
    localStorage.setItem("turnpanel.lanShareConfirmed", "1");
    const { tauri, calls } = shell();
    resetDesktopForwards(new DesktopForwards(tauri, "http://127.0.0.1:7337"));
    const recorded: unknown[] = [];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": listWith([], { settings: { lanByDefault: true } }),
        "ports.forward": (input) => {
          recorded.push(input);
          return { forward: {}, needsConfirmation: false, previewPath: "" };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByRole("switch", { name: "Share forwards on my local network" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Forward a port" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Port in the space/), "5173");
    expect(within(dialog).getByRole("checkbox", { name: /Share on local network/ })).toBeChecked();
    await user.selectOptions(await within(dialog).findByLabelText(/Listen on/), "192.168.1.23");
    await user.click(within(dialog).getByRole("button", { name: "Forward" }));
    await waitFor(() =>
      expect(recorded).toEqual([
        {
          port: 5173,
          device: deviceId(),
          boundPort: 3000,
          listenAddress: "127.0.0.1",
          keep: false,
          allowLan: true,
          bindAddress: "192.168.1.23",
        },
      ]),
    );
    expect(calls).toContain(
      `forward_open {"id":"${space.id}:5173","port":5173,"allowLan":true,"bindAddress":"192.168.1.23"}`,
    );
  });

  it("offers no sharing at all when the organization turned it off", async () => {
    const { tauri } = shell();
    const fw = new DesktopForwards(tauri, "http://127.0.0.1:7337");
    resetDesktopForwards(fw);
    await fw.open(space.id, 3000);
    renderPage(<PortsPage />, {
      space,
      tools: { "ports.list": listWith([active()], { lanSharing: false }) },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("3000 → localhost:3000")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Share port 3000 on local network" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Share forwards on my local network" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Forward a port" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).queryByRole("checkbox", { name: /Share on local network/ }),
    ).not.toBeInTheDocument();
  });
  const asked = { bindAddress: null, jobId: "job_dev", at: "2026-11-07T10:00:00.000Z" };

  it("answers an agent's request to share right on the forward, moving the listener only after confirming", async () => {
    const { tauri, calls } = shell();
    const fw = new DesktopForwards(tauri, "http://127.0.0.1:7337");
    resetDesktopForwards(fw);
    await fw.open(space.id, 8888);
    const recorded: Record<string, unknown>[] = [];
    let forwards = [active({ port: 8888, lanRequest: asked, listenAddress: "127.0.0.1" })];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": () => listWith(forwards)(),
        "ports.forward": (input) => {
          recorded.push(input as Record<string, unknown>);
          const i = input as { allowLan?: boolean; listenAddress?: string };
          forwards = [
            active({ port: 8888, allowLan: i.allowLan === true, listenAddress: i.listenAddress ?? null }),
          ];
          return { forward: forwards[0], needsConfirmation: false, previewPath: "" };
        },
      },
    });
    const user = userEvent.setup();
    // Waiting for the person: a badge, the job that asked, and nothing shared yet.
    expect(await screen.findByText("Sharing asked")).toBeInTheDocument();
    const note = screen.getByRole("status", { name: "Sharing port 8888 on your local network" });
    expect(within(note).getByRole("link", { name: "A job" })).toHaveAttribute(
      "href",
      `/spaces/${space.id}/jobs/job_dev`,
    );
    expect(screen.getByRole("button", { name: "Share port 8888 on local network" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await user.click(within(note).getByRole("button", { name: "Share on network" }));
    const confirm = await screen.findByRole("dialog", { name: "Share on your local network?" });
    expect(calls.some((c) => c.startsWith("forward_rebind"))).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Share" }));
    await waitFor(() =>
      expect(recorded.at(-1)).toMatchObject({
        port: 8888,
        allowLan: true,
        listenAddress: "::",
        lanError: null,
      }),
    );
    expect(calls).toContain(`forward_rebind {"id":"${space.id}:8888","allowLan":true}`);
    // Shared and confirmed by where the listener is: the LAN badge and the address to open elsewhere.
    expect(await screen.findByText("LAN")).toBeInTheDocument();
    expect(screen.queryByText("Sharing asked")).not.toBeInTheDocument();
    expect(await screen.findByText("http://192.168.1.23:8888")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open http://192.168.1.23:8888 in your browser" }),
    ).toBeInTheDocument();
  });

  it("keeps a forward on this computer when the person declines an agent's request", async () => {
    const { tauri, calls } = shell();
    const fw = new DesktopForwards(tauri, "http://127.0.0.1:7337");
    resetDesktopForwards(fw);
    await fw.open(space.id, 8888);
    const answers: unknown[] = [];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": listWith([active({ port: 8888, lanRequest: asked })]),
        "ports.confirm": (input) => {
          answers.push(input);
          return { forward: null };
        },
      },
    });
    const user = userEvent.setup();
    const note = await screen.findByRole("status", { name: "Sharing port 8888 on your local network" });
    await user.click(within(note).getByRole("button", { name: "Keep on this computer" }));
    await waitFor(() => expect(answers).toEqual([{ port: 8888, allow: false, share: true }]));
    expect(calls.some((c) => c.startsWith("forward_rebind"))).toBe(false);
  });

  it("says when the listener couldn't move, records why, and never shows it as shared", async () => {
    localStorage.setItem("turnpanel.lanShareConfirmed", "1");
    const { tauri } = shell({ rebindFails: "Port 3000 is taken on your network by another program." });
    const fw = new DesktopForwards(tauri, "http://127.0.0.1:7337");
    resetDesktopForwards(fw);
    await fw.open(space.id, 3000);
    const recorded: Record<string, unknown>[] = [];
    let forwards = [active()];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": () => listWith(forwards)(),
        "ports.forward": (input) => {
          recorded.push(input as Record<string, unknown>);
          const i = input as { lanError?: string | null };
          // The person asked to share it; the device stayed on loopback and said why.
          forwards = [active({ allowLan: true, listenAddress: "127.0.0.1", lanError: i.lanError ?? null })];
          return { forward: forwards[0], needsConfirmation: false, previewPath: "" };
        },
      },
    });
    const user = userEvent.setup();
    const toggle = await screen.findByRole("button", { name: "Share port 3000 on local network" });
    await user.click(toggle);
    await waitFor(() =>
      expect(recorded).toEqual([
        {
          port: 3000,
          device: deviceId(),
          listenAddress: "127.0.0.1",
          lanError: "Port 3000 is taken on your network by another program.",
        },
      ]),
    );
    expect(await screen.findByText("LAN failed")).toBeInTheDocument();
    const alert = screen.getByRole("alert", { name: "Sharing port 3000 on your local network" });
    expect(alert).toHaveTextContent("Port 3000 is taken on your network by another program.");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText("LAN")).not.toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Keep on this computer" })).toBeInTheDocument();
  });

  it("brings the forward a job pointed at into view", async () => {
    const { tauri } = shell();
    const fw = new DesktopForwards(tauri, "http://127.0.0.1:7337");
    resetDesktopForwards(fw);
    await fw.open(space.id, 8888);
    renderPage(<PortsPage />, {
      space,
      route: "/spaces/:id/ports",
      path: `/spaces/${space.id}/ports?port=8888`,
      tools: { "ports.list": listWith([active({ port: 8888, lanRequest: asked })]) },
    });
    const note = await screen.findByRole("status", { name: "Sharing port 8888 on your local network" });
    await waitFor(() => expect(note).toHaveFocus());
  });
});

describe("sharing in a browser", () => {
  it("shows the LAN badge on a forward shared from the app, but no way to share", async () => {
    resetDesktopForwards(null);
    renderPage(<PortsPage />, {
      space,
      tools: { "ports.list": listWith([active({ allowLan: true, device: "app-desktop" })]) },
    });
    expect(await screen.findByText("LAN")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Share port 3000 on local network" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Share forwards on my local network" }),
    ).not.toBeInTheDocument();
  });

  it("answers an agent's request to share from a browser; the desktop app moves the listener", async () => {
    resetDesktopForwards(null);
    const answers: unknown[] = [];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": listWith([
          active({
            port: 8888,
            device: "app-desktop",
            lanRequest: { bindAddress: "192.168.1.188", jobId: null, at: "2026-11-07T10:00:00.000Z" },
          }),
        ]),
        "ports.confirm": (input) => {
          answers.push(input);
          return { forward: null };
        },
      },
    });
    const user = userEvent.setup();
    const note = await screen.findByRole("status", { name: "Sharing port 8888 on your local network" });
    expect(note).toHaveTextContent(
      "An agent asked to share port 8888 on your local network, on 192.168.1.188 only.",
    );
    await user.click(within(note).getByRole("button", { name: "Share on network" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Share on your local network?" })).getByRole(
        "button",
        {
          name: "Share",
        },
      ),
    );
    await waitFor(() => expect(answers).toEqual([{ port: 8888, allow: true, share: true }]));
  });

  it("says a forward shared from the app is still moving when its device hasn't listened on the network yet", async () => {
    resetDesktopForwards(null);
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": listWith([
          active({ allowLan: true, device: "app-desktop", listenAddress: "127.0.0.1" }),
        ]),
      },
    });
    expect(await screen.findByText("Sharing…")).toBeInTheDocument();
    expect(screen.queryByText("LAN")).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Sharing port 3000 on your local network" })).toHaveTextContent(
      "Runs on: Another of your devices.",
    );
  });
});

describe("Server forwards in a browser", () => {
  const host = { name: "lab-server", addresses: ["127.0.0.1", "10.42.0.5"] };
  const serverForward = (): portTools.PortForwardOut => ({
    ...active({ host: "server", device: null, boundPort: 3000, listenAddress: "127.0.0.1" }),
    lan: { state: "local", reason: null },
    execution: {
      state: "listening",
      host: host.name,
      bindAddress: "127.0.0.1",
      port: 3000,
      url: "http://127.0.0.1:3000",
      error: null,
    },
  });
  it("starts a TCP listener on the named server without a desktop and keeps preview separate", async () => {
    resetDesktopForwards(null);
    const requests: unknown[] = [];
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": () => ({ ...listWith()(), serverHost: host }),
        "ports.forward": (input) => {
          requests.push(input);
          return { forward: serverForward() };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Forward a port" }));
    const dialog = screen.getByRole("dialog", { name: "Forward a port" });
    expect(within(dialog).getByRole("combobox", { name: /^Forwarding host/ })).toHaveValue("server");
    expect(within(dialog).getByRole("option", { name: "TurnPanel server: lab-server" })).toBeInTheDocument();
    await user.type(within(dialog).getByRole("textbox", { name: /^Port in the space/ }), "3000");
    await user.click(within(dialog).getByRole("button", { name: "Forward" }));
    await waitFor(() =>
      expect(requests).toEqual([{ port: 3000, host: "server", keep: false, allowLan: false }]),
    );
    expect(screen.getByRole("link", { name: "Open a private preview of port 3000" })).toBeInTheDocument();
  });

  it("names the host, confirms LAN sharing on that host and offers stop/retry/effective address controls", async () => {
    resetDesktopForwards(null);
    const requests: unknown[] = [];
    const stops: unknown[] = [];
    let forward = serverForward();
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": () => ({ ...listWith()(), forwards: [forward], serverHost: host }),
        "ports.forward": (input) => {
          requests.push(input);
          forward = {
            ...forward,
            allowLan: true,
            bindAddress: (input as { bindAddress: string | null }).bindAddress,
            listenAddress: "10.42.0.5",
            lan: { state: "shared", reason: null },
            execution: {
              ...serverForward().execution,
              bindAddress: "10.42.0.5",
              url: "http://10.42.0.5:3000",
            } as portTools.ForwardExecution,
          };
          return { forward };
        },
        "ports.stop": (input) => {
          stops.push(input);
          return { stopped: 1 };
        },
      },
    });
    const user = userEvent.setup();
    expect(
      await screen.findByText("Listening on lab-server · reachable from that server only"),
    ).toBeInTheDocument();
    expect(screen.getByText("Server")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy http://127.0.0.1:3000" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open http://127.0.0.1:3000 in your browser" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open a signed-in browser preview of port 3000 (HTTP only)" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Share port 3000 on lab-server network" }));
    expect(requests).toEqual([]);
    const confirm = screen.getByRole("dialog", { name: "Share on lab-server network?" });
    await user.click(within(confirm).getByRole("button", { name: "Share" }));
    await waitFor(() =>
      expect(requests).toEqual([{ port: 3000, host: "server", allowLan: true, bindAddress: null }]),
    );
    expect(
      await screen.findByText(/have a route to lab-server and its firewall allows port 3000/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Share port 3000 on lab-server network" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(stops).toEqual([{ port: 3000, host: "server" }]));
  });

  it("moves a shared server forward to another private interface", async () => {
    resetDesktopForwards(null);
    const requests: unknown[] = [];
    const forward: portTools.PortForwardOut = {
      ...serverForward(),
      allowLan: true,
      listenAddress: "10.42.0.5",
      lan: { state: "shared", reason: null },
    };
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": () => ({
          ...listWith()(),
          forwards: [forward],
          serverHost: { ...host, addresses: [...host.addresses, "192.168.50.9"] },
        }),
        "ports.forward": (input) => {
          requests.push(input);
          return { forward };
        },
      },
    });
    const user = userEvent.setup();
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Network of lab-server port 3000 is shared on" }),
      "192.168.50.9",
    );
    await waitFor(() =>
      expect(requests).toEqual([{ port: 3000, host: "server", allowLan: true, bindAddress: "192.168.50.9" }]),
    );
  });

  it("shows failed binds without copy/open controls or a made-up effective address", async () => {
    resetDesktopForwards(null);
    const forward = serverForward();
    forward.execution = {
      state: "failed",
      host: host.name,
      bindAddress: null,
      port: null,
      url: null,
      error: "Port is in use. Choose another host port.",
    };
    forward.boundPort = null;
    forward.listenAddress = null;
    renderPage(<PortsPage />, {
      space,
      tools: {
        "ports.list": () => ({ ...listWith()(), forwards: [forward], serverHost: host }),
      },
    });
    expect(
      await screen.findByText("Couldn't listen on lab-server: Port is in use. Choose another host port."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Copy / })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open .* in your browser$/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
