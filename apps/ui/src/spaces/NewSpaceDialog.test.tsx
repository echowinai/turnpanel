import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { sectionsFor } from "../settings/sections";
import { labSpace, makeSpace, superSpace } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { HostBanner, onHost } from "./HostMarker";
import { HOST_UNDERSTOOD, NewSpaceDialog } from "./NewSpaceDialog";

const made = makeSpace({ id: "spc_made", name: "Bench", kind: "local" });

describe("the New space dialog", () => {
  it.each([true, false])("uses the paired container on Mac with legacy VM support %s", async (available) => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: {
        "machine.get": () => ({
          platform: "darwin",
          arch: "arm64",
          containerNode: "node_compute",
          vms: { available },
          containers: { available: false, reason: "Containers need Linux." },
        }),
        "spaces.create": () => ({ ...made, kind: "regular" }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    expect(await screen.findByText(/paired Linux node/)).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /^VM/ })).toBeNull();
    expect(screen.queryByText(/Containers need Linux/)).toBeNull();
    expect(screen.getByRole("radio", { name: /^Container/ })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "spaces.create",
        expect.objectContaining({ name: "Bench", runtime: "container" }),
        {},
      ),
    );
  });

  it("leaves the runtime to the server while the machine is unknown, showing Container chosen", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: { "spaces.create": () => ({ ...made, kind: "regular" }), "spaces.list": () => ({ items: [] }) },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    expect(screen.getByRole("radio", { name: /^Container/ })).toBeChecked();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() => expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench" }, {}));
  });

  it("offers no sandbox on a machine that can't make one: the space runs here, after the confirmation", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: {
        "machine.get": () => ({
          teamLinks: null,
          platform: "win32",
          arch: "x64",
          vms: { available: false, reason: null, howToFix: null, gpu: false },
        }),
        "spaces.create": () => made,
        "spaces.list": () => ({ items: [] }),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    expect(await screen.findByText(/Sandboxes aren't available on Windows yet/)).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByRole("button", { name: "Create local space" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: HOST_UNDERSTOOD }));
    await user.click(screen.getByRole("button", { name: "Create local space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "spaces.create",
        { name: "Bench", runtime: "host", hostRisksAccepted: true },
        {},
      ),
    );
  });

  const linuxServer = (vms: boolean) => ({
    teamLinks: null,
    platform: "linux",
    arch: "x64",
    vms: {
      available: vms,
      reason: vms ? null : "This machine is itself a virtual machine.",
      howToFix: null,
      gpu: false,
    },
    containers: {
      available: true,
      reason: null,
      howToFix: null,
      limits: true,
    },
  });

  it("shows Container, chosen, and Computer, with VM only behind More options, and makes a container", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: {
        "machine.get": () => linuxServer(true),
        "spaces.create": () => ({ ...made, kind: "regular", sandbox: "container" }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    const main = await screen.findByRole("radiogroup", { name: "Where it runs" });
    expect(within(main).getAllByRole("radio")).toHaveLength(2);
    expect(within(main).getByRole("radio", { name: /^Computer/ })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /^Container/ })).toBeChecked();
    expect(screen.getByText(/shares the Linux kernel/)).toBeInTheDocument();
    const more = screen.getByText("More options").closest("details");
    expect(more).not.toHaveAttribute("open");
    expect(screen.getByRole("radio", { name: /^VM/ })).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench", runtime: "container" }, {}),
    );
  });

  it("still makes a VM from More options", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: {
        "machine.get": () => linuxServer(true),
        "spaces.create": () => ({ ...made, kind: "regular" }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    await user.click(await screen.findByText("More options"));
    expect(screen.getByRole("radio", { name: /^VM/ })).toBeVisible();
    await user.click(screen.getByRole("radio", { name: /^VM/ }));
    expect(screen.getByRole("radio", { name: /^Container/ })).not.toBeChecked();
    expect(screen.getByText("More options").closest("details")).toHaveAttribute("open");
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench", runtime: "vm" }, {}),
    );
  });

  it("makes a container on a Linux server that can't run VMs, with nothing more to offer", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: {
        "machine.get": () => linuxServer(false),
        "spaces.create": () => ({ ...made, kind: "regular", sandbox: "container" }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    expect(await screen.findByRole("radio", { name: /^Container/ })).toBeChecked();
    expect(screen.queryByText("More options")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench", runtime: "container" }, {}),
    );
  });

  it("puts VM in Container's place on a server that can't run containers, and says why", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: {
        "machine.get": () => ({
          ...linuxServer(true),
          containers: {
            available: false,
            reason: "newuidmap and newgidmap aren't installed.",
            howToFix: null,
            limits: false,
          },
        }),
        "spaces.create": () => ({ ...made, kind: "regular" }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    expect(await screen.findByRole("radio", { name: /^VM/ })).toBeChecked();
    expect(screen.queryByRole("radio", { name: /^Container/ })).toBeNull();
    expect(screen.queryByText("More options")).toBeNull();
    expect(
      screen.getByText(
        "Containers aren't available here, so this space gets its own VM. newuidmap and newgidmap aren't installed.",
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench", runtime: "vm" }, {}),
    );
  });

  it("warns plainly about a local space and creates one only after the person confirms", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: { "spaces.create": () => made, "spaces.list": () => ({ items: [] }) },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    await user.click(await screen.findByRole("radio", { name: /^Computer/ }));
    const warning = screen.getByRole("alert");
    expect(warning).toHaveTextContent("No sandbox");
    expect(warning).toHaveTextContent(/other spaces' data and TurnPanel's own files/);
    const create = screen.getByRole("button", { name: "Create local space" });
    expect(create).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: HOST_UNDERSTOOD }));
    expect(create).toBeEnabled();
    await user.click(create);
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "spaces.create",
        { name: "Bench", runtime: "host", hostRisksAccepted: true },
        {},
      ),
    );
  });

  it("forgets the confirmation when the person goes back to a sandbox", async () => {
    const user = userEvent.setup();
    renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, { tools: {} });
    await user.click(await screen.findByRole("radio", { name: /^Computer/ }));
    await user.click(screen.getByRole("checkbox", { name: HOST_UNDERSTOOD }));
    await user.click(screen.getByRole("radio", { name: /^Container/ }));
    await user.click(screen.getByRole("radio", { name: /^Computer/ }));
    expect(screen.getByRole("checkbox", { name: HOST_UNDERSTOOD })).not.toBeChecked();
  });
});

describe("the New space dialog where the deployment closes the host (TurnPanel Cloud)", () => {
  const cloud = (o: { vms?: boolean; containers?: boolean } = {}) => ({
    teamLinks: null,
    platform: "linux",
    arch: "x64",
    vms: {
      available: o.vms ?? false,
      reason: o.vms ? null : "This machine is itself a virtual machine.",
      howToFix: null,
      gpu: false,
    },
    containers: {
      available: o.containers ?? true,
      reason: o.containers === false ? "No user namespaces." : null,
      howToFix: null,
      limits: true,
    },
    hostAccess: false,
  });

  it("asks nothing about where it runs when a container is all there is, and makes a container", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: {
        "machine.get": () => cloud(),
        "spaces.create": () => ({ ...made, kind: "regular", sandbox: "container" }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    await waitFor(() => expect(screen.queryByRole("radio", { name: /^Computer/ })).toBeNull());
    expect(screen.queryByRole("radio", { name: /^Container/ })).toBeNull();
    expect(screen.queryByText("Where it runs")).toBeNull();
    expect(screen.queryByText("More options")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench", runtime: "container" }, {}),
    );
  });

  it("offers the sandboxes side by side, never Computer, where there are two", async () => {
    const user = userEvent.setup();
    renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: { "machine.get": () => cloud({ vms: true }), "spaces.list": () => ({ items: [] }) },
    });
    expect(await screen.findByRole("radio", { name: /^VM/ })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^Container/ })).toBeChecked();
    expect(screen.queryByRole("radio", { name: /^Computer/ })).toBeNull();
    expect(screen.queryByText("More options")).toBeNull();
    await user.click(screen.getByRole("radio", { name: /^VM/ }));
    expect(screen.queryByRole("checkbox", { name: HOST_UNDERSTOOD })).toBeNull();
  });

  it("makes nothing on a machine with no sandbox, and says why", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: { "machine.get": () => cloud({ containers: false }), "spaces.list": () => ({ items: [] }) },
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    expect(await screen.findByRole("alert")).toHaveTextContent(/Spaces here run only in a sandbox/);
    expect(screen.queryByRole("checkbox", { name: HOST_UNDERSTOOD })).toBeNull();
    expect(screen.getByRole("button", { name: "Create space" })).toBeDisabled();
    expect(callTool).not.toHaveBeenCalledWith("spaces.create", expect.anything(), expect.anything());
  });
});

describe("a local space on the host", () => {
  it("counts as on the host, like Computer, and carries the host banner in its own words", () => {
    expect(onHost(labSpace)).toBe(true);
    expect(onHost(superSpace)).toBe(true);
    expect(onHost(makeSpace({ id: "spc_box", name: "Box" }))).toBe(false);
    render(<HostBanner space={labSpace} />);
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent(
      "Lab isn't sandboxed: its jobs can read and change anything your user account can.",
    );
    // Short, and it names no computer.
    expect(note).not.toHaveTextContent(labSpace.homeNodeName);
  });

  it("has a regular space's settings, less shared folders and placement", () => {
    const ids = sectionsFor(labSpace).map((s) => s.id);
    expect(ids).toContain("runtime");
    expect(ids).toContain("network");
    expect(ids).toContain("people");
    expect(ids).toContain("danger");
    expect(ids).not.toContain("folders");
    expect(ids).not.toContain("placement");
  });
});

describe("the New space dialog's resources", () => {
  const capacity = {
    nodeId: "node_1",
    nodeName: "this machine",
    presets: [
      { id: "small", label: "Small", vcpus: 1, memoryMiB: 1024, diskGiB: 10 },
      { id: "standard", label: "Standard", vcpus: 2, memoryMiB: 2048, diskGiB: 20 },
      { id: "large", label: "Large", vcpus: 4, memoryMiB: 8192, diskGiB: 50 },
    ],
    host: { cpus: 4, memoryMiB: 16384, diskTotalGiB: 500, diskFreeGiB: 120, reservedMiB: 4096 },
    given: { spaces: 1, vcpus: 2, memoryMiB: 6144 },
    free: { vcpus: 6, memoryMiB: 6144 },
    limits: { vcpus: 4, memoryMiB: 12288, diskGiB: 500 },
  };
  const tools = (extra: Record<string, unknown> = {}) => ({
    "spaces.capacity": () => capacity,
    "spaces.create": () => ({ ...made, kind: "regular" }),
    "spaces.list": () => ({ items: [] }),
    ...extra,
  });

  // A Mac that runs VMs and no containers.
  const vmOnly = () => ({
    teamLinks: null,
    platform: "darwin",
    arch: "arm64",
    vms: { available: true, reason: null, howToFix: null, gpu: false },
  });

  it("leaves a container uncapped behind a closed Resources line, and sends nothing for it", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, { tools: tools() });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    const line = await screen.findByText("Uncapped · all CPU and memory");
    expect(line.closest("details")).not.toHaveAttribute("open");
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() => expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench" }, {}));
  });

  it("caps a container at the preset picked, Standard too, without warning of the other spaces", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: tools({ "spaces.capacity": () => ({ ...capacity, sandbox: "container" }) }),
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    await user.click(await screen.findByText("Resources"));
    const group = screen.getByRole("radiogroup", { name: "Resources" });
    expect(within(group).getByRole("radio", { name: /Uncapped \(default\)/ })).toBeChecked();
    await user.click(within(group).getByRole("radio", { name: /^Large/ }));
    // Containers may together be given more than the machine has.
    expect(screen.queryByText(/free beside the other spaces/)).not.toBeInTheDocument();
    await user.click(within(group).getByRole("radio", { name: /^Standard/ }));
    expect(screen.getByText("Standard · 2 CPU · 2 GB")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    // Standard is named: a container made without a size is uncapped.
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench", preset: "standard" }, {}),
    );
  });

  it("keeps a VM at Standard behind a closed Resources line, and sends no size for it", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: tools({ "machine.get": vmOnly }),
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    expect(await screen.findByText("Standard · 2 CPU · 2 GB")).toBeInTheDocument();
    expect(screen.getByText("Standard · 2 CPU · 2 GB").closest("details")).not.toHaveAttribute("open");
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("spaces.create", { name: "Bench", runtime: "vm" }, {}),
    );
  });

  it("offers a VM the presets with their sizes and what is free, and sends the one picked", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: tools({ "machine.get": vmOnly }),
    });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    await user.click(await screen.findByText("Resources"));
    const group = screen.getByRole("radiogroup", { name: "Resources" });
    expect(within(group).queryByRole("radio", { name: /Uncapped/ })).not.toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: /Standard \(default\)/ })).toBeChecked();
    expect(within(group).getByText("4 CPU · 8 GB memory · 50 GB disk")).toBeInTheDocument();
    expect(
      screen.getByText("6 CPU and 6 GB free on this machine, with 120 GB of disk free."),
    ).toBeInTheDocument();
    await user.click(within(group).getByRole("radio", { name: /^Large/ }));
    // 8 GB fits one space here, but not beside the other spaces: a warning, not a refusal.
    expect(screen.getByText(/Only 6 GB of memory is free beside the other spaces/)).toBeInTheDocument();
    expect(screen.getByText("Large · 4 CPU · 8 GB")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "spaces.create",
        { name: "Bench", runtime: "vm", preset: "large" },
        {},
      ),
    );
  });

  it("takes exact values from steps no larger than the machine, and sends them", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, { tools: tools() });
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Bench");
    await user.click(await screen.findByText("Resources"));
    await user.click(screen.getByRole("radio", { name: /^Custom/ }));
    await user.click(screen.getByRole("combobox", { name: "CPU" }));
    const cpus = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(cpus).toEqual(["1 CPU", "2 CPU", "3 CPU", "4 CPU"]);
    await user.click(screen.getByRole("option", { name: "3 CPU" }));
    await user.click(screen.getByRole("combobox", { name: "Disk" }));
    await user.click(await screen.findByRole("option", { name: "100 GB" }));
    await user.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "spaces.create",
        { name: "Bench", cpu: 3, memoryGb: 2, diskGb: 100 },
        {},
      ),
    );
  });

  it("can't pick a preset larger than the machine, and shows no resources for a local space", async () => {
    const user = userEvent.setup();
    renderPage(<NewSpaceDialog open onOpenChange={() => {}} />, {
      tools: tools({
        "spaces.capacity": () => ({ ...capacity, limits: { vcpus: 2, memoryMiB: 4096, diskGiB: 500 } }),
      }),
    });
    await user.click(await screen.findByText("Resources"));
    const large = screen.getByRole("radio", { name: /^Large/ });
    expect(large).toBeDisabled();
    expect(screen.getByText(/More than this machine can give/)).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /^Computer/ }));
    expect(screen.queryByText("Resources")).not.toBeInTheDocument();
  });
});
