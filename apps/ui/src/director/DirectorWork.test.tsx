import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type DirectorStatus, directorTools, type Space } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { renderPage, type ToolHandler } from "../testing/harness";
import { DirectorCanvas } from "./DirectorCanvas";
import { DirectorInspector } from "./DirectorInspector";
import { usePlan } from "./DirectorPlan";
import { DirectorWorkView } from "./DirectorWorkView";
import { buildCampusSceneData, compactJobPreview, formatSpaceTitle, spaceEmoji } from "./topology-data";
import { type InspectTarget, useDirectorOverview, useDirectorWork } from "./useDirectorData";

const path = directorTools.DIRECTOR_PLAN_PATH;

const sampleStatus: DirectorStatus = {
  available: true,
  enabled: true,
  setUp: true,
  name: "Director",
  state: "running",
  spaceId: "spc_private",
  jobId: "job_director",
  harness: "pi",
  model: null,
  modelOptions: {},
  permissionMode: "ask",
  budget: { capUsd: 50, spentUsd: 10, periodStart: "2026-12-01T00:00:00.000Z" },
  heartbeatMinutes: 60,
  answerAfterMinutes: 10,
  attention: 0,
};

function WorkHarness({
  onInspect = () => {},
  expanded = false,
}: {
  onInspect?: (t: InspectTarget) => void;
  expanded?: boolean;
}) {
  const plan = usePlan("spc_private", true);
  const work = useDirectorWork(true);
  return (
    <DirectorWorkView
      items={work.data?.items ?? []}
      workError={work.error}
      plan={plan}
      space="spc_private"
      jobId="job_director"
      paused={false}
      expanded={expanded}
      onInspect={onInspect}
    />
  );
}

function TopologyHarness({ onInspect = () => {} }: { onInspect?: (t: InspectTarget) => void }) {
  const work = useDirectorWork(true);
  const overview = useDirectorOverview(true);
  return (
    <DirectorCanvas
      status={sampleStatus}
      spaces={[]}
      workItems={work.data?.items ?? []}
      overviewSpaces={overview.data?.spaces ?? []}
      loading={overview.isPending}
      fetching={overview.isFetching}
      error={overview.error}
      onRefresh={() => void overview.refetch()}
      selectedTarget={null}
      onInspect={onInspect}
    />
  );
}

const openWork = (over: Record<string, ToolHandler> = {}, onInspect = vi.fn(), expanded = false) => {
  const rendered = renderPage(<WorkHarness onInspect={onInspect} expanded={expanded} />, {
    tools: {
      "director.work": () => ({ items: [] }),
      "files.read": () => ({
        encoding: "utf8",
        content:
          "# To do\n- [ ] Check coverage\n# Scratchpad\nCompare branches\n# Responsibilities\nCheck builds",
        etag: "first",
      }),
      ...over,
    },
  });
  return { ...rendered, onInspect };
};

describe("Director Work hub", () => {
  it("unifies live jobs and planned tasks across compact sidebar and expanded Kanban board without losing quick capture", async () => {
    const onInspect = vi.fn();
    openWork(
      {
        "director.work": () => ({
          items: [
            {
              jobId: "job_a",
              title: "Validate site",
              spaceId: "spc_a",
              spaceName: "Website",
              harness: "pi",
              status: "running",
              updatedAt: "2026-12-12T09:00:00Z",
              waiting: [],
            },
          ],
        }),
      },
      onInspect,
    );
    expect(await screen.findByText("Validate site")).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Planned" })).getByText("Check coverage"),
    ).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("New to-do"), "Plan review");
    // Toggling collapsible search filters live jobs without clearing the to-do draft
    await userEvent.click(screen.getByRole("button", { name: "Search work" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Filter work" }), "Website");
    expect(screen.getByLabelText("New to-do")).toHaveValue("Plan review");
    expect(screen.getByText("Validate site")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Validate site/ }));
    expect(onInspect).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "job", spaceId: "spc_a", jobId: "job_a" }),
    );
  });

  it("captures private Markdown without starting work, then explicitly hands it to Director", async () => {
    let content = "";
    const { callTool } = openWork({
      "files.read": () =>
        content ? { content, encoding: "utf8", etag: "first" } : new ApiError("not_found", "No plan yet"),
      "files.write": (input) => {
        content = (input as { content: string }).content;
        return { path, size: content.length };
      },
      "jobs.send": () => ({ delivered: "turn" }),
    });

    await userEvent.type(await screen.findByLabelText("New to-do"), "Review staging");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Review staging")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      expect.objectContaining({
        path,
        ifAbsent: true,
        content: expect.stringContaining("- [ ] Review staging"),
      }),
      expect.objectContaining({ space: "spc_private" }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Delegate" }));
    expect(callTool.mock.calls.some(([tool]) => tool === "jobs.send")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Send to Director" }));
    expect(callTool).toHaveBeenCalledWith(
      "jobs.send",
      { jobId: "job_director", message: { text: expect.stringContaining("Review staging") } },
      expect.objectContaining({ space: "spc_private" }),
    );

    await userEvent.click(screen.getByRole("checkbox", { name: "Review staging" }));
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      expect.objectContaining({
        path,
        ifMatch: "first",
        content: expect.stringContaining("- [x] Review staging"),
      }),
      expect.anything(),
    );
  });

  it("edits the scratchpad in Rules without overwriting checkboxes or responsibilities", async () => {
    const content = "# To do\n- [ ] Ship\n# Scratchpad\nTry a spare host\n# Responsibilities\nCheck builds";
    const { callTool } = openWork({
      "files.read": () => ({ encoding: "utf8", content, etag: "abc" }),
      "files.write": () => ({ path, size: 1 }),
    });
    await userEvent.click(screen.getByRole("button", { name: "Rules" }));
    await userEvent.click(await screen.findByRole("button", { name: "Edit Scratchpad" }));
    await userEvent.type(screen.getByLabelText("Scratchpad"), " first");
    await userEvent.click(screen.getByRole("button", { name: "Save plan" }));
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      { path, ifMatch: "abc", content: content.replace("host", "host first\n") },
      expect.anything(),
    );
  });

  it("keeps unsaved notes after a concurrent edit", async () => {
    let conflict = false;
    openWork({
      "files.read": () => ({
        content: conflict ? "New work" : "Previous work",
        etag: conflict ? "v2" : "v1",
        encoding: "utf8",
      }),
      "files.write": () => {
        conflict = true;
        return new ApiError("conflict", "Updated elsewhere");
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    const draft = screen.getByLabelText("Plan Markdown");
    await userEvent.type(draft, " plus notes");
    await userEvent.click(screen.getByRole("button", { name: "Save plan" }));
    expect(await screen.findByText("New work")).toBeInTheDocument();
    expect(draft).toHaveValue("Previous work plus notes");
    expect(screen.getByRole("button", { name: "Save plan" })).toBeDisabled();
  });

  it("switches unified Work scope to All spaces to show jobs across spaces in expanded board layout", async () => {
    openWork(
      {
        "jobs.recent": () => ({
          items: [
            {
              id: "job_live",
              spaceId: "spc_a",
              title: "Review logs",
              status: "idle",
              tasks: [{ status: "running" }],
            },
            { id: "job_wait", spaceId: "spc_b", title: "Test build", status: "waiting" },
          ],
          next: null,
        }),
        "spaces.list": () => ({ items: [{ id: "spc_a", name: "Website" }] }),
      },
      vi.fn(),
      true,
    );
    expect(await screen.findByText("Check coverage")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "All spaces" }));
    expect(
      await within(screen.getByRole("region", { name: "In progress" })).findByText("Review logs"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Needs attention" })).getByText("Test build"),
    ).toBeInTheDocument();
  });
});

describe("Living Topology Canvas & Inspector", () => {
  it("renders Subsystem Matrix Space cards with exact counts, nominal vs non-nominal states and inspector links", async () => {
    const onInspect = vi.fn();
    renderPage(<TopologyHarness onInspect={onInspect} />, {
      tools: {
        "director.work": () => ({ items: [] }),
        "director.overview": () => ({
          spaces: [
            {
              id: "spc_atlas",
              name: "Atlas",
              status: "running",
              more: [],
              unavailable: ["apps"],
              resources: [
                { kind: "jobs", id: "job_idle", name: "Finished audit", status: "idle" },
                { kind: "jobs", id: "job_run", name: "Deploy checks", status: "running" },
                { kind: "services", id: "svc_web", name: "Preview", status: "failed" },
                { kind: "services", id: "svc_search", name: "Search", status: "running" },
                { kind: "apps", id: "app_dash", name: "Console", status: "installed" },
                { kind: "skills", id: "sk_ok", name: "healthy-skill", status: "shared" },
                { kind: "skills", id: "sk_bad", name: "needs-review", status: "unreviewed" },
              ],
            },
            {
              id: "spc_orchard",
              name: "Orchard",
              status: "running",
              more: [],
              unavailable: [],
              resources: [],
            },
          ],
        }),
      },
    });

    expect(await screen.findByRole("button", { name: "Inspect Atlas" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Inspect Orchard" })).toBeVisible();

    // 5-cell subsystem strip shows exact counts including unarchived idle + active jobs and rolls up healthy items
    expect(screen.getByRole("button", { name: "Atlas Apps: 1" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Atlas Open jobs: 2" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Atlas Services: 1/2" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Atlas Automations: 0" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Atlas Skills: 2" })).toBeVisible();

    // App strip links directly to the app route, Space links directly to the space, and nominal items stay quiet
    expect(screen.getByRole("link", { name: /Console/ })).toHaveAttribute(
      "href",
      "/spaces/spc_atlas/apps/app_dash",
    );
    expect(screen.getByRole("link", { name: "Open Atlas" })).toHaveAttribute("href", "/spaces/spc_atlas");
    expect(screen.queryByText("healthy-skill")).toBeNull();
    expect(screen.queryByText("Search")).toBeNull();
    expect(screen.getByText(/needs-review/)).toBeVisible();
    expect(screen.getByText("Nominal")).toBeVisible();

    // Filtering to Issues hides nominal spaces
    await userEvent.click(screen.getByRole("button", { name: "Issues 1" }));
    expect(screen.getByRole("button", { name: "Inspect Atlas" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Inspect Orchard" })).toBeNull();

    // Clicking a non-nominal service row opens the Service inspector
    await userEvent.click(screen.getByRole("button", { name: /^Preview/ }));
    expect(onInspect).toHaveBeenCalledWith({
      kind: "service",
      spaceId: "spc_atlas",
      spaceName: "Atlas",
      serviceId: "svc_web",
      name: "Preview",
    });

    // Clicking a subsystem cell focuses that section in the Space inspector
    await userEvent.click(screen.getByRole("button", { name: "Atlas Services: 1/2" }));
    expect(onInspect).toHaveBeenCalledWith({
      kind: "space",
      spaceId: "spc_atlas",
      spaceName: "Atlas",
      focusKind: "services",
    });

    // Clicking a Space header opens the Space inspector
    await userEvent.click(screen.getByRole("button", { name: "Inspect Atlas" }));
    expect(onInspect).toHaveBeenCalledWith({
      kind: "space",
      spaceId: "spc_atlas",
      spaceName: "Atlas",
    });

    // Top System Health pulse bar reports non-nominal summary and live org counts
    const telemetry = screen.getByRole("status", { name: "Operations telemetry" });
    expect(telemetry).toHaveTextContent("2 non-nominal in 1 space");
    expect(telemetry).toHaveTextContent("1/2 services");
    expect(telemetry).toHaveTextContent("2 open jobs");
    expect(telemetry).toHaveTextContent("1 failing");
  });

  it("computes exact subsystem counts, preserves app icons and sorts urgent spaces first", () => {
    const busyResources = [
      { kind: "services" as const, id: "svc_1", name: "API", status: "running" },
      { kind: "services" as const, id: "svc_2", name: "Worker", status: "running" },
      { kind: "services" as const, id: "svc_3", name: "Postgres", status: "running" },
      { kind: "services" as const, id: "svc_4", name: "Redis", status: "running" },
      {
        kind: "apps" as const,
        id: "app_1",
        name: "Admin",
        status: "installed",
        iconUrl: "/app-icon/spc_busy/app_1?v=2",
      },
      { kind: "automations" as const, id: "aut_1", name: "Nightly", status: "failed", detail: "Daily 02:00" },
      { kind: "skills" as const, id: "sk_1", name: "deploy", status: "shared" },
      { kind: "skills" as const, id: "sk_2", name: "untrusted", status: "unreviewed" },
    ];
    const busyJobs = Array.from({ length: 4 }, (_, i) => ({
      jobId: `job_${i}`,
      spaceId: "spc_busy",
      spaceName: "Flagship",
      title: `Task ${i}`,
      status: "running" as const,
      harness: "pi",
      model: null,
      background: false,
      createdAt: "2026-12-12T09:00:00Z",
      updatedAt: "2026-12-12T09:05:00Z",
      waiting: [],
      lastMessage: "Running checks",
    }));

    const { nodes, summary } = buildCampusSceneData(
      [
        {
          id: "spc_quiet",
          name: "Studio",
          status: "running",
          more: [],
          unavailable: [],
          resources: [],
        },
        {
          id: "spc_busy",
          name: "Flagship",
          status: "running",
          more: [],
          unavailable: [],
          counts: { jobs: 12 },
          resources: busyResources,
        },
        {
          id: "spc_mid",
          name: "Platform",
          status: "running",
          more: [],
          unavailable: [],
          resources: [{ kind: "services", id: "svc_m", name: "Gateway", status: "running" }],
        },
        {
          id: "spc_fourth",
          name: "Sandbox",
          status: "running",
          more: [],
          unavailable: [],
          resources: [{ kind: "apps", id: "app_s", name: "Notes", status: "installed" }],
        },
      ],
      busyJobs,
      [],
      [],
    );

    // Space with failing automation sorts first
    expect(nodes[0]?.id).toBe("spc_busy");
    const flagship = nodes[0];
    expect(flagship).toBeDefined();
    if (!flagship) return;

    // Every resource category is cleanly grouped, exact server counts are honoured, and app iconUrl is preserved
    expect(flagship.jobs).toHaveLength(4);
    expect(flagship.openJobsCount).toBe(12);
    expect(flagship.services).toHaveLength(4);
    expect(flagship.apps).toHaveLength(1);
    expect(flagship.apps[0]?.iconUrl).toBe("/app-icon/spc_busy/app_1?v=2");
    expect(flagship.automations).toHaveLength(1);
    expect(flagship.brokenSkills).toHaveLength(1);
    expect(flagship.brokenSkills[0]?.name).toBe("untrusted");
    expect(flagship.nonNominalCount).toBe(2);

    expect(summary.runningJobs).toBe(4);
    expect(summary.openJobsTotal).toBe(12);
    expect(summary.servicesRunning).toBe(5);
    expect(summary.automationsFailing).toBe(1);
    expect(summary.appsTotal).toBe(2);
    expect(summary.skillsTotal).toBe(2);
    expect(summary.nonNominalTotal).toBe(2);
  });

  it("drills from Space Inspector into a Service and starts it in place", async () => {
    const calls: [string, unknown][] = [];
    const onSelect = vi.fn();
    renderPage(
      <DirectorInspector
        target={{ kind: "space", spaceId: "spc_atlas", spaceName: "Atlas" }}
        overviewSpaces={[
          {
            id: "spc_atlas",
            name: "Atlas",
            status: "running",
            more: [],
            unavailable: ["apps"],
            resources: [{ kind: "services", id: "svc_web", name: "Preview", status: "stopped" }],
          },
        ]}
        paused={false}
        onClose={() => {}}
        onSelect={onSelect}
        onAskDirector={() => {}}
      />,
      { tools: {} },
    );

    expect(await screen.findByText("Unavailable")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Preview/ }));
    expect(onSelect).toHaveBeenCalledWith({
      kind: "service",
      spaceId: "spc_atlas",
      spaceName: "Atlas",
      serviceId: "svc_web",
      name: "Preview",
    });

    renderPage(
      <DirectorInspector
        target={{
          kind: "service",
          spaceId: "spc_atlas",
          spaceName: "Atlas",
          serviceId: "svc_web",
          name: "Preview",
        }}
        paused={false}
        onClose={() => {}}
        onSelect={() => {}}
        onAskDirector={() => {}}
      />,
      {
        tools: {
          "services.get": () => ({
            service: {
              id: "svc_web",
              name: "Preview",
              description: "Docs preview server",
              status: "stopped",
              statusReason: null,
              desired: "stopped",
              health: null,
              pid: null,
              definition: {
                name: "Preview",
                command: "npm run preview",
                env: {},
                startOnBoot: true,
                dependsOn: [],
              },
            },
            logs: [{ stream: "stdout", text: "Server ready on :3000" }],
            pendingUpdate: null,
          }),
          "services.start": (input) => {
            calls.push(["services.start", input]);
            return { service: { id: "svc_web", name: "Preview", status: "running" } };
          },
        },
      },
    );

    expect(await screen.findByText("Server ready on :3000")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(calls).toEqual([["services.start", { id: "svc_web" }]]);
  });

  it("returns to Work when clicking Back from a job inspector instead of jumping to its space", async () => {
    const onBack = vi.fn();
    const onClose = vi.fn();
    const onSelect = vi.fn();
    renderPage(
      <DirectorInspector
        target={{ kind: "job", spaceId: "spc_atlas", spaceName: "Atlas", jobId: "job_1", title: "Audit" }}
        onBack={onBack}
        backLabel="Back to Work"
        onClose={onClose}
        onSelect={onSelect}
        onAskDirector={() => {}}
        paused={false}
      />,
      {
        tools: {
          "jobs.get": () => ({
            job: {
              id: "job_1",
              spaceId: "spc_atlas",
              title: "Audit",
              harness: "pi",
              model: null,
              ownerId: "usr_sam",
              createdBy: { type: "person", id: "usr_sam" },
              status: "idle",
              parentJobId: null,
              workdir: "/work",
              permissionMode: "default",
              lastSeq: 0,
              archivedAt: null,
              createdAt: "2026-12-12T09:00:00Z",
              updatedAt: "2026-12-12T09:00:00Z",
            },
            events: [],
            hasOlder: false,
            firstSeq: 0,
          }),
        },
      },
    );

    await userEvent.click(screen.getByRole("button", { name: "Back to Work" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();

    // Clicking the space subtitle still lets the user jump to that space intentionally.
    await userEvent.click(screen.getByRole("button", { name: /Atlas/ }));
    expect(onSelect).toHaveBeenCalledWith({ kind: "space", spaceId: "spc_atlas", spaceName: "Atlas" });
  });

  it("extracts Space emoji icons for department signs, hover cards and fast travel labels", () => {
    const baseSpace = (overrides: Partial<Space>): Space =>
      ({
        id: "spc_base",
        name: "Base",
        kind: "regular",
        status: "running",
        icon: null,
        createdAt: "2026-12-12T09:00:00Z",
        ...overrides,
      }) as Space;

    const emojiSpace = baseSpace({ id: "spc_alpha", name: "Alpha", icon: "🚀" });
    const superSpace = baseSpace({ id: "spc_host", name: "Computer", kind: "super", icon: null });
    const imageSpace = baseSpace({ id: "spc_img", name: "Photo", icon: "https://example.test/icon.png" });

    expect(spaceEmoji(emojiSpace)).toBe("🚀");
    expect(spaceEmoji(superSpace)).toBe("🖥️");
    expect(spaceEmoji(imageSpace)).toBeNull();
    expect(spaceEmoji(undefined)).toBeNull();

    expect(formatSpaceTitle("Alpha", "🚀")).toBe("🚀 Alpha");
    expect(formatSpaceTitle("🚀 Alpha", "🚀")).toBe("🚀 Alpha");
    expect(formatSpaceTitle("Photo", null)).toBe("Photo");

    const { nodes } = buildCampusSceneData(
      [
        { id: "spc_alpha", name: "Alpha", status: "running", more: [], unavailable: [], resources: [] },
        { id: "spc_host", name: "Computer", status: "running", more: [], unavailable: [], resources: [] },
        { id: "spc_img", name: "Photo", status: "running", more: [], unavailable: [], resources: [] },
      ],
      [],
      [emojiSpace, superSpace, imageSpace],
      [],
    );

    expect(nodes.find((n) => n.id === "spc_alpha")?.emoji).toBe("🚀");
    expect(nodes.find((n) => n.id === "spc_host")?.emoji).toBe("🖥️");
    expect(nodes.find((n) => n.id === "spc_img")?.emoji).toBeNull();
  });

  it("strips raw command payloads and caps long job text into a compact single-line map preview", () => {
    const rawCommandDump =
      "Run a command. command: \"python3 - <<'PY' import ast, hashlib, json, re, signal, subprocess, time, urllib.request\nfrom pathlib import Path\nprint('long script')\nPY\"";
    expect(compactJobPreview(rawCommandDump)).toBe("Run a command.");

    const longText =
      "Checking deployment status across every region and verifying database replicas and cache warmers before switching traffic.";
    const preview = compactJobPreview(longText);
    expect(preview).toBeDefined();
    expect(preview?.length ?? 0).toBeLessThanOrEqual(84);
    expect(preview?.endsWith("…")).toBe(true);
  });
});
