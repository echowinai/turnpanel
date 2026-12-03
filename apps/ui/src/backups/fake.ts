import { ApiError } from "@turnpanel/api";
import type {
  AddTargetInput,
  BackupInput,
  BackupPlan,
  BackupRun,
  BackupTarget,
  BackupToolName,
  BrowseResult,
  RestorePoint,
  RestoreStatus,
  RunProgress,
  SetupRestoreCatalogue,
  SetupRestoreStatus,
  ShareBackup,
  SnapshotEntry,
  TargetCheck,
} from "./types";

/**
 * A stand-in for the backups tools and setup's restore routes, for component tests (its `tools` go to the test
 * client) and for working on the screens in development without a bucket (api.ts). Never used by a build. It answers
 * the shapes of the definitions in `@turnpanel/api` (types.ts) and keeps its own state, so adding a target lists it, Back up now runs and
 * finishes over a few reads, and a restore reports progress then completes. Fictional data only.
 */

const GiB = 1_000_000_000;
const MB = 1_000_000;

export const FAKE_RECOVERY_KEY =
  "maple orbit candle river frost amber lantern pebble cobalt meadow quartz willow harbor velvet " +
  "summit thistle beacon coral ember juniper falcon saffron glacier tundra";

/** The tree of one space inside a restore point: path to entries. */
type Tree = Record<string, SnapshotEntry[]>;

const file = (name: string, size: number, mtime = "2026-11-10T16:20:00.000Z"): SnapshotEntry => ({
  name,
  type: "file",
  size,
  mtime,
  mode: "-rw-r--r--",
});
const dir = (name: string, mtime = "2026-11-10T16:20:00.000Z"): SnapshotEntry => ({
  name,
  type: "dir",
  size: 0,
  mtime,
  mode: "drwxr-xr-x",
});

export const FAKE_TREES: Record<string, Tree> = {
  spc_marketing: {
    "/": [dir("space"), dir("work"), dir("data")],
    "/work": [
      dir("campaigns"),
      file("brief.md", 4_200),
      file("logo.png", 182_000),
      file("plan.pdf", 1_400_000),
    ],
    "/work/campaigns": [file("autumn.md", 2_100), file("spring.md", 1_800)],
    "/space": [dir("apps"), file("notes.txt", 640)],
    "/space/apps": [],
    "/data": [file("leads.csv", 88_000)],
  },
  spc_fieldnotes: {
    "/": [dir("space"), dir("work")],
    "/work": [file("journal.md", 12_000)],
    "/space": [],
  },
};

export interface FakeBackupsSeed {
  targets?: BackupTarget[];
  plans?: BackupPlan[];
  snapshots?: RestorePoint[];
  runs?: BackupRun[];
  shares?: Record<string, ShareBackup[]>;
  /** Errors to throw instead of answering, by tool name. */
  fail?: Partial<Record<BackupToolName | "setup.open" | "setup.start", ApiError>>;
  /** Reads of a run's or a restore's state before it finishes (2 by default). */
  ticks?: number;
}

export function fakeTarget(overrides: Partial<BackupTarget> = {}): BackupTarget {
  return {
    id: "bkt_r2",
    name: "Studio R2",
    kind: "s3",
    endpoint: "https://r2.example.test",
    region: "auto",
    bucket: "northwind-backups",
    prefix: "studio",
    pathStyle: false,
    accessKeyId: "AKEXAMPLE0001",
    repository: "s3:https://r2.example.test/northwind-backups/studio/turnpanel/org_northwind",
    locked: false,
    note: null,
    planEditable: true,
    hasRecoveryKey: true,
    createdBy: "usr_01j0000000000000000000sam",
    createdAt: "2026-11-01T09:00:00.000Z",
    lastOkAt: "2026-11-12T02:31:00.000Z",
    lastError: null,
    state: {
      health: "pass",
      healthMessage: null,
      lastOkAt: "2026-11-12T02:31:00.000Z",
      nextRunAt: "2026-11-13T02:30:00.000Z",
      bytesUsed: 14 * GiB,
      restorePoints: 3,
      unreadable: [],
      runningRunId: null,
    },
    ...overrides,
  };
}

export function fakeManagedTarget(overrides: Partial<BackupTarget> = {}): BackupTarget {
  return fakeTarget({
    id: "bkt_managed",
    name: "Managed backups",
    kind: "managed",
    endpoint: "s3:https://r2.example.test/fleet/cmp_123",
    region: null,
    bucket: "",
    prefix: null,
    accessKeyId: null,
    repository: "s3:https://r2.example.test/fleet/cmp_123",
    locked: true,
    hasRecoveryKey: false,
    note: "Kept by your hosting plan. Daily in the computer's maintenance window, 14 daily and 8 weekly.",
    planEditable: false,
    ...overrides,
  });
}

export function fakePlan(targetId: string, overrides: Partial<BackupPlan> = {}): BackupPlan {
  return {
    targetId,
    enabled: true,
    schedule: { kind: "daily", at: "02:30" },
    retention: { daily: 14, weekly: 8, monthly: 0 },
    scope: { spaces: "all" },
    managed: false,
    timeZone: "Europe/Lisbon",
    nextRunAt: "2026-11-13T02:30:00.000Z",
    updatedBy: null,
    updatedAt: null,
    ...overrides,
  };
}

const marketingPart = {
  id: "spc_marketing",
  name: "Marketing",
  kind: "regular",
  sandbox: "vm",
  icon: "M",
} as const;
const fieldNotesPart = {
  id: "spc_fieldnotes",
  name: "Field notes",
  kind: "regular",
  sandbox: "container",
  icon: "F",
} as const;

export function fakeSnapshots(targetId = "bkt_r2", targetName = "Studio R2"): RestorePoint[] {
  const point = (id: string, at: string, extra: Partial<RestorePoint> = {}): RestorePoint => ({
    id,
    targetId,
    targetName,
    resticId: `${id.replace("snp_", "")}a1b2c3d4`,
    nodeId: "nod_studio",
    at,
    bytesAdded: 120 * MB,
    bytesTotal: 4.2 * GiB,
    status: "ok",
    verifiedAt: null,
    pinned: false,
    spaces: [
      { ...marketingPart, bytes: 3.1 * GiB },
      { ...fieldNotesPart, bytes: 1.1 * GiB },
    ],
    ...extra,
  });
  return [
    point("snp_3", "2026-11-12T11:30:00.000Z", { verifiedAt: "2026-11-12T12:00:00.000Z" }),
    point("snp_2", "2026-11-11T15:05:00.000Z", {
      status: "partial",
      spaces: [{ ...marketingPart, bytes: 3.0 * GiB }],
    }),
    point("snp_1", "2026-11-11T10:30:00.000Z", { pinned: true, verifiedAt: "2026-11-11T12:00:00.000Z" }),
  ];
}

const startingProgress = (): RunProgress => ({
  filesDone: 0,
  filesTotal: 4_000,
  bytesDone: 0,
  bytesTotal: 400 * MB,
  etaSeconds: 90,
  phase: "Copying databases",
  step: "databases",
  percent: 0,
});

const notFound = (what: string) =>
  new ApiError("not_found", `${what} isn't there any more. Refresh and try again.`);

export function createFakeBackups(seed: FakeBackupsSeed = {}) {
  const targets = [...(seed.targets ?? [fakeTarget()])];
  const plans = new Map<string, BackupPlan>();
  for (const t of targets)
    plans.set(t.id, fakePlan(t.id, t.kind === "managed" ? { managed: !t.planEditable } : {}));
  for (const p of seed.plans ?? []) plans.set(p.targetId, p);
  let snapshots = [...(seed.snapshots ?? fakeSnapshots())];
  const runs: BackupRun[] = [...(seed.runs ?? [])];
  const shares = new Map(Object.entries(seed.shares ?? {}));
  /** `newName`: what a space restored as new is called (the server keeps it beside the status). */
  const restores = new Map<string, RestoreStatus & { left: number; newName?: string }>();
  const startRestore = (
    r: Omit<RestoreStatus, "startedBy" | "startedAt" | "finishedAt" | "error">,
    newName?: string,
  ) => {
    const status = {
      ...r,
      error: null,
      startedBy: "usr_01j0000000000000000000sam",
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    restores.set(r.restoreId, { ...status, left: ticks, ...(newName ? { newName } : {}) });
    return status;
  };
  const ticks = seed.ticks ?? 2;
  let setup: SetupRestoreStatus & { left: number } = {
    state: "idle",
    phase: null,
    filesDone: 0,
    bytesDone: 0,
    bytesTotal: null,
    error: null,
    restoredFrom: null,
    organizationName: null,
    left: ticks,
  };
  let next = 1;
  const calls: { name: string; input: unknown }[] = [];

  const target = (id: string) => {
    const t = targets.find((x) => x.id === id);
    if (!t) throw notFound("That place to back up to");
    return t;
  };
  const editable = (t: BackupTarget) => {
    if (t.kind === "managed")
      throw new ApiError("forbidden", "This place to back up to is managed by the machine's configuration.");
  };
  const fail = (name: string) => {
    const e = seed.fail?.[name as BackupToolName];
    if (e) throw e;
  };
  const advanceRun = (run: BackupRun & { left?: number }) => {
    if (run.state !== "running" && run.state !== "queued") return;
    const left = (run.left ?? ticks) - 1;
    run.left = left;
    if (left > 0) {
      const p = run.progress ?? startingProgress();
      const bytesDone = Math.min(400 * MB, p.bytesDone + 150 * MB);
      run.state = "running";
      run.progress = {
        ...p,
        phase: "Reading files",
        step: "uploading",
        filesDone: Math.min(4_000, p.filesDone + 1_500),
        bytesDone,
        etaSeconds: Math.max(5, (p.etaSeconds ?? 90) - 40),
        percent: Math.round((bytesDone / (400 * MB)) * 100),
      };
      return;
    }
    const at = new Date().toISOString();
    run.state = "ok";
    run.finishedAt = at;
    run.progress = null;
    run.files = 4_000;
    run.bytesAdded = 80 * MB;
    run.snapshotId = `snp_new${next++}`;
    const t = target(run.targetId);
    t.lastOkAt = at;
    t.state = {
      ...t.state,
      runningRunId: null,
      lastOkAt: at,
      restorePoints: t.state.restorePoints + 1,
      health: "pass",
      healthMessage: null,
    };
    snapshots = [
      {
        id: run.snapshotId,
        targetId: t.id,
        targetName: t.name,
        resticId: `${run.snapshotId.replace("snp_", "")}e5f6a7b8`,
        nodeId: "nod_studio",
        at,
        bytesAdded: 80 * MB,
        bytesTotal: 4.3 * GiB,
        status: "ok",
        verifiedAt: null,
        pinned: false,
        spaces: [
          { ...marketingPart, bytes: 3.2 * GiB },
          { ...fieldNotesPart, bytes: 1.1 * GiB },
        ],
      },
      ...snapshots,
    ];
  };
  const runOf = (targetId: string) =>
    runs.find((r) => r.targetId === targetId && (r.state === "running" || r.state === "queued")) ?? null;

  const handlers: Record<string, (input: never) => unknown> = {
    "backups.targets.list": () => ({ items: targets }),
    "backups.targets.add": (input: AddTargetInput) => {
      const checks: TargetCheck[] = [
        { step: "list", ok: true, message: `Listed ${input.bucket}.` },
        { step: "write", ok: true, message: "Wrote and deleted a test object." },
      ];
      if (input.bucket === "missing-bucket") {
        throw new ApiError("invalid_input", "TurnPanel couldn't reach that bucket.", {
          reason: "connection_check",
          checks: [
            {
              step: "list",
              ok: false,
              message: "The bucket missing-bucket doesn't exist, or these keys can't list it.",
            },
          ],
        });
      }
      if (input.prefix === "existing" && !input.existingPassword) {
        throw new ApiError("conflict", "There is a TurnPanel backup at this path already.", {
          reason: "repository_exists",
          checks: [...checks, { step: "repository", ok: false, message: "Found an existing repository." }],
        });
      }
      const t = fakeTarget({
        id: `bkt_${next++}`,
        name: input.name,
        endpoint: input.endpoint,
        region: input.region ?? null,
        bucket: input.bucket,
        prefix: input.prefix ?? null,
        pathStyle: input.pathStyle ?? false,
        accessKeyId: input.accessKeyId,
        repository: `s3:${input.endpoint}/${input.bucket}/${input.prefix ? `${input.prefix}/` : ""}turnpanel/org_northwind`,
        hasRecoveryKey: !input.existingPassword,
        createdAt: new Date().toISOString(),
        lastOkAt: null,
        state: {
          health: "info",
          healthMessage: null,
          lastOkAt: null,
          nextRunAt: "2026-11-13T02:30:00.000Z",
          bytesUsed: null,
          restorePoints: 0,
          unreadable: [],
          runningRunId: null,
        },
      });
      targets.push(t);
      plans.set(t.id, fakePlan(t.id));
      return {
        target: t,
        recoveryKey: input.existingPassword ? null : FAKE_RECOVERY_KEY,
        checks: [
          ...checks,
          {
            step: "repository",
            ok: true,
            message: input.existingPassword
              ? "Opened the existing repository."
              : "Made a new encrypted repository.",
          },
        ],
      };
    },
    "backups.targets.update": (input: BackupInput<"backups.targets.update">) => {
      const t = target(input.targetId);
      editable(t);
      const { targetId: _, secretAccessKey: _secret, ...rest } = input;
      Object.assign(t, rest);
      return t;
    },
    "backups.targets.remove": ({ targetId, confirmName }: BackupInput<"backups.targets.remove">) => {
      const t = target(targetId);
      editable(t);
      if (confirmName !== undefined && confirmName.trim() !== t.name)
        throw new ApiError("invalid_input", `Type ${t.name} to remove it.`);
      targets.splice(targets.indexOf(t), 1);
      snapshots = snapshots.filter((s) => s.targetId !== targetId);
      return { removed: true };
    },
    "backups.targets.test": ({ targetId }: { targetId: string }) => {
      const t = target(targetId);
      return {
        ok: true,
        checks: [
          { step: "list", ok: true, message: `Listed ${t.bucket}.` },
          { step: "write", ok: true, message: "Wrote and deleted a test object." },
          { step: "repository", ok: true, message: "Opened the repository." },
        ],
        target: t,
      };
    },
    "backups.recoveryKey.replace": ({ targetId }: { targetId: string }) => {
      editable(target(targetId));
      return { recoveryKey: FAKE_RECOVERY_KEY.split(" ").reverse().join(" ") };
    },
    "backups.plan.get": ({ targetId }: { targetId: string }) => {
      const p = plans.get(targetId);
      if (!p) throw notFound("That plan");
      return p;
    },
    "backups.plan.set": (input: BackupInput<"backups.plan.set">) => {
      const p = plans.get(input.targetId);
      if (!p) throw notFound("That plan");
      if (p.managed) throw new ApiError("forbidden", "This plan is managed by the machine's configuration.");
      const updated = { ...p, ...input, updatedAt: new Date().toISOString() };
      plans.set(input.targetId, updated);
      return updated;
    },
    "backups.run": ({ targetId }: { targetId: string }) => {
      const t = target(targetId);
      if (runOf(targetId)) throw new ApiError("conflict", "A backup to this place is running already.");
      const run: BackupRun = {
        id: `run_${next++}`,
        targetId,
        nodeId: "nod_studio",
        trigger: "manual",
        attempt: 1,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        state: "running",
        bytesAdded: null,
        files: null,
        error: null,
        snapshotId: null,
        progress: startingProgress(),
        nextRetryAt: null,
      };
      t.state = { ...t.state, runningRunId: run.id };
      runs.unshift(run);
      return run;
    },
    "backups.runs.list": ({ targetId }: { targetId?: string }) => {
      for (const r of runs) advanceRun(r);
      return { items: runs.filter((r) => !targetId || r.targetId === targetId) };
    },
    "backups.runs.cancel": ({ runId }: { runId: string }) => {
      const run = runs.find((r) => r.id === runId);
      if (!run) throw notFound("That run");
      run.state = "cancelled";
      run.finishedAt = new Date().toISOString();
      run.progress = null;
      const t = targets.find((x) => x.id === run.targetId);
      if (t) t.state = { ...t.state, runningRunId: null };
      return run;
    },
    "backups.snapshots.list": ({ targetId, spaceId }: { targetId?: string; spaceId?: string }) => ({
      items: snapshots
        .filter((s) => !targetId || s.targetId === targetId)
        .filter((s) => !spaceId || s.spaces.some((x) => x.id === spaceId))
        .map((s) => (spaceId ? { ...s, spaces: s.spaces.filter((x) => x.id === spaceId) } : s)),
    }),
    "backups.snapshot.browse": ({
      snapshotId,
      spaceId,
      path,
    }: {
      snapshotId: string;
      spaceId: string;
      path: string;
    }): BrowseResult => {
      if (!snapshots.some((s) => s.id === snapshotId)) throw notFound("That restore point");
      const entries = FAKE_TREES[spaceId]?.[path];
      if (!entries) throw new ApiError("not_found", `${path} isn't in this restore point.`);
      return { path, entries };
    },
    "backups.snapshot.pin": ({ snapshotId, pinned }: { snapshotId: string; pinned: boolean }) => {
      const s = snapshots.find((x) => x.id === snapshotId);
      if (!s) throw notFound("That restore point");
      s.pinned = pinned;
      return s;
    },
    "backups.restore.files": ({ snapshotId, spaceId, paths }: BackupInput<"backups.restore.files">) =>
      startRestore({
        restoreId: `rst_${next++}`,
        kind: "files",
        snapshotId,
        spaceId,
        state: "running",
        phase: "Reading the restore point",
        filesDone: 0,
        filesTotal: paths.length,
        bytesDone: 0,
        bytesTotal: 40 * MB,
        items: paths.map((path) => ({ path })),
        result: null,
      }),
    "backups.restore.space": ({
      snapshotId,
      mode = "new",
      name,
      spaceId,
    }: BackupInput<"backups.restore.space">) =>
      startRestore(
        {
          restoreId: `rst_${next++}`,
          kind: "space",
          mode,
          snapshotId,
          spaceId,
          state: "running",
          phase: mode === "replace" ? "Archiving the current space" : "Making the new space",
          filesDone: 0,
          filesTotal: 4_000,
          bytesDone: 0,
          bytesTotal: 3 * GiB,
          result: null,
        },
        name,
      ),
    "backups.restore.status": ({ restoreId }: { restoreId: string }) => {
      const r = restores.get(restoreId);
      if (!r) throw notFound("That restore");
      r.left -= 1;
      if (r.left > 0) {
        r.filesDone = Math.round((r.filesTotal ?? 1) / 2);
        r.bytesDone = Math.round((r.bytesTotal ?? 0) / 2);
        r.phase = "Moving files into place";
      } else {
        r.state = "done";
        r.phase = null;
        r.finishedAt = new Date().toISOString();
        r.filesDone = r.filesTotal ?? r.filesDone;
        r.bytesDone = r.bytesTotal ?? r.bytesDone;
        if (r.kind === "files") {
          r.items = (r.items ?? []).map((i) =>
            i.path === "/work/brief.md" ? { ...i, keptAs: "/work/brief (before restore).md" } : i,
          );
          r.result = {
            spaceId: r.spaceId,
            spaceName: "Marketing",
            keptBeside: (r.items ?? []).flatMap((i) => (i.keptAs ? [i.keptAs] : [])),
          };
        } else {
          r.result = {
            spaceId: r.mode === "replace" ? r.spaceId : "spc_restored",
            spaceName: r.mode === "replace" ? "Marketing" : (r.newName ?? "Marketing (11 Nov 2026)"),
            ...(r.mode === "replace" ? { setAsideSpaceId: "spc_setaside" } : {}),
          };
        }
      }
      const { left: _, newName: _name, ...out } = r;
      return out;
    },
    /** Starts a restored space's jobs and automations, or with no space, every space a restore left paused. */
    "backups.restore.resume": ({ spaceId }: BackupInput<"backups.restore.resume">) => ({
      resumed: spaceId ? [spaceId] : ["spc_marketing", "spc_fieldnotes"],
    }),
    "backups.shares.list": ({ spaceId }: { spaceId: string }) => ({ items: shares.get(spaceId) ?? [] }),
    "backups.shares.set": ({
      spaceId,
      shareId,
      backup,
    }: {
      spaceId: string;
      shareId: string;
      backup: boolean;
    }) => {
      const all = shares.get(spaceId) ?? [];
      const was = all.find((s) => s.shareId === shareId);
      if (!was) throw notFound("That shared folder");
      const now: ShareBackup = { ...was, backup };
      shares.set(
        spaceId,
        all.map((s) => (s.shareId === shareId ? now : s)),
      );
      return now;
    },
  };

  const catalogue: SetupRestoreCatalogue = {
    openId: "opn_1",
    organizations: [
      {
        id: "org_northwind",
        name: "Northwind Studio",
        restorePoints: fakeSnapshots().map((s) => ({
          id: s.id,
          at: s.at,
          bytesTotal: s.bytesTotal,
          status: s.status,
          verifiedAt: s.verifiedAt,
          spaces: s.spaces.map(({ id, name }) => ({ id, name })),
        })),
      },
    ],
  };

  /** Answers a tool as the server would, recording the call. */
  function call(name: string, input: unknown): unknown {
    calls.push({ name, input });
    fail(name);
    const handler = handlers[name];
    if (!handler) throw new ApiError("not_found", `unexpected tool ${name}`);
    return structuredClone(handler(input as never));
  }
  /** Every tool, for the test client's `tools` (testing/harness.tsx). */
  const tools: Record<string, (input: unknown) => unknown> = Object.fromEntries(
    Object.keys(handlers).map((name) => [name, (input: unknown) => call(name, input)]),
  );
  /** The app client's `callTool`, for development (api.ts). */
  async function callTool(name: string, input: unknown): Promise<unknown> {
    return call(name, input);
  }

  async function postJson(path: string, body: unknown): Promise<unknown> {
    if (path === "/api/v1/setup/restore/open") {
      calls.push({ name: "setup.open", input: body });
      fail("setup.open");
      const b = body as { recoveryKey?: string; password?: string };
      if (b.recoveryKey && b.recoveryKey.trim().split(/\s+/).length !== 24)
        throw new ApiError(
          "invalid_input",
          "That recovery key doesn't open this repository. Check the 24 words.",
        );
      return catalogue;
    }
    if (path === "/api/v1/setup/restore/start") {
      calls.push({ name: "setup.start", input: body });
      fail("setup.start");
      const b = body as { snapshotId: string };
      const point = catalogue.organizations[0]?.restorePoints.find((p) => p.id === b.snapshotId);
      setup = {
        state: "running",
        phase: "Reading the restore point",
        filesDone: 0,
        bytesDone: 0,
        bytesTotal: point?.bytesTotal ?? null,
        error: null,
        restoredFrom: point?.at ?? null,
        organizationName: "Northwind Studio",
        left: ticks,
      };
      const { left: _, ...out } = setup;
      return out;
    }
    throw new ApiError("not_found", `unexpected route ${path}`);
  }

  async function getJson(path: string): Promise<unknown> {
    if (path === "/api/v1/setup/restore") {
      if (setup.state === "running") {
        setup.left -= 1;
        if (setup.left > 0) {
          setup.phase = "Restoring spaces";
          setup.filesDone += 2_000;
          setup.bytesDone = Math.round((setup.bytesTotal ?? 0) / 2);
        } else {
          setup.state = "done";
          setup.phase = null;
          setup.bytesDone = setup.bytesTotal ?? setup.bytesDone;
        }
      }
      const { left: _, ...out } = setup;
      return out;
    }
    throw new ApiError("unavailable", `no fake for ${path}`);
  }

  return { tools, callTool, postJson, getJson, calls, targets, plans, runs };
}

export type FakeBackups = ReturnType<typeof createFakeBackups>;

let shared: FakeBackups | null = null;
/** The one fake development uses (api.ts), kept for the page's life so its state carries between screens. */
export function devFake(): FakeBackups {
  shared ??= createFakeBackups({ targets: [fakeTarget(), fakeManagedTarget()], ticks: 4 });
  return shared;
}
