import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { ApiError, type moveTools, newId } from "@turnpanel/api";
import type { ResticRepository, ResticRunner } from "../backups/restic.js";
import type { Database } from "../storage/database.js";
import {
  authKey,
  CODE_TTL_MS,
  checkAuth,
  checkPhrase,
  codeHash,
  decodeCode,
  ed25519Pair,
  encodeCode,
  fingerprint,
  movePassword,
  newSecret,
  parseAuthHeader,
  samePhrase,
  seal,
  signEd25519,
  verifyEd25519,
} from "./code.js";
import { restBackendResponse } from "./rest-backend.js";
import { type MoveRow, MoveStore } from "./store.js";

/**
 * The source of a move (migration.md): it drives the move and keeps its state. The target talks to it through the
 * signed routes below (section 3.2); the owner through the `move.*` tools.
 */

export type ServerMode =
  | { mode: "normal" }
  | { mode: "moving"; moveId: string }
  | { mode: "moved"; moveId: string; to: string; at: string };

export interface MoveSourceDeps {
  db: Database;
  dataDir: string;
  nodeId: string;
  version: string;
  now?: () => Date;
  secrets: {
    reveal(name: string): string | undefined;
    put(input: { name: string; value: string; by: string | null }): unknown;
    delete(name: string): boolean;
  };
  organization(): { id: string; name: string };
  /** Where the target may reach this machine, best first (section 3.1). */
  sourceUrls(): string[];
  /** A runner for a repository, with the backup engine's spawner (the user namespace where it has one). */
  restic(repo: ResticRepository): ResticRunner;
  /** The backup engine's snapshot (backups.md section 6) into the move's repository. */
  snapshot(o: { restic: ResticRunner; stagingKey: string; runId: string; tags: string[] }): Promise<{
    resticId: string;
    bytes: number;
    partial: boolean;
  }>;
  /** `s3`: one of the organization's backup targets as a repository, with its own password. */
  backupRepository?(targetId: string): {
    repo: ResticRepository;
    endpoint: string;
    region?: string;
    pathStyle?: boolean;
  };
  /** `cloud`: what `move_repository_file` names (section 4.4). */
  cloudRepository?(): { repo: ResticRepository; moveId?: string } | undefined;
  spaces(): { id: string; name: string; sandbox: string; bytes: number }[];
  /** Other nodes of the organization: a move takes a single-node organization (section 1.3). */
  otherNodes(): { id: string; name: string }[];
  airGapped(): boolean;
  /** This machine's critical health checks (section 6.3's gate compares the target's with them). */
  criticalChecks?(): Promise<string[]>;
  /** The settings that belong to this machine and differ from defaults (section 1.3). */
  machineSettings?(): string[];
  /** Section 6.1: stop jobs, automations and spaces. `resume` undoes it. */
  quiesce(moveId: string): Promise<void>;
  resume(): Promise<void>;
  /** The tunnel (addon.md section 7). */
  tunnel: { stop(): Promise<void>; start(): Promise<void> };
  /** The tunnel licence comes from the machine's configuration (TurnPanel Cloud): the address moves outside (section 8). */
  licenceFromConfig(): boolean;
  setMode(mode: ServerMode): void;
  audit(action: string, details: Record<string, unknown>, actor?: string): void;
  log?: { info(msg: string): void; warn(msg: string): void };
}

/** How often a waiting move takes a catch-up (section 5.1). */
export const CATCHUP_MS = 30 * 60 * 1000;
/** Section 5.1: a failed seed is tried again 10 and then 30 minutes later before the move fails. */
export const SEED_RETRY_MS = [10 * 60 * 1000, 30 * 60 * 1000];
/** The check phrase must be confirmed within 10 minutes of pairing (section 3.3). */
export const CONFIRM_MS = 10 * 60 * 1000;
/** The target's start and the address step each have 30 minutes (section 6.3, 6.4). */
export const SWITCH_STEP_MS = 30 * 60 * 1000;

/**
 * How long a move that ended before the switch (cancelled, failed, rolled back) keeps the secrets that let the target
 * ask `/state` and check the signed answer. Without them the target could never learn the move was over and waited
 * as "seeding" for ever (found 2026-11-13 on two real machines).
 */
export const ENDED_STATE_MS = 24 * 60 * 60 * 1000;
const ENDED_STATES: moveTools.MoveState[] = ["cancelled", "failed", "rolled_back"];

const STATE_ROUTES_OPEN: moveTools.MoveState[] = [
  "paired",
  "seeding",
  "ready_to_switch",
  "switching",
  "switched",
];

export class MoveSource {
  readonly store: MoveStore;
  private busy = new Set<string>();
  private lastCatchup = new Map<string, number>();
  private seedRetry = new Map<string, { failures: number; at: number }>();
  private startedAt = new Map<string, number>();
  /** This machine's critical checks, read at the start of the switch (section 6.3). */
  private sourceCritical: string[] = [];

  constructor(private readonly d: MoveSourceDeps) {
    this.store = new MoveStore(d.db, () => this.now());
  }

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  private secretOf(id: string): string {
    const s = this.d.secrets.reveal(`move.${id}.secret`);
    if (!s) throw new ApiError("conflict", "That move's secret is gone.", { reason: "wrong_state" });
    return s;
  }

  private keyOf(id: string): string {
    const k = this.d.secrets.reveal(`move.${id}.key`);
    if (!k) throw new ApiError("conflict", "That move's key is gone.", { reason: "wrong_state" });
    return k;
  }

  repoDir(id: string): string {
    return join(this.d.dataDir, "move", id, "repo");
  }

  // -- plan, start, code, confirm ----------------------------------------------------------------------------------

  plan(input: { transport?: moveTools.MoveTransport; targetId?: string } = {}): moveTools.MovePlanView {
    const spaces = this.d.spaces();
    const sizeBytes = spaces.reduce((n, s) => n + s.bytes, 0) + diskBytes(join(this.d.dataDir, "cluster.db"));
    const sourceFreeBytes = freeBytes(this.d.dataDir);
    const transport = input.transport ?? "direct";
    const local = transport === "direct" || transport === "file";
    const needsSourceBytes = local ? Math.ceil(sizeBytes * 1.2) : 0;
    const blockers: { reason: string; detail: string }[] = [];
    const others = this.d.otherNodes();
    if (others.length) {
      blockers.push({
        reason: "multi_node",
        detail: `This organization has other nodes (${others.map((n) => n.name).join(", ")}). Move them one at a time first.`,
      });
    }
    if (needsSourceBytes > sourceFreeBytes) {
      blockers.push({
        reason: "too_small",
        detail: "This machine needs more free space for the move's copy.",
      });
    }
    const active = this.store.active();
    if (active) blockers.push({ reason: "wrong_state", detail: "Another move is already under way." });
    const air = this.d.airGapped();
    const transports: moveTools.MovePlanView["transports"] = [
      { transport: "direct", available: true },
      { transport: "s3", available: Boolean(this.d.backupRepository) },
      { transport: "file", available: true },
      {
        transport: "cloud",
        available: !air && Boolean(this.d.cloudRepository?.()),
        ...(air ? { why: "This organization is air-gapped." } : {}),
      },
    ];
    return {
      sizeBytes,
      sourceFreeBytes,
      needsSourceBytes,
      spaces,
      notMoved: [
        {
          what: "This machine's settings (turnpanel.toml, listeners, certificates)",
          why: "They belong to the machine.",
        },
        {
          what: "Base images, models, caches and old logs",
          why: "The other machine downloads or makes its own.",
        },
        {
          what: "Shared host folders that aren't backed up",
          why: "Only folders with Back up this folder on move.",
        },
      ],
      configDiffers: this.d.machineSettings?.() ?? [],
      blockers,
      transports,
    };
  }

  async start(
    input: { transport: moveTools.MoveTransport; targetId?: string; undoHours?: number },
    personId: string,
  ): Promise<{ move: moveTools.Move; code: string }> {
    const plan = this.plan(input);
    const blocker = plan.blockers[0];
    if (blocker) throw new ApiError("conflict", blocker.detail, { reason: blocker.reason });
    if (input.transport === "cloud" && (this.d.airGapped() || !this.d.cloudRepository?.())) {
      throw new ApiError(
        "forbidden",
        "Moving through TurnPanel Cloud needs TurnPanel Cloud's control plane.",
        {
          reason: "transport_unavailable",
        },
      );
    }
    if (input.transport === "s3") {
      if (!input.targetId || !this.d.backupRepository) {
        throw new ApiError("invalid_input", "Name the backup target the move goes through.");
      }
      this.d.backupRepository(input.targetId);
    }
    const cloud = input.transport === "cloud" ? this.d.cloudRepository?.() : undefined;
    const id = cloud?.moveId ?? newId("move");
    const secret = newSecret();
    const key = ed25519Pair();
    this.d.secrets.put({ name: `move.${id}.secret`, value: secret, by: personId });
    this.d.secrets.put({ name: `move.${id}.key`, value: key.privateKey, by: personId });
    const now = this.now();
    const row = this.store.insert({
      id,
      state: "paired",
      transport: input.transport,
      backup_target_id: input.targetId ?? null,
      code_hash: codeHash(secret, id),
      code_expires_at: new Date(now.getTime() + CODE_TTL_MS).toISOString(),
      source_key: key.publicKey,
      undo_hours: input.undoHours ?? 24,
      created_at: now.toISOString(),
      created_by: personId,
    } as MoveRow);
    this.d.audit("move.created", { moveId: id, transport: input.transport }, personId);
    return { move: this.store.view(row), code: this.codeFor(row, secret) };
  }

  private codeFor(row: MoveRow, secret: string): string {
    return encodeCode({
      v: 1,
      moveId: row.id,
      org: this.d.organization().name,
      source: this.d.sourceUrls(),
      key: row.source_key,
      secret,
      transports: [row.transport],
      exp: Date.parse(row.code_expires_at),
    });
  }

  /** A new code (and secret and key); the old code stops working. Only before a target uses it (section 3.1). */
  rotateCode(id: string, personId: string): { code: string } {
    const row = this.store.require(id);
    if (row.state !== "paired" || row.paired_at) {
      throw new ApiError("conflict", "A machine already used this move's code.", {
        reason: "already_paired",
      });
    }
    const secret = newSecret();
    const key = ed25519Pair();
    this.d.secrets.put({ name: `move.${id}.secret`, value: secret, by: personId });
    this.d.secrets.put({ name: `move.${id}.key`, value: key.privateKey, by: personId });
    const next = this.store.patch(id, {
      code_hash: codeHash(secret, id),
      code_expires_at: new Date(this.now().getTime() + CODE_TTL_MS).toISOString(),
      source_key: key.publicKey,
    });
    this.d.audit("move.code_rotated", { moveId: id }, personId);
    return { code: this.codeFor(next, secret) };
  }

  confirm(id: string, phrase: string, personId: string): moveTools.Move {
    const row = this.store.require(id);
    if (row.state !== "paired" || !row.paired_at) {
      throw new ApiError("conflict", "No machine is waiting to be confirmed for this move.", {
        reason: "wrong_state",
      });
    }
    if (this.now().getTime() - Date.parse(row.paired_at) > CONFIRM_MS) {
      this.unpair(row);
      throw new ApiError(
        "conflict",
        "That took too long. Show the move's code again and start over on the other machine.",
        {
          reason: "wrong_state",
        },
      );
    }
    if (!samePhrase(phrase, checkPhrase(this.secretOf(id), id))) {
      throw new ApiError("invalid_input", "Those words aren't the ones the other machine shows.", {
        reason: "bad_check_phrase",
      });
    }
    const next = this.store.transition(id, row.transport === "file" ? "paired" : "seeding", {
      confirmed_at: this.now().toISOString(),
    });
    this.d.audit("move.confirmed", { moveId: id }, personId);
    return this.store.view(next);
  }

  /** A pairing not confirmed in time goes back to a fresh code (section 3.3). */
  private unpair(row: MoveRow): void {
    this.store.patch(row.id, { paired_at: null, target_key: null, target_box_key: null, target_info: null });
  }

  get(id: string): moveTools.Move {
    const row = this.store.require(id);
    const phrase = row.paired_at && !row.confirmed_at ? checkPhrase(this.secretOf(id), id) : undefined;
    return this.store.view(row, phrase ? { checkPhrase: phrase } : {});
  }

  list(): moveTools.Move[] {
    return this.store.list().map((r) => this.store.view(r));
  }

  // -- the target's routes (sections 3.2 to 6) ------------------------------------------------------------------------

  /** Checks a target request's signatures (section 3.2) and answers its move, or throws a bare 401. */
  verify(
    req: { method: string; path: string; body: Buffer | string; headers: Headers },
    opts: { hello?: boolean; endedOk?: boolean } = {},
  ): MoveRow {
    const fail = () => new ApiError("unauthenticated", "Unauthorized.");
    const auth = req.headers.get("authorization") ?? undefined;
    const a = parseAuthHeader(auth);
    if (!a) throw fail();
    const row = this.store.get(a.moveId);
    if (!row) throw fail();
    const open =
      STATE_ROUTES_OPEN.includes(row.state) || (opts.endedOk === true && ENDED_STATES.includes(row.state));
    if (!open) throw fail();
    if (row.state === "paired" && Date.parse(row.code_expires_at) < this.now().getTime()) throw fail();
    const secret = this.d.secrets.reveal(`move.${row.id}.secret`);
    if (!secret) throw fail();
    if (!checkAuth(authKey(secret, row.id), a, req, this.now().getTime())) throw fail();
    if (!this.store.useNonce(row.id, a.nonce)) throw fail();
    if (!opts.hello) {
      if (
        !row.target_key ||
        !verifyEd25519(
          row.target_key,
          auth as string,
          req.headers.get("x-turnpanel-move-target") ?? undefined,
        )
      ) {
        throw fail();
      }
    }
    return row;
  }

  /** `POST /api/v1/move/hello` (section 3.3). Answers the body and its signature. */
  hello(
    row: MoveRow,
    input: moveTools.MoveHelloInput,
    from: string | undefined,
  ): { body: string; signature: string } {
    if (row.paired_at && row.target_key && row.target_key !== input.targetKey) {
      throw new ApiError("conflict", "Another machine already used this move's code.", {
        reason: "already_paired",
      });
    }
    if (row.state !== "paired") {
      if (row.target_key !== input.targetKey) {
        throw new ApiError("conflict", "Another machine already used this move's code.", {
          reason: "already_paired",
        });
      }
    }
    if (compareVersions(input.turnpanelVersion, this.d.version) < 0) {
      throw new ApiError(
        "conflict",
        `The other machine runs TurnPanel ${input.turnpanelVersion}; it needs ${this.d.version} or newer.`,
        {
          reason: "target_older",
          need: this.d.version,
        },
      );
    }
    const plan = this.plan({ transport: row.transport });
    if (input.freeBytes < plan.sizeBytes * 1.2) {
      throw new ApiError("conflict", "The other machine hasn't enough free space for this organization.", {
        reason: "too_small",
        needBytes: Math.ceil(plan.sizeBytes * 1.2),
        freeBytes: input.freeBytes,
      });
    }
    const secret = this.secretOf(row.id);
    const info: NonNullable<moveTools.Move["target"]> = {
      fingerprint: fingerprint(input.targetKey),
      platform: input.platform,
      arch: input.arch,
      turnpanelVersion: input.turnpanelVersion,
      ...(from ? { address: from } : {}),
      ...(input.publicAddresses ? { publicAddresses: input.publicAddresses } : {}),
    };
    if (!row.paired_at) {
      this.store.patch(row.id, {
        paired_at: this.now().toISOString(),
        target_key: input.targetKey,
        target_box_key: input.targetBoxKey,
        target_info: JSON.stringify(info),
      });
      this.d.audit("move.paired", {
        moveId: row.id,
        fingerprint: info.fingerprint,
        platform: info.platform,
        from,
      });
    }
    const answer: moveTools.MoveHelloAnswer = {
      moveId: row.id,
      organization: this.d.organization(),
      sizeBytes: plan.sizeBytes,
      spaces: plan.spaces.map((s) => ({
        ...s,
        startsOnTarget:
          s.sandbox === "vm"
            ? input.sandbox.vms
            : s.sandbox === "container"
              ? input.sandbox.containers
              : true,
      })),
      transport: row.transport,
      ...this.repositoryFor(row, input.targetBoxKey),
      checkPhrase: checkPhrase(secret, row.id),
    };
    return this.signed(row, answer);
  }

  private repositoryFor(
    row: MoveRow,
    boxKey: string,
  ): { repository?: moveTools.MoveHelloAnswer["repository"] } {
    if (row.transport === "direct" || row.transport === "file") return { repository: { kind: "rest" } };
    if (row.transport === "s3" && row.backup_target_id && this.d.backupRepository) {
      const b = this.d.backupRepository(row.backup_target_id);
      const payload = { repository: b.repo.repository, s3: b.repo.s3 ?? null };
      return { repository: { kind: "s3", sealed: seal(boxKey, JSON.stringify(payload)) } };
    }
    return {};
  }

  private signed(row: MoveRow, answer: unknown): { body: string; signature: string } {
    const body = JSON.stringify(answer);
    return { body, signature: signEd25519(this.keyOf(row.id), body) };
  }

  /** `GET /api/v1/move/state` (section 5.2). */
  state(row: MoveRow): { body: string; signature: string } {
    const answer: moveTools.MoveStateAnswer = {
      state: row.state,
      confirmed: Boolean(row.confirmed_at),
      snapshots: this.store.snapshots(row),
      switchAt: row.switch_at,
      switchRequested: Boolean(row.switch_requested_at && row.final_snapshot),
      finalSnapshot: row.final_snapshot,
      undoRequested: Boolean(row.undo_requested_at),
      sourceCritical: this.sourceCritical,
    };
    return this.signed(row, answer);
  }

  /** `POST /api/v1/move/progress`: the target restored a snapshot. */
  async progress(
    row: MoveRow,
    input: { restoredSnapshot: string; bytes: number; errors: string[] },
  ): Promise<void> {
    if (input.errors.length) {
      const message = input.errors.join("; ");
      if (row.state === "switching") await this.rollback(row.id, "restore_failed", message);
      else if (["paired", "seeding", "ready_to_switch"].includes(row.state)) {
        const failed = this.store.transition(row.id, "failed", {
          error_code: "restore_failed",
          error_message: message,
          finished_at: this.now().toISOString(),
          progress: null,
        });
        this.d.log?.warn(`Receiving ${row.id} failed: ${message}`);
        await this.release(failed);
      }
      return;
    }
    const next = this.store.markRestored(row.id, input.restoredSnapshot);
    if (next.state === "seeding") this.store.transition(row.id, "ready_to_switch");
  }

  /** `POST /api/v1/move/started` (section 6.3): the target's health gate. */
  async started(
    row: MoveRow,
    input: {
      healthy: boolean;
      checks?: { id: string; status: string }[];
      spaces?: { id: string; started: boolean }[];
    },
  ): Promise<{ body: string; signature: string }> {
    if (row.state !== "switching") return this.signed(row, { startTunnel: false, state: row.state });
    if (!input.healthy) {
      this.store.step(row.id, "target_starting", false);
      const failing = (input.checks ?? []).filter((c) => c.status === "critical").map((c) => c.id);
      await this.rollback(
        row.id,
        "health_gate",
        `The other machine didn't pass its health checks${failing.length ? ` (${failing.join(", ")})` : ""}.`,
      );
      return this.signed(row, { startTunnel: false, state: "rolled_back" });
    }
    this.store.step(row.id, "target_starting");
    if (this.d.licenceFromConfig()) {
      // TurnPanel Cloud moves the address (section 6.4); `move address-done` carries on. The source waits in the
      // `address` step, which is what the control plane waits for (until 2026-11-14 the wait read target_starting).
      this.store.step(row.id, "address");
      this.startedAt.set(row.id, this.now().getTime());
      return this.signed(row, { startTunnel: false, state: "switching" });
    }
    await this.d.tunnel
      .stop()
      .catch((e: unknown) => this.d.log?.warn(`Stopping the tunnel: ${(e as Error).message}`));
    const done = this.finishSwitch(row.id);
    return this.signed(row, { startTunnel: true, state: done.state });
  }

  /** `turnpanel move address-done` (section 6.4): the address was moved outside TurnPanel. */
  addressDone(id: string): moveTools.Move {
    const row = this.store.require(id);
    if (row.state !== "switching")
      throw new ApiError("conflict", "That move isn't switching.", { reason: "wrong_state" });
    return this.store.view(this.finishSwitch(id));
  }

  private finishSwitch(id: string): MoveRow {
    const waiting = this.store.steps(this.store.require(id)).at(-1)?.step === "address";
    const row = waiting ? this.store.require(id) : this.store.step(id, "address");
    const now = this.now();
    const requested = row.switch_requested_at ? Date.parse(row.switch_requested_at) : now.getTime();
    const info = row.target_info
      ? (JSON.parse(row.target_info) as { address?: string; publicAddresses?: string[] })
      : {};
    const to = this.d.sourceUrls()[0] ?? info.publicAddresses?.[0] ?? info.address ?? "the other machine";
    const next = this.store.transition(id, "switched", {
      switched_at: now.toISOString(),
      downtime_seconds: Math.round((now.getTime() - requested) / 1000),
      undo_until: new Date(now.getTime() + row.undo_hours * 3600 * 1000).toISOString(),
      moved_to: to,
    });
    this.store.step(id, "switched");
    this.d.setMode({ mode: "moved", moveId: id, to, at: now.toISOString() });
    this.d.audit("move.switched", {
      moveId: id,
      snapshot: row.final_snapshot,
      downtimeSeconds: next.downtime_seconds,
    });
    return this.store.require(id);
  }

  /** `POST /api/v1/move/undone`: the target stopped its copy for an undo (section 7.2). */
  async undone(row: MoveRow): Promise<void> {
    if (row.state !== "switched" || !row.undo_requested_at) return;
    await this.comeBack(row.id, "undo");
  }

  /** The local repository's read-only REST route (section 4.1). */
  restic(row: MoveRow, method: string, path: string, headers: Headers): Response {
    if (!["seeding", "ready_to_switch", "switching"].includes(row.state))
      return new Response(null, { status: 401 });
    if (row.transport !== "direct") return new Response(null, { status: 404 });
    return restBackendResponse(this.repoDir(row.id), method, path, {
      range: headers.get("range"),
      accept: headers.get("accept"),
    });
  }

  // -- snapshots -----------------------------------------------------------------------------------------------------

  private runner(row: MoveRow): ResticRunner {
    const password = movePassword(this.secretOf(row.id), row.id);
    if (row.transport === "direct" || row.transport === "file") {
      return this.d.restic({ repository: this.repoDir(row.id), password });
    }
    if (row.transport === "s3" && row.backup_target_id && this.d.backupRepository) {
      return this.d.restic(this.d.backupRepository(row.backup_target_id).repo);
    }
    const cloud = this.d.cloudRepository?.();
    if (!cloud)
      throw new ApiError("conflict", "The move's repository isn't available.", {
        reason: "transport_unavailable",
      });
    return this.d.restic({ ...cloud.repo, password });
  }

  private async ensureRepository(row: MoveRow): Promise<ResticRunner> {
    const r = this.runner(row);
    if (row.transport === "direct" || row.transport === "file") {
      mkdirSync(join(this.d.dataDir, "move", row.id), { recursive: true, mode: 0o700 });
      if (!(await r.exists())) await r.init();
    } else if (row.transport === "cloud") {
      if (!(await r.exists())) await r.init();
    } else if (row.transport === "s3" && !row.s3_key_id) {
      // The backup target's repository, with a key slot for the move's password (section 4.2).
      const keyId = await r.keyAdd(movePassword(this.secretOf(row.id), row.id), {
        host: this.d.nodeId,
        user: "move",
      });
      this.store.patch(row.id, { s3_key_id: keyId });
    }
    return r;
  }

  /** Takes one snapshot of the move (section 4) and records it. */
  async takeSnapshot(id: string, phase: "seed" | "catchup" | "final"): Promise<moveTools.MoveSnapshot> {
    const row = this.store.require(id);
    const restic = await this.ensureRepository(row);
    this.store.patch(id, {
      progress: JSON.stringify({ phase: `snapshot:${phase}`, bytesDone: 0, bytesTotal: 0, etaSeconds: null }),
    });
    const snap = await this.d.snapshot({
      restic,
      stagingKey: `move-${id}`,
      runId: id,
      tags: [`move:${id}`, `phase:${phase}`],
    });
    const s: moveTools.MoveSnapshot = {
      id: snap.resticId,
      phase,
      at: this.now().toISOString(),
      bytes: snap.bytes,
      restoredAt: null,
    };
    this.store.addSnapshot(id, s);
    this.store.patch(id, { progress: null });
    this.lastCatchup.set(id, this.now().getTime());
    return s;
  }

  // -- the switch ---------------------------------------------------------------------------------------------------

  switch(id: string, at: string | undefined, personId: string): moveTools.Move {
    const row = this.store.require(id);
    if (row.state !== "ready_to_switch") {
      throw new ApiError("conflict", "The other machine isn't ready yet.", {
        reason: "wrong_state",
        state: row.state,
      });
    }
    const when = at && at !== "now" ? new Date(at) : this.now();
    if (Number.isNaN(when.getTime())) throw new ApiError("invalid_input", "That isn't a time.");
    const next = this.store.patch(id, { switch_at: when.toISOString() });
    this.d.audit("move.switch_requested", { moveId: id, at: when.toISOString() }, personId);
    if (when.getTime() <= this.now().getTime()) void this.runSwitch(id);
    return this.store.view(next);
  }

  /** Section 6, steps 1 and 2; the target does 3; `started` and `addressDone` do 4. */
  async runSwitch(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    try {
      this.sourceCritical = (await this.d.criticalChecks?.().catch(() => [])) ?? [];
      const row = this.store.transition(id, "switching");
      this.d.setMode({ mode: "moving", moveId: id });
      await this.d.quiesce(id);
      this.store.step(id, "quiescing");
      const snap = await this.takeSnapshot(id, "final");
      this.store.step(id, "final_snapshot");
      this.store.patch(id, {
        final_snapshot: snap.id,
        switch_requested_at: row.switch_requested_at ?? this.now().toISOString(),
      });
      this.startedAt.set(id, this.now().getTime());
    } catch (e) {
      await this.rollback(id, "snapshot_failed", (e as Error).message);
    } finally {
      this.busy.delete(id);
    }
  }

  /** Section 7.1: the switch failed; this machine is the organization again. */
  async rollback(id: string, code: string, message: string): Promise<void> {
    const row = this.store.require(id);
    if (row.state !== "switching") return;
    this.store.transition(id, "rolled_back", { error_code: code, error_message: message, progress: null });
    this.d.audit("move.rolled_back", { moveId: id, reason: code, message });
    await this.comeBackServices();
  }

  private async comeBackServices(): Promise<void> {
    this.d.setMode({ mode: "normal" });
    await this.d
      .resume()
      .catch((e: unknown) => this.d.log?.warn(`Resuming after the move: ${(e as Error).message}`));
    if (!this.d.licenceFromConfig()) {
      await this.d.tunnel
        .start()
        .catch((e: unknown) => this.d.log?.warn(`Starting the tunnel: ${(e as Error).message}`));
    }
  }

  private async comeBack(id: string, why: "undo"): Promise<void> {
    this.store.transition(id, "rolled_back", {
      error_code: null,
      error_message: null,
      finished_at: this.now().toISOString(),
    });
    this.d.audit("move.undone", { moveId: id, why });
    await this.comeBackServices();
  }

  /**
   * The `file` transport (section 4.3): taking the file is the final snapshot. The source goes quiet, writes the
   * move's repository as a `.tpmove` and enters moved mode; the undo is this machine coming back.
   */
  async exportFile(
    id: string,
    out: string,
    personId: string | null,
  ): Promise<{ file: string; bytes: number }> {
    const row = this.store.require(id);
    if (row.transport !== "file")
      throw new ApiError("conflict", "That move doesn't go by file.", { reason: "wrong_state" });
    if (row.state !== "paired")
      throw new ApiError("conflict", "That move's file was already made.", { reason: "wrong_state" });
    const where = unusableFileOut(out);
    if (where) throw new ApiError("invalid_input", where, { reason: "bad_path" });
    this.store.transition(id, "switching", { switch_requested_at: this.now().toISOString() });
    this.d.setMode({ mode: "moving", moveId: id });
    try {
      await this.d.quiesce(id);
      this.store.step(id, "quiescing");
      const snap = await this.takeSnapshot(id, "final");
      this.store.step(id, "final_snapshot");
      this.store.patch(id, { final_snapshot: snap.id });
      const { tar } = await import("./target.js");
      await tar(
        this.repoDir(id),
        { moveId: id, organization: this.d.organization(), snapshot: snap.id, bytes: snap.bytes },
        out,
      );
      this.store.step(id, "target_starting");
      this.finishSwitch(id);
      this.d.audit("move.exported", { moveId: id, bytes: diskBytes(out) }, personId ?? undefined);
      return { file: out, bytes: diskBytes(out) };
    } catch (e) {
      await this.rollback(id, "snapshot_failed", (e as Error).message);
      throw e;
    }
  }

  // -- cancel, undo, finish, cleanup ----------------------------------------------------------------------------------

  async cancel(id: string, personId: string): Promise<moveTools.Move> {
    const row = this.store.require(id);
    if (!["paired", "seeding", "ready_to_switch"].includes(row.state)) {
      throw new ApiError("conflict", "A move can only be cancelled before the switch.", {
        reason: "wrong_state",
      });
    }
    const next = this.store.transition(id, "cancelled", {
      finished_at: this.now().toISOString(),
      progress: null,
    });
    this.d.audit("move.cancelled", { moveId: id }, personId);
    await this.release(next);
    return this.store.view(next);
  }

  async undo(id: string, targetOff: boolean, personId: string): Promise<moveTools.Move> {
    const row = this.store.require(id);
    if (row.state !== "switched" || (row.undo_until && Date.parse(row.undo_until) < this.now().getTime())) {
      throw new ApiError("conflict", "This move can no longer be undone.", { reason: "wrong_state" });
    }
    this.store.patch(id, { undo_requested_at: this.now().toISOString() });
    this.d.audit("move.undo_requested", { moveId: id, targetOff }, personId);
    if (targetOff || row.transport === "file") await this.comeBack(id, "undo");
    return this.store.view(this.store.require(id));
  }

  async finish(id: string, personId: string | null): Promise<moveTools.Move> {
    const row = this.store.require(id);
    if (row.state !== "switched")
      throw new ApiError("conflict", "Only a switched move can be finished.", { reason: "wrong_state" });
    const next = this.store.transition(id, "finished", { finished_at: this.now().toISOString() });
    this.d.audit("move.finished", { moveId: id }, personId ?? undefined);
    await this.release(next);
    return this.store.view(next);
  }

  /** Section 7.3: deleting what a finished move left. The data folder goes aside at the next start (`.move-cleanup`). */
  cleanup(id: string, confirmName: string, personId: string): { removedBytes: number } {
    const row = this.store.require(id);
    if (row.state !== "finished")
      throw new ApiError("conflict", "Finish the move first.", { reason: "wrong_state" });
    if (confirmName.trim() !== this.d.organization().name) {
      throw new ApiError("invalid_input", "Type the organization's name exactly to confirm.");
    }
    const removedBytes = diskBytes(this.d.dataDir);
    writeMarker(this.d.dataDir, id);
    this.d.audit("move.cleanup", { moveId: id, removedBytes }, personId);
    return { removedBytes };
  }

  /**
   * Removes the move's local repository, its `s3` key slot and its secrets (section 5.4, 7.3). A move that ended before
   * its switch keeps its secrets for ENDED_STATE_MS, so the target can still ask `/state`; the loop deletes them later.
   */
  private async release(row: MoveRow): Promise<void> {
    rmSync(join(this.d.dataDir, "move", row.id), { recursive: true, force: true });
    if (row.transport === "s3" && row.s3_key_id) {
      await this.runner(row)
        .keyRemove(row.s3_key_id)
        .catch((e: unknown) => this.d.log?.warn(`Removing the move's key slot: ${(e as Error).message}`));
    }
    if (ENDED_STATES.includes(row.state)) return;
    this.forget(row.id);
  }

  private forget(id: string): void {
    this.d.secrets.delete(`move.${id}.secret`);
    this.d.secrets.delete(`move.${id}.key`);
  }

  /** The secrets of moves that ended before their switch, kept for `/state`, go once the target had a day to ask. */
  private forgetEnded(now: number): void {
    for (const row of this.store.list()) {
      if (!ENDED_STATES.includes(row.state) || !row.finished_at) continue;
      if (now - Date.parse(row.finished_at) < ENDED_STATE_MS) continue;
      if (this.d.secrets.reveal(`move.${row.id}.secret`)) this.forget(row.id);
    }
  }

  // -- the loop -----------------------------------------------------------------------------------------------------

  /** Called every 15 seconds or so: seeds, catches up, runs a scheduled switch, times steps out, ends undo windows. */
  async tick(): Promise<void> {
    this.forgetEnded(this.now().getTime());
    const row = this.store.active();
    if (!row || this.busy.has(row.id)) return;
    const now = this.now().getTime();
    try {
      if (
        row.state === "paired" &&
        row.paired_at &&
        !row.confirmed_at &&
        now - Date.parse(row.paired_at) > CONFIRM_MS
      ) {
        this.unpair(row);
      } else if (row.state === "seeding" && this.store.snapshots(row).length === 0) {
        if ((this.seedRetry.get(row.id)?.at ?? 0) > now) return;
        this.busy.add(row.id);
        await this.takeSnapshot(row.id, "seed").finally(() => this.busy.delete(row.id));
      } else if (row.state === "ready_to_switch") {
        if (row.switch_at && Date.parse(row.switch_at) <= now) {
          await this.runSwitch(row.id);
        } else if (now - (this.lastCatchup.get(row.id) ?? now) >= CATCHUP_MS) {
          this.busy.add(row.id);
          await this.takeSnapshot(row.id, "catchup").finally(() => this.busy.delete(row.id));
        }
      } else if (row.state === "switching") {
        const since = this.startedAt.get(row.id) ?? Date.parse(row.updated_at);
        if (now - since > SWITCH_STEP_MS) {
          const waitingFor = this.store.steps(row).some((s) => s.step === "target_starting")
            ? "address_transfer"
            : "health_gate";
          await this.rollback(row.id, waitingFor, "The other machine didn't finish starting in time.");
        }
      } else if (
        row.state === "switched" &&
        row.undo_until &&
        Date.parse(row.undo_until) < now &&
        !row.undo_requested_at
      ) {
        await this.finish(row.id, null);
      }
    } catch (e) {
      const retry = this.seedRetry.get(row.id) ?? { failures: 0, at: 0 };
      const wait = SEED_RETRY_MS[retry.failures];
      if (row.state === "seeding" && wait !== undefined) {
        this.seedRetry.set(row.id, { failures: retry.failures + 1, at: now + wait });
      } else if (row.state === "seeding") {
        this.store.transition(row.id, "failed", {
          error_code: "snapshot_failed",
          error_message: (e as Error).message,
          finished_at: this.now().toISOString(),
        });
        await this.release(this.store.require(row.id));
      }
      this.d.log?.warn(`The move ${row.id}: ${(e as Error).message}`);
    }
  }

  /** At start: a move that was switching when the process stopped is rolled back; a switched one stays moved. */
  /**
   * At start, on a machine an organization moved to (`moved_from`) before the target forgot the source's moves: those
   * copied rows (one of them "switching" for good) are dropped, or every later move from here is refused as "already
   * under way" (found 2026-11-14 on a TurnPanel Cloud computer).
   */
  forgetCopiedMoves(movedFromAt: string | null | undefined): void {
    if (!movedFromAt) return;
    for (const id of this.store.forgetBefore(movedFromAt)) {
      this.d.secrets.delete(`move.${id}.secret`);
      this.d.secrets.delete(`move.${id}.key`);
    }
  }

  restoreMode(): void {
    // The newest move, finished ones too: a finished source has moved for good (until `move cleanup`), and must not
    // come back to life at a restart.
    const row = this.store.latest();
    if (!row) return;
    if (row.state === "switched" || row.state === "finished") {
      this.d.setMode({ mode: "moved", moveId: row.id, to: row.moved_to ?? "", at: row.switched_at ?? "" });
    }
  }
}

/**
 * Why a `.tpmove` can't go to `out`, or undefined. The server writes it, and turnpanel.service runs with PrivateTmp:
 * its /tmp and /var/tmp are its own, invisible to the admin and deleted when the service stops (found 2026-11-13: an
 * export "wrote /var/tmp/x.tpmove" that nobody could see, the organization already moved). A relative path would be
 * the server's working folder, not the admin's.
 */
export function unusableFileOut(
  out: string,
  mountinfo: () => string = () => readFileSync("/proc/self/mountinfo", "utf8"),
): string | undefined {
  if (!isAbsolute(out))
    return `Give the file's full path (${out} isn't one): the server writes it, not this shell.`;
  let info = "";
  try {
    info = mountinfo();
  } catch {
    return undefined;
  }
  // mountinfo: id parent major:minor root mount-point ...; a private /tmp is a bind of a folder, so its root isn't "/".
  const privateTmp = info
    .split("\n")
    .map((l) => l.split(" "))
    .filter((f) => (f[4] === "/tmp" || f[4] === "/var/tmp") && f[3] !== undefined && f[3] !== "/")
    .map((f) => f[4] as string);
  const under = privateTmp.find((m) => out === m || out.startsWith(`${m}/`));
  return under
    ? `TurnPanel's server has its own private ${under}, which you can't see and which goes when it stops. Choose another folder for the file, such as /var/lib/turnpanel-moves/.`
    : undefined;
}

/** The marker `cleanup` leaves: the next start moves the data folder aside and starts fresh. */
export const CLEANUP_MARKER = ".move-cleanup";

function writeMarker(dataDir: string, moveId: string): void {
  // Read by `applyMoveCleanup` at the next start (main.ts).
  writeFileSync(join(dataDir, CLEANUP_MARKER), moveId, { mode: 0o600 });
}

/**
 * At start, before anything opens the data folder (main.ts): `move.cleanup` left its marker, so the old organization
 * is deleted and this machine starts fresh (section 7.3). What can't be removed yet (members' files) is set aside.
 */
export function applyMoveCleanup(
  dataDir: string,
  setAside: (path: string, root: string) => void,
): string | undefined {
  const marker = join(dataDir, CLEANUP_MARKER);
  if (!existsSync(marker)) return undefined;
  const moveId = readFileSync(marker, "utf8").trim();
  const aside = join(dataDir, `.moved-${moveId}`);
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dataDir)) {
    if (name.startsWith(".moved-")) continue;
    renameSync(join(dataDir, name), join(aside, name));
  }
  setAside(aside, dataDir);
  return moveId;
}

/** Free bytes on the file system holding `path`. */
export function freeBytes(path: string): number {
  try {
    const s = statfsSync(path);
    return s.bavail * s.bsize;
  } catch {
    return 0;
  }
}

/** Bytes under a path (files only, links not followed). */
export function diskBytes(path: string): number {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory()) return st.isFile() ? st.size : 0;
    let n = 0;
    for (const e of readdirSync(path)) n += diskBytes(join(path, e));
    return n;
  } catch {
    return 0;
  }
}

/** -1, 0 or 1, comparing dotted versions with pre-release tails (0.0.0-nightly.86 < 0.0.0-nightly.89). */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i];
    const q = y[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === "number" && typeof q === "number") return p < q ? -1 : 1;
    return String(p) < String(q) ? -1 : 1;
  }
  return 0;
}

export { decodeCode };
