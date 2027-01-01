import type {
  CanvasLiveBindings,
  DirectorStatus,
  DirectorWorkItem,
  directorTools,
  InboxTask,
  OutcomeSummary,
} from "@turnpanel/api";

type OverviewSpace = directorTools.OverviewSpace;

const ATTENTION_STATUSES = new Set([
  "failed",
  "invalid",
  "unhealthy",
  "interrupted",
  "paused_usage_limit",
  "needs_consent",
  "waiting",
  "unreviewed",
]);

function stripMarkdown(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|\*|_)(.*?)\1/g, "$2")
    .replace(/^#+\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(value: string, max: number): string {
  const cleaned = stripMarkdown(value);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function safeChartId(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z]+/, "");
  return (cleaned || fallback).slice(0, 48);
}

function parsePlanCheckboxes(markdown: string): { text: string; done: boolean; section: string }[] {
  const items: { text: string; done: boolean; section: string }[] = [];
  let section = "To do";
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#")) {
      const heading = line.replace(/^#+\s*/, "").trim();
      if (heading) section = heading;
      continue;
    }
    const match = /^-\s*\[([ xX])\]\s+(.+)$/.exec(line);
    if (!match?.[2]) continue;
    const text = match[2]
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    items.push({ text, done: match[1]?.toLowerCase() === "x", section });
  }
  return items;
}

function outcomeProgressPct(o: OutcomeSummary): number {
  const span = o.targetValue - o.baselineValue;
  if (span === 0) return o.status === "achieved" ? 100 : 0;
  const pct = ((o.currentValue - o.baselineValue) / span) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function workBoardStatus(item: DirectorWorkItem): "todo" | "in_progress" | "done" {
  if (item.status === "completed") return "done";
  if (item.status === "running" || item.status === "starting" || item.background) return "in_progress";
  return "todo";
}

function workIcon(item: DirectorWorkItem): string {
  if (item.waiting.length > 0 || item.status === "waiting") return "🟠";
  if (item.status === "failed" || item.status === "interrupted") return "🔴";
  if (item.status === "running" || item.status === "starting" || item.background) return "⚡";
  if (item.status === "completed") return "✅";
  return "⏸️";
}

function stateLabelOf(status: DirectorStatus): string {
  if (status.state === "paused") return status.pausedReason === "budget" ? "Over budget" : "Paused";
  if (status.state === "starting") return "Starting";
  if (status.state === "running") return "Running";
  if (status.state === "idle") return "Idle";
  return "Off";
}

function stateToneOf(status: DirectorStatus): CanvasLiveBindings["director"]["stateTone"] {
  if (status.state === "paused") return status.pausedReason === "budget" ? "danger" : "warning";
  if (status.state === "running" || status.state === "starting") return "success";
  return "neutral";
}

function mapPriority(priority: InboxTask["priority"]): "Low" | "Medium" | "High" {
  if (priority === "urgent") return "High";
  if (priority === "low") return "Low";
  return "Medium";
}

export interface CanvasLiveInput {
  status: DirectorStatus;
  workItems: readonly DirectorWorkItem[];
  overviewSpaces: readonly OverviewSpace[];
  outcomes: readonly OutcomeSummary[];
  inboxTasks: readonly InboxTask[];
  planMarkdown?: string | undefined;
  now?: Date | undefined;
}

/**
 * Builds the live `$live.*` bindings injected into every Director Canvas surface (director.md §10, §11).
 * Every array shape strictly matches `@turnpanel/ui-schema` (`list`, `table`, `board`, `chart`) so Director
 * can bind units directly to `$live.*` paths with zero transformation and automatic real-time refreshes.
 */
export function buildCanvasLiveBindings(input: CanvasLiveInput): CanvasLiveBindings {
  const now = input.now ?? new Date();
  const iso = now.toISOString();

  // Director vitals
  const spent = Number((input.status.budget.spentUsd ?? 0).toFixed(2));
  const cap = input.status.budget.capUsd;
  const budgetRatio = cap && cap > 0 ? Math.max(0, Math.min(1, spent / cap)) : 0;
  const budgetLabel = cap ? `$${spent.toFixed(2)} / $${cap}` : `$${spent.toFixed(2)}`;

  // Work items
  let runningCount = 0;
  let waitingCount = 0;
  let failedCount = 0;
  let doneCount = 0;
  let stoppedCount = 0;
  let backgroundCount = 0;
  for (const w of input.workItems) {
    if (w.waiting.length > 0 || w.status === "waiting" || w.status === "paused_usage_limit") {
      waitingCount += 1;
    } else if (w.status === "running" || w.status === "starting" || w.status === "queued") {
      runningCount += 1;
    } else if (w.status === "failed" || w.status === "interrupted") {
      failedCount += 1;
    } else if (w.status === "completed") {
      doneCount += 1;
    } else {
      stoppedCount += 1;
    }
    if (w.background) backgroundCount += 1;
  }
  const activeCount = runningCount + waitingCount;
  const workHealthTone: CanvasLiveBindings["work"]["healthTone"] =
    failedCount > 0
      ? "danger"
      : waitingCount > 0
        ? "warning"
        : runningCount > 0
          ? "info"
          : doneCount > 0
            ? "success"
            : "neutral";
  const summaryParts = [
    waitingCount > 0 ? `${waitingCount} waiting` : null,
    runningCount > 0 ? `${runningCount} running` : null,
    failedCount > 0 ? `${failedCount} failed` : null,
    doneCount > 0 ? `${doneCount} done` : null,
  ].filter(Boolean);
  const statusSummary = summaryParts.length > 0 ? summaryParts.join(", ") : "All clear";

  const workSlice = input.workItems.slice(0, 30);
  const workRows = workSlice.map((w) => ({
    id: w.jobId,
    title: clip(w.title || "Untitled job", 80),
    space: clip(w.spaceName || w.spaceId, 48),
    spaceId: w.spaceId,
    status: w.waiting.length > 0 ? "waiting" : w.status,
    harness: w.harness,
    model: w.model ?? "default",
    waiting: w.waiting.length,
    updated: w.updatedAt.slice(0, 16).replace("T", " "),
    detail: clip(w.waiting[0]?.text ?? w.lastMessage ?? "", 140),
  }));
  const formatWorkListItem = (w: DirectorWorkItem) => {
    const space = clip(w.spaceName || w.spaceId, 32);
    const meta = w.waiting[0]?.text
      ? `${space} · ${clip(w.waiting[0].text, 56)}`
      : w.model
        ? `${space} · ${clip(w.model, 36)}`
        : `${space} · ${w.harness}`;
    return {
      title: clip(w.title || "Untitled job", 72),
      detail: clip(meta, 80),
      icon: workIcon(w),
      badge: clip(w.waiting.length > 0 ? "waiting" : w.status, 24),
    };
  };
  const workListItems = workSlice.slice(0, 8).map(formatWorkListItem);
  const activeListItems = workSlice
    .filter(
      (w) =>
        w.waiting.length > 0 ||
        w.status === "waiting" ||
        w.status === "running" ||
        w.status === "starting" ||
        w.status === "queued" ||
        w.status === "failed" ||
        w.status === "interrupted" ||
        w.background,
    )
    .slice(0, 6)
    .map(formatWorkListItem);
  const attentionListItems = workSlice
    .filter(
      (w) =>
        w.waiting.length > 0 || w.status === "waiting" || w.status === "failed" || w.status === "interrupted",
    )
    .slice(0, 6)
    .map(formatWorkListItem);
  const workBoardItems = workSlice.slice(0, 25).map((w) => ({
    id: w.jobId.slice(0, 60),
    title: clip(w.title || "Untitled job", 110),
    status: workBoardStatus(w),
    priority: (w.waiting.length > 0 || w.status === "failed"
      ? "High"
      : w.status === "running"
        ? "Medium"
        : "Low") as "Low" | "Medium" | "High",
  }));
  const workChartRaw = [
    { id: "running", label: "Running", value: runningCount },
    { id: "waiting", label: "Waiting", value: waitingCount },
    { id: "failed", label: "Failed", value: failedCount },
    { id: "done", label: "Done", value: doneCount },
    { id: "stopped", label: "Stopped", value: stoppedCount },
  ].filter((c) => c.value > 0);
  const workStatusChart =
    workChartRaw.length > 0 ? workChartRaw : [{ id: "idle", label: "No active work", value: 0 }];

  // Systems overview
  let activeSpaces = 0;
  let failingCount = 0;
  let servicesRunning = 0;
  let servicesTotal = 0;
  let appsCount = 0;
  let automationsCount = 0;
  let skillsCount = 0;
  let openJobsCount = 0;
  const issueRows: CanvasLiveBindings["systems"]["issueRows"] = [];
  const issueListItems: CanvasLiveBindings["systems"]["issueListItems"] = [];

  const spaceRows = input.overviewSpaces.slice(0, 24).map((sp) => {
    if (sp.status === "running") activeSpaces += 1;
    const svcs = sp.resources.filter((r) => r.kind === "services");
    const runningSvcs = svcs.filter((r) => r.status === "running" || r.status === "healthy").length;
    const totalSvcs = sp.counts?.services ?? svcs.length;
    const apps = sp.counts?.apps ?? sp.resources.filter((r) => r.kind === "apps").length;
    const autos = sp.counts?.automations ?? sp.resources.filter((r) => r.kind === "automations").length;
    const skills = sp.counts?.skills ?? sp.resources.filter((r) => r.kind === "skills").length;
    const jobs = sp.counts?.jobs ?? sp.resources.filter((r) => r.kind === "jobs").length;
    const issues = sp.resources.filter((r) => ATTENTION_STATUSES.has(r.status));

    servicesRunning += runningSvcs;
    servicesTotal += totalSvcs;
    appsCount += apps;
    automationsCount += autos;
    skillsCount += skills;
    openJobsCount += jobs;
    failingCount += issues.length;

    for (const r of issues) {
      if (issueRows.length < 24) {
        issueRows.push({
          space: clip(sp.name, 60),
          kind: r.kind,
          name: clip(r.name, 90),
          status: clip(r.status, 36),
          detail: clip(r.detail ?? "", 200),
        });
      }
      if (issueListItems.length < 20) {
        issueListItems.push({
          title: clip(`${sp.name}: ${r.name}`, 110),
          detail: clip(r.detail || `${r.kind} (${r.status})`, 220),
          icon: "⚠️",
          badge: clip(r.status, 36),
        });
      }
    }

    return {
      id: sp.id,
      name: clip(sp.name, 80),
      status: clip(sp.status, 32),
      jobs,
      services: `${runningSvcs}/${totalSvcs}`,
      apps,
      automations: autos,
      skills,
      failing: issues.length,
    };
  });

  const spaceChartRaw = input.overviewSpaces.slice(0, 12).map((sp, i) => ({
    id: safeChartId(sp.name, `space_${i}`),
    label: clip(sp.name, 48),
    value: sp.counts?.jobs ?? sp.resources.filter((r) => r.kind === "jobs").length,
  }));
  const spaceChart =
    spaceChartRaw.length > 0 ? spaceChartRaw : [{ id: "none", label: "No spaces", value: 0 }];

  // Outcomes
  const outcomeSlice = input.outcomes.slice(0, 20);
  const outcomeRows = outcomeSlice.map((o) => ({
    id: o.id,
    title: clip(o.title, 100),
    status: o.status,
    metric: clip(o.metricName, 60),
    current: `${o.currentValue} ${o.metricUnit}`.trim(),
    target: `${o.targetValue} ${o.metricUnit}`.trim(),
    progress: `${outcomeProgressPct(o)}%`,
    autonomy: o.autonomy,
    cycle: o.latestCycle ? `#${o.latestCycle.cycleNumber} (${o.latestCycle.status})` : "none",
  }));
  const outcomeListItems = outcomeSlice.map((o) => ({
    title: clip(o.title, 110),
    detail: clip(`${o.metricName}: ${o.currentValue} / ${o.targetValue} ${o.metricUnit}`.trim(), 220),
    icon: o.status === "achieved" ? "🏆" : o.status === "paused" ? "⏸️" : "🎯",
    badge: `${outcomeProgressPct(o)}%`,
  }));
  const outcomeProgressChartRaw = outcomeSlice.slice(0, 8).map((o, i) => ({
    id: safeChartId(o.title, `outcome_${i}`),
    label: clip(o.title, 48),
    value: outcomeProgressPct(o),
    detail: clip(`${o.currentValue} / ${o.targetValue} ${o.metricUnit}`.trim(), 80),
  }));
  const outcomeProgressChart =
    outcomeProgressChartRaw.length > 0
      ? outcomeProgressChartRaw
      : [{ id: "none", label: "No outcomes", value: 0 }];

  // Inbox tasks
  const openInbox = input.inboxTasks.filter(
    (t) => t.status === "needs_action" || t.status === "in_progress" || t.status === "backlog",
  );
  const needsResponseCount = input.inboxTasks.filter((t) => t.status === "needs_action").length;
  const inProgressInboxCount = input.inboxTasks.filter((t) => t.status === "in_progress").length;
  const doneInboxCount = input.inboxTasks.filter((t) => t.status === "done").length;

  const inboxRows = input.inboxTasks.slice(0, 24).map((t) => ({
    id: t.id,
    title: clip(t.title, 100),
    kind: t.kind,
    priority: t.priority,
    status: t.status,
    updated: t.updatedAt.slice(0, 16).replace("T", " "),
  }));
  const inboxListItems = openInbox.slice(0, 20).map((t) => ({
    title: clip(t.title, 110),
    detail: clip(t.description || `${t.kind} · ${t.priority}`, 220),
    icon: t.kind === "decision" ? "⚖️" : t.kind === "review" ? "🔍" : "📥",
    badge: clip(t.status === "needs_action" ? "needs action" : t.status, 36),
  }));
  const inboxBoardItems = input.inboxTasks.slice(0, 25).map((t) => ({
    id: t.id.slice(0, 60),
    title: clip(t.title, 110),
    status: (t.status === "done" ? "done" : t.status === "in_progress" ? "in_progress" : "todo") as
      | "todo"
      | "in_progress"
      | "done",
    priority: mapPriority(t.priority),
  }));

  // Plan checkboxes
  const planCheckboxes = parsePlanCheckboxes(input.planMarkdown ?? "");
  const planDoneCount = planCheckboxes.filter((p) => p.done).length;
  const planOpenCount = planCheckboxes.length - planDoneCount;
  const planProgressRatio = planCheckboxes.length > 0 ? planDoneCount / planCheckboxes.length : 0;
  const planListItems = planCheckboxes.slice(0, 25).map((p) => ({
    title: clip(p.text, 110),
    detail: clip(p.section, 80),
    icon: p.done ? "✅" : "⬜",
    badge: p.done ? "done" : "open",
  }));
  const planBoardItems = planCheckboxes.slice(0, 25).map((p, i) => ({
    id: `plan_${i + 1}`,
    title: clip(p.text, 110),
    status: (p.done ? "done" : "todo") as "todo" | "in_progress" | "done",
    priority: "Medium" as const,
  }));

  return {
    director: {
      name: input.status.name,
      state: input.status.state,
      stateLabel: stateLabelOf(input.status),
      stateTone: stateToneOf(input.status),
      harness: input.status.harness,
      model: input.status.model ?? "Default",
      attention: input.status.attention,
      budgetSpentUsd: spent,
      budgetCapUsd: cap,
      budgetLabel,
      budgetRatio,
      monthTokens: input.status.usage?.monthTokens ?? 0,
      totalTokens: input.status.usage?.totalTokens ?? 0,
    },
    work: {
      total: input.workItems.length,
      activeCount,
      runningCount,
      waitingCount,
      failedCount,
      doneCount,
      stoppedCount,
      backgroundCount,
      healthTone: workHealthTone,
      statusSummary,
      rows: workRows,
      listItems: workListItems,
      activeListItems,
      attentionListItems,
      boardItems: workBoardItems,
      statusChart: workStatusChart,
    },
    systems: {
      spaceCount: input.overviewSpaces.length,
      activeSpaces,
      failingCount,
      servicesRunning,
      servicesTotal,
      servicesLabel: `${servicesRunning}/${servicesTotal} services`,
      appsCount,
      automationsCount,
      skillsCount,
      openJobsCount,
      nominal: failingCount === 0,
      healthLabel:
        failingCount === 0 ? "Nominal" : `${failingCount} ${failingCount === 1 ? "issue" : "issues"}`,
      healthTone: failingCount === 0 ? "success" : "danger",
      spaceRows,
      issueRows,
      issueListItems,
      spaceChart,
    },
    outcomes: {
      total: input.outcomes.length,
      activeCount: input.outcomes.filter((o) => o.status === "active").length,
      achievedCount: input.outcomes.filter((o) => o.status === "achieved").length,
      pausedCount: input.outcomes.filter((o) => o.status === "paused").length,
      rows: outcomeRows,
      listItems: outcomeListItems,
      progressChart: outcomeProgressChart,
    },
    inbox: {
      total: input.inboxTasks.length,
      needsResponseCount,
      inProgressCount: inProgressInboxCount,
      doneCount: doneInboxCount,
      rows: inboxRows,
      listItems: inboxListItems,
      boardItems: inboxBoardItems,
    },
    plan: {
      total: planCheckboxes.length,
      openCount: planOpenCount,
      doneCount: planDoneCount,
      progressRatio: planProgressRatio,
      listItems: planListItems,
      boardItems: planBoardItems,
    },
    now: {
      iso,
      date: iso.slice(0, 10),
      time: iso.slice(11, 16),
    },
  };
}
