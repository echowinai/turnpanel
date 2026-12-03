import { ApiError } from "@turnpanel/api";
import type {
  Move,
  MovePlan,
  MoveState,
  MoveStep,
  MoveTransport,
  SetupMoveOpened,
  SetupMoveStatus,
} from "./types";
import { SETUP_MOVE_PATH } from "./types";

/**
 * A stand-in for the move tools (the source) and the setup move routes (the target), for component tests (its
 * `postJson` and `getJson` go to the test client) and for working on the screens in development without a second
 * machine (api.ts). Never used by a build. It answers the spec's shapes (types.ts) and keeps its own state: a code
 * pairs after a couple of reads, copying goes up over a few reads, a switch walks its steps. Fictional data only.
 */

const GB = 1_000_000_000;
const MB = 1_000_000;

export const FAKE_CHECK_PHRASE = "harbor velvet summit thistle beacon coral";
export const FAKE_CODE = "tpmove1.eyJ2IjoxLCJtb3ZlSWQiOiJtb3ZfMDEifQ.Zm9vYmFyYmF6cXV4";
/** Codes the fake's setup route refuses, to show each error. */
export const FAKE_BAD_CODES = {
  incomplete: "tpmove1.broken",
  expired: "tpmove1.expired.Zm9v",
  notFresh: "tpmove1.notfresh.Zm9v",
  older: "tpmove1.older.Zm9v",
  tooSmall: "tpmove1.toosmall.Zm9v",
  unreachable: "tpmove1.unreachable.Zm9v",
};

export const fakePlan = (o: { multiNode?: boolean } = {}): MovePlan => ({
  sizeBytes: Math.round(12.6 * GB),
  sourceFreeBytes: 180 * GB,
  needsSourceBytes: Math.round(12.6 * GB),
  spaces: [
    { id: "spc_marketing", name: "Marketing", sandbox: "container", bytes: Math.round(7.2 * GB) },
    { id: "spc_field", name: "Field notes", sandbox: "container", bytes: Math.round(3.1 * GB) },
    { id: "spc_render", name: "Render farm", sandbox: "vm", bytes: Math.round(2.3 * GB) },
  ],
  notMoved: [
    { what: "Base images", why: "The other machine downloads its own." },
    { what: "Local models", why: "Download them again on the other machine." },
    { what: "/mnt/archive", why: "A shared host folder whose backup is off." },
  ],
  configDiffers: ["HTTPS certificate", "Trusted proxies"],
  blockers: o.multiNode
    ? [{ reason: "multi_node", detail: "Spaces run on 2 nodes: studio and render-02." }]
    : [],
  transports: [
    { transport: "direct", available: true },
    { transport: "s3", available: true },
    { transport: "file", available: true },
    { transport: "cloud", available: false, why: "Only TurnPanel Cloud runs a move through its storage." },
  ],
});

type Call = { path: string; input: unknown };

export function createFakeMove(
  o: {
    /** Reads before each step moves on (a target pairs, copying finishes, the switch walks a step). */
    ticks?: number;
    now?: () => number;
    multiNode?: boolean;
    /** The source already has this move (a resumed page). */
    initial?: Partial<Move> | null;
  } = {},
) {
  const ticks = o.ticks ?? 2;
  const now = o.now ?? (() => Date.parse("2026-11-13T10:00:00.000Z"));
  const calls: Call[] = [];
  let moves: Move[] = [];
  let reads = 0;
  let target: { state: SetupMoveStatus["state"]; reads: number; opened: SetupMoveOpened | null } = {
    state: "none",
    reads: 0,
    opened: null,
  };

  const iso = (ms: number) => new Date(ms).toISOString();
  const make = (transport: MoveTransport, p: Partial<Move> = {}): Move => ({
    id: "mov_01JD4N6Y2Q8V3M0K5C7R9T1W2X",
    state: "paired",
    transport,
    createdAt: iso(now()),
    createdBy: "usr_sam",
    target: null,
    awaitingConfirmation: false,
    progress: null,
    snapshots: [],
    switchAt: null,
    switchedAt: null,
    downtimeSeconds: null,
    undoUntil: null,
    undoHours: 24,
    movedTo: null,
    error: null,
    steps: [],
    ...p,
  });
  if (o.initial) moves = [make(o.initial.transport ?? "direct", o.initial)];

  const pairedTarget = {
    fingerprint: "SHA256:k3Y8hQ2m9fJ1xW0tPz7L4nV6bR5cD2aE8uG0iO3sT1y",
    platform: "linux",
    arch: "x86_64",
    address: "studio-2.example.net",
    turnpanelVersion: "0.0.0-nightly.90",
  };

  /** Moves a move on by one tick: pairing, copying, the switch's steps. */
  const advance = (m: Move): Move => {
    reads += 1;
    if (reads % ticks !== 0) return m;
    if (m.state === "paired" && !m.target && m.transport !== "file")
      return { ...m, target: pairedTarget, checkPhrase: FAKE_CHECK_PHRASE, awaitingConfirmation: true };
    if (m.state === "seeding") {
      const total = Math.round(12.6 * GB);
      const done = Math.min(total, (m.progress?.bytesDone ?? 0) + Math.round(4.2 * GB));
      if (done >= total)
        return {
          ...m,
          state: "ready_to_switch",
          progress: null,
          snapshots: [
            { id: "a1b2c3d4", phase: "seed", at: iso(now()), bytes: total, restoredAt: iso(now()) },
          ],
        };
      return {
        ...m,
        progress: {
          phase: "Copying the first full copy",
          bytesDone: done,
          bytesTotal: total,
          etaSeconds: 240,
        },
      };
    }
    if (m.state === "switching") {
      const order: MoveStep[] = ["quiescing", "final_snapshot", "target_starting", "address"];
      const done = m.steps.length;
      if (done < order.length)
        return { ...m, steps: [...m.steps, { step: order[done] as MoveStep, at: iso(now()), ok: true }] };
      return {
        ...m,
        state: "switched",
        switchedAt: iso(now()),
        movedTo: `https://${pairedTarget.address}`,
        downtimeSeconds: 184,
        undoUntil: iso(now() + 24 * 3600_000),
        steps: [...m.steps, { step: "switched", at: iso(now()), ok: true }],
        snapshots: [
          ...m.snapshots,
          { id: "e5f6a7b8", phase: "final", at: iso(now()), bytes: 41 * MB, restoredAt: iso(now()) },
        ],
      };
    }
    return m;
  };

  const find = (id: unknown) => {
    const m = moves.find((x) => x.id === id);
    if (!m) throw new ApiError("not_found", "There is no such move.");
    return m;
  };
  const put = (m: Move) => {
    moves = [m, ...moves.filter((x) => x.id !== m.id)];
    return m;
  };
  const wrong = () =>
    new ApiError("conflict", "The move changed in the meantime.", { reason: "wrong_state" });

  const tool = (name: string, input: Record<string, unknown>): unknown => {
    switch (name) {
      case "move.plan":
        return fakePlan({ multiNode: o.multiNode });
      case "move.list":
        moves = moves.map(advance);
        return { moves };
      case "move.get":
        return { move: put(advance(find(input.moveId))) };
      case "move.start": {
        if (o.multiNode)
          throw new ApiError("conflict", "This organization runs on more than one node.", {
            reason: "multi_node",
            nodes: ["studio", "render-02"],
          });
        const transport = (input.transport as MoveTransport) ?? "direct";
        const m =
          transport === "file"
            ? make("file", {
                state: "switched",
                switchedAt: iso(now()),
                undoUntil: iso(now() + 24 * 3600_000),
              })
            : make(transport);
        put(m);
        return { move: m, code: FAKE_CODE };
      }
      case "move.code":
        return { code: `${FAKE_CODE}2` };
      case "move.confirm": {
        const m = find(input.moveId);
        if (m.state !== "paired" || !m.awaitingConfirmation) throw wrong();
        const typed = String(input.checkPhrase ?? "")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, " ");
        if (typed !== FAKE_CHECK_PHRASE)
          throw new ApiError("invalid_input", "Those words don't match.", { reason: "bad_check_phrase" });
        return {
          move: put({
            ...m,
            state: "seeding",
            checkPhrase: undefined,
            awaitingConfirmation: false,
            progress: {
              phase: "Copying the first full copy",
              bytesDone: 0,
              bytesTotal: Math.round(12.6 * GB),
              etaSeconds: 420,
            },
          }),
        };
      }
      case "move.switch": {
        const m = find(input.moveId);
        if (m.state !== "ready_to_switch") throw wrong();
        if (input.at && input.at !== "now") return { move: put({ ...m, switchAt: String(input.at) }) };
        return { move: put({ ...m, state: "switching", switchAt: iso(now()), steps: [] }) };
      }
      case "move.cancel": {
        const m = find(input.moveId);
        if (!["paired", "seeding", "ready_to_switch"].includes(m.state)) throw wrong();
        return { move: put({ ...m, state: "cancelled" as MoveState }) };
      }
      case "move.undo": {
        const m = find(input.moveId);
        if (m.state !== "switched") throw wrong();
        return { move: put({ ...m, state: "rolled_back" as MoveState }) };
      }
      case "move.finish": {
        const m = find(input.moveId);
        if (m.state !== "switched") throw wrong();
        return { move: put({ ...m, state: "finished" as MoveState }) };
      }
      case "move.cleanup":
        return { removedBytes: Math.round(12.6 * GB) };
      default:
        throw new ApiError("not_found", `unexpected tool ${name}`);
    }
  };

  const setupOpen = (input: { code?: string }): SetupMoveOpened => {
    const code = String(input.code ?? "").trim();
    if (!code.startsWith("tpmove1.") || code === FAKE_BAD_CODES.incomplete)
      throw new ApiError("invalid_input", "That code isn't complete. Copy it again.");
    if (code === FAKE_BAD_CODES.expired)
      throw new ApiError(
        "not_found",
        "That code has expired or was replaced. Make a new one on the other machine.",
      );
    if (code === FAKE_BAD_CODES.notFresh)
      throw new ApiError("conflict", "This machine already has an organization.", { reason: "not_fresh" });
    if (code === FAKE_BAD_CODES.older)
      throw new ApiError("conflict", "This machine is older.", {
        reason: "target_older",
        need: "0.0.0-nightly.92",
      });
    if (code === FAKE_BAD_CODES.tooSmall)
      throw new ApiError("conflict", "Not enough space.", {
        reason: "too_small",
        needBytes: 15 * GB,
        freeBytes: 9 * GB,
      });
    if (code === FAKE_BAD_CODES.unreachable)
      throw new ApiError("unavailable", "The source can't be reached.", { reason: "source_unreachable" });
    const opened: SetupMoveOpened = {
      moveId: "mov_01JD4N6Y2Q8V3M0K5C7R9T1W2X",
      organization: { id: "wsp_northwind", name: "Northwind Studio" },
      source: "https://northwind.example.net",
      checkPhrase: FAKE_CHECK_PHRASE,
      spaces: [
        {
          id: "spc_marketing",
          name: "Marketing",
          sandbox: "container",
          bytes: Math.round(7.2 * GB),
          startsOnTarget: true,
        },
        {
          id: "spc_field",
          name: "Field notes",
          sandbox: "container",
          bytes: Math.round(3.1 * GB),
          startsOnTarget: true,
        },
        {
          id: "spc_render",
          name: "Render farm",
          sandbox: "vm",
          bytes: Math.round(2.3 * GB),
          startsOnTarget: false,
        },
      ],
      sizeBytes: Math.round(12.6 * GB),
      transport: "direct",
    };
    target = { state: "waiting_confirmation", reads: 0, opened };
    return opened;
  };

  const setupStatus = (): SetupMoveStatus => {
    const t = target;
    const base: SetupMoveStatus = {
      state: t.state,
      bytesDone: 0,
      bytesTotal: Math.round(12.6 * GB),
      snapshotsRestored: 0,
      error: null,
      ...(t.opened
        ? { moveId: t.opened.moveId, source: t.opened.source, organization: t.opened.organization }
        : {}),
    };
    if (t.state === "none" || t.state === "cancelled" || t.state === "switched") {
      if (t.state === "switched")
        return {
          ...base,
          movedFrom: { moveId: t.opened?.moveId ?? "", source: t.opened?.source ?? "", at: iso(now()) },
        };
      return base;
    }
    t.reads += 1;
    // The source confirms the phrase, then copying runs, the target waits, the switch happens on the source.
    const step = Math.floor(t.reads / ticks);
    if (step === 0)
      return {
        ...base,
        state: "waiting_confirmation",
        phase: "Waiting for you to confirm the words on the other machine",
      };
    if (step < 4)
      return {
        ...base,
        state: "seeding",
        phase: "Copying the first full copy",
        bytesDone: Math.min(base.bytesTotal, step * Math.round(4.2 * GB)),
      };
    if (step < 6)
      return { ...base, state: "ready", phase: "Ready", bytesDone: base.bytesTotal, snapshotsRestored: 1 };
    if (step < 8)
      return {
        ...base,
        state: "switching",
        phase: "Starting the organization here",
        bytesDone: base.bytesTotal,
        snapshotsRestored: 2,
      };
    target = { ...t, state: "switched" };
    return setupStatus();
  };

  const callTool = async (name: string, input: unknown): Promise<unknown> => {
    calls.push({ path: `/api/v1/tools/${name}`, input });
    return tool(name, (input ?? {}) as Record<string, unknown>);
  };
  /** Handlers for the test client's `tools`, one per move tool. */
  const tools = Object.fromEntries(
    [
      "move.plan",
      "move.start",
      "move.code",
      "move.confirm",
      "move.get",
      "move.list",
      "move.switch",
      "move.cancel",
      "move.undo",
      "move.finish",
      "move.cleanup",
    ].map((name) => [name, (input: unknown) => callTool(name, input)]),
  );

  return {
    calls,
    callTool,
    tools,
    moves: () => moves,
    async postJson(path: string, body: unknown): Promise<unknown> {
      calls.push({ path, input: body });
      const input = (body ?? {}) as Record<string, unknown>;
      if (path.startsWith("/api/v1/tools/")) return tool(path.slice("/api/v1/tools/".length), input);
      if (path === `${SETUP_MOVE_PATH}/open`) return setupOpen(input);
      if (path === `${SETUP_MOVE_PATH}/abandon`) {
        target = { state: "none", reads: 0, opened: null };
        return {};
      }
      throw new ApiError("not_found", `unexpected route ${path}`);
    },
    async getJson(path: string): Promise<unknown> {
      calls.push({ path, input: undefined });
      if (path === `${SETUP_MOVE_PATH}/eligibility`) return { eligible: true, personal: false, reason: null };
      if (path === SETUP_MOVE_PATH) return setupStatus();
      if (path === "/api/v1/setup") return { needsOwner: true };
      throw new ApiError("not_found", `unexpected route ${path}`);
    },
    /** The source cancels: the target's next status says so (section 5.4). */
    cancelFromSource() {
      target = { ...target, state: "cancelled" };
    },
  };
}

export type FakeMove = ReturnType<typeof createFakeMove>;

let shared: FakeMove | null = null;
/** One fake for the whole development session (api.ts), so state survives page changes. */
export function devFake(): FakeMove {
  shared ??= createFakeMove({ ticks: 3, now: () => Date.now() });
  return shared;
}
