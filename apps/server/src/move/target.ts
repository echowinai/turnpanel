import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { arch as osArch, platform as osPlatform } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApiError, type moveTools } from "@turnpanel/api";
import type { ResticRepository, ResticRunner } from "../backups/restic.js";
import {
  installSnapshotSpaces,
  markStagingReady,
  rekeyNode,
  removeOrSetAside,
  SNAPSHOT_SECRET_KEY,
  stagingFolder,
} from "../backups/setup-restore.js";
import { Database } from "../storage/database.js";
import {
  authHeader,
  authKey,
  type CodePayload,
  decodeCode,
  ed25519Pair,
  type KeyPair,
  movePassword,
  open,
  signEd25519,
  verifyEd25519,
  x25519Pair,
} from "./code.js";
import { startMoveProxy } from "./proxy.js";
import { compareVersions, freeBytes } from "./source.js";

/**
 * The target of a move (migration.md sections 3.3, 5, 6.3, 7): a fresh install that pulls the organization from the
 * source, restores each snapshot into `<data>/.move-staging/`, takes over at the switch (put in place at the next
 * start, as setup's restore is), checks itself, and stops again for an undo.
 */

export const MOVE_STAGING = ".move-staging";
/** In the organization's data folder after the switch: what the target needs to talk to the source. */
export const MOVE_TARGET_FILE = ".move-target.json";

type Status = moveTools.SetupMoveStatus;

interface TargetState {
  moveId: string;
  code: CodePayload;
  source: string;
  targetKey: KeyPair;
  boxKey: KeyPair;
  transport: moveTools.MoveTransport;
  organization: { id: string; name: string };
  checkPhrase: string;
  spaces?: moveTools.SetupMoveOpened["spaces"];
  sealedRepository?: string;
  restored: string[];
  status: Status["state"];
  error: string | null;
  bytesDone: number;
  bytesTotal: number;
  phase?: string;
  /** After the switch. */
  movedAt?: string;
  /** The source's critical checks at the switch (the gate ignores those). */
  sourceCritical?: string[];
  startTunnel?: boolean;
}

export interface MoveTargetDeps {
  dataDir: string;
  version: string;
  fresh(): boolean;
  personal?(): boolean;
  nodeSecretKey(): Buffer;
  restic(repo: ResticRepository): ResticRunner;
  sandbox(): { containers: boolean; vms: boolean };
  publicAddresses?(): string[];
  /**
   * `cloud`: the repository TurnPanel Cloud's agent gives this machine (`move_repository_file`, section 4.4), with
   * its own read-only credentials, refreshed for the move's whole life. Read before each restore.
   */
  cloudRepository?(): { repo: ResticRepository; moveId?: string } | undefined;
  fetch?: typeof fetch;
  /** Exit with 75 so the service starts the server again, which puts the staged organization in place. */
  restart(): void;
  /** After the switch (section 6.3): `turnpanel doctor` with nothing critical, spaces started, databases checked. */
  health?(): Promise<{
    healthy: boolean;
    checks: { id: string; status: string; detail?: string }[];
    spaces: { id: string; started: boolean }[];
  }>;
  startTunnel?(): Promise<void>;
  /** For an undo or a rollback after the switch: stop the organization here (section 7). */
  stopOrganization?(): Promise<void>;
  pollMs?: number;
  /**
   * How long the health gate gives a just-started organization to settle (default 2 minutes), checking again every
   * `gateRetryMs` (10 seconds) while something new is critical.
   */
  gateSettleMs?: number;
  gateRetryMs?: number;
  log?: { info(msg: string): void; warn(msg: string): void };
}

class ReceiveRefusal extends Error {}

export class MoveTarget {
  private st: TargetState | undefined;
  private timer: NodeJS.Timeout | undefined;
  private working = false;
  private cancelRequested = false;
  private activeAbort: AbortController | undefined;

  constructor(private readonly d: MoveTargetDeps) {
    this.st = this.load();
  }

  private get staging(): string {
    return join(this.d.dataDir, MOVE_STAGING);
  }

  private stateFile(): string {
    return join(this.staging, "target.json");
  }

  private load(): TargetState | undefined {
    for (const file of [this.stateFile(), join(this.d.dataDir, MOVE_TARGET_FILE)]) {
      if (existsSync(file)) {
        try {
          return JSON.parse(readFileSync(file, "utf8")) as TargetState;
        } catch {
          // A broken file: as if no move.
        }
      }
    }
    return undefined;
  }

  private save(): void {
    if (!this.st) return;
    const after = existsSync(join(this.d.dataDir, MOVE_TARGET_FILE)) && !existsSync(this.staging);
    const file = after ? join(this.d.dataDir, MOVE_TARGET_FILE) : this.stateFile();
    mkdirSync(after ? this.d.dataDir : this.staging, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(this.st), { mode: 0o600 });
  }

  status(): Status {
    const s = this.st;
    if (!s) return { state: "none", bytesDone: 0, bytesTotal: 0, snapshotsRestored: 0, error: null };
    return {
      state: s.status,
      transport: s.transport,
      ...(s.spaces ? { spaces: s.spaces } : {}),
      moveId: s.moveId,
      ...(s.phase ? { phase: s.phase } : {}),
      bytesDone: s.bytesDone,
      bytesTotal: s.bytesTotal,
      snapshotsRestored: s.restored.length,
      error: s.error,
      source: s.source,
      organization: s.organization,
      ...(s.status === "waiting_confirmation" ? { checkPhrase: s.checkPhrase } : {}),
      ...(s.movedAt ? { movedFrom: { moveId: s.moveId, source: s.source, at: s.movedAt } } : {}),
    };
  }

  // -- signed requests --------------------------------------------------------------------------------------------------

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    opts: { hello?: boolean } = {},
  ): Promise<T> {
    const s = this.st as TargetState;
    const text = body === undefined ? "" : JSON.stringify(body);
    const key = authKey(s.code.secret, s.moveId);
    const auth = authHeader(key, s.moveId, { method, path, body: text });
    const headers: Record<string, string> = { Authorization: auth };
    if (!opts.hello) headers["X-TurnPanel-Move-Target"] = signEd25519(s.targetKey.privateKey, auth);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await (this.d.fetch ?? fetch)(`${this.sourceUrl().replace(/\/+$/, "")}${path}`, {
      method,
      headers,
      ...(this.activeAbort ? { signal: this.activeAbort.signal } : {}),
      ...(body === undefined ? {} : { body: text }),
    });
    const answer = await res.text();
    if (!res.ok) {
      let err: { message?: string; details?: Record<string, unknown> } = {};
      try {
        err = JSON.parse(answer);
      } catch {
        // Not JSON.
      }
      throw new ApiError(
        res.status === 409 ? "conflict" : res.status === 401 ? "unauthenticated" : "unavailable",
        err.message ?? `The other machine answered ${res.status}.`,
        err.details ?? { reason: "source_unreachable" },
      );
    }
    if (["/api/v1/move/hello", "/api/v1/move/state", "/api/v1/move/started"].includes(path)) {
      if (!verifyEd25519(s.code.key, answer, res.headers.get("x-turnpanel-move-signature") ?? undefined)) {
        throw new ApiError("forbidden", "The other machine's answer isn't signed with the move's key.", {
          reason: "source_unreachable",
        });
      }
    }
    return JSON.parse(answer) as T;
  }

  // -- pairing --------------------------------------------------------------------------------------------------------

  /** `POST /api/v1/setup/move/open` and `turnpanel move receive --code` (section 3.3). */
  async open(code: string): Promise<moveTools.SetupMoveOpened> {
    if (this.working)
      throw new ApiError("conflict", "The previous copy is still stopping. Wait a moment, then try again.");
    if (!this.d.fresh()) {
      throw new ApiError(
        "conflict",
        "This machine already has an organization, and a move never merges organizations.",
        {
          reason: "not_fresh",
        },
      );
    }
    const p = decodeCode(code);
    if (
      this.st &&
      this.st.moveId !== p.moveId &&
      !["cancelled", "failed", "rolled_back", "none"].includes(this.st.status)
    ) {
      throw new ApiError("conflict", "This machine is already receiving another move.", {
        reason: "wrong_state",
      });
    }
    const targetKey = this.st?.moveId === p.moveId ? this.st.targetKey : ed25519Pair();
    const boxKey = this.st?.moveId === p.moveId ? this.st.boxKey : x25519Pair();
    const input: moveTools.MoveHelloInput = {
      targetKey: targetKey.publicKey,
      targetBoxKey: boxKey.publicKey,
      turnpanelVersion: this.d.version,
      platform: osPlatform(),
      arch: osArch(),
      freeBytes: freeBytes(this.d.dataDir),
      sandbox: this.d.sandbox(),
      ...(this.d.publicAddresses ? { publicAddresses: this.d.publicAddresses() } : {}),
    };
    let lastError: unknown;
    for (const source of p.source) {
      this.st = {
        moveId: p.moveId,
        code: p,
        source,
        targetKey,
        boxKey,
        transport: p.transports[0] ?? "direct",
        organization: { id: "", name: p.org },
        checkPhrase: "",
        restored: [],
        status: "waiting_confirmation",
        error: null,
        bytesDone: 0,
        bytesTotal: 0,
      };
      try {
        const a = await this.call<moveTools.MoveHelloAnswer>("POST", "/api/v1/move/hello", input, {
          hello: true,
        });
        this.st.spaces = a.spaces;
        this.st.organization = a.organization;
        this.st.checkPhrase = a.checkPhrase;
        this.st.transport = a.transport;
        this.st.bytesTotal = a.sizeBytes;
        if (a.repository?.sealed) this.st.sealedRepository = a.repository.sealed;
        this.save();
        this.schedule();
        return {
          moveId: a.moveId,
          organization: a.organization,
          source,
          checkPhrase: a.checkPhrase,
          spaces: a.spaces,
          sizeBytes: a.sizeBytes,
          transport: a.transport,
        };
      } catch (e) {
        lastError = e;
        if (e instanceof ApiError && e.code === "conflict") break;
      }
    }
    this.st = undefined;
    throw lastError instanceof ApiError
      ? lastError
      : new ApiError("unavailable", "The other machine can't be reached at any of its addresses.", {
          reason: "source_unreachable",
        });
  }

  /** `POST /api/v1/setup/move/abandon` (section 5.4): back to a fresh install. */
  abandon(): Status {
    if (this.st && ["switching", "switched", "finished"].includes(this.st.status))
      throw new ApiError(
        "conflict",
        "The switch has started. Use Undo on the source after stopping this target.",
      );
    this.stop();
    if (this.working) {
      this.cancelRequested = true;
      this.activeAbort?.abort();
      if (this.st) {
        this.st.status = "cancelled";
        this.st.error = "Stopping the staged copy. Nothing has been imported.";
        this.save();
      }
      return this.status();
    }
    if (existsSync(this.staging)) removeOrSetAside(this.staging, this.d.dataDir);
    this.st = undefined;
    return this.status();
  }

  // -- following the source ---------------------------------------------------------------------------------------------

  /**
   * Where the source is now. After the switch the organization's own address serves this machine, so asking it for
   * the source's state reached ourselves and answered Unauthorized or 503 (found 2026-11-14): once switched, an
   * address that is now one of ours is skipped for the source's other addresses (its private ones, section 3.1).
   */
  private sourceUrl(): string {
    const s = this.st as TargetState;
    if (s.status !== "switched") return s.source;
    const ours = new Set((this.d.publicAddresses?.() ?? []).map((u) => u.replace(/\/+$/, "")));
    const candidates = [s.source, ...(s.code.source ?? [])].filter((u) => !ours.has(u.replace(/\/+$/, "")));
    return candidates[0] ?? "";
  }

  private schedule(): void {
    if (this.timer) return;
    const every = this.d.pollMs ?? 15_000;
    this.timer = setInterval(() => void this.poll(), every);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** At start: carry on a move that was under way (section 5.3) or check in after the switch (section 6.3). */
  async resume(): Promise<void> {
    if (!this.st) return;
    if (this.st.transport === "file" && this.st.status === "seeding") {
      this.st.status = "failed";
      this.st.error =
        "The file check was interrupted. Stop this attempt and open the file again with its corresponding code. If the source is paused, use Undo there to resume it.";
      this.save();
      return;
    }
    if (existsSync(join(this.d.dataDir, MOVE_TARGET_FILE)) && this.st.status === "switching") {
      await this.afterSwitch();
    }
    if (["waiting_confirmation", "seeding", "ready", "switching", "switched"].includes(this.st.status))
      this.schedule();
  }

  /** One round: read the source's state and act on it. */
  async poll(): Promise<void> {
    if (
      this.working ||
      !this.st ||
      this.st.transport === "file" ||
      ["failed", "cancelled", "rolled_back", "finished"].includes(this.st.status)
    )
      return;
    // Switched, and the source has no address that isn't now ours: nothing to ask; an undo then comes as the spec's
    // `undo --target-off` (section 7.1), not through this loop.
    if (this.st.status === "switched" && !this.sourceUrl()) return;
    this.working = true;
    this.activeAbort = new AbortController();
    let snapshotInProgress = "";
    try {
      const s = this.st;
      const state = await this.call<moveTools.MoveStateAnswer>("GET", "/api/v1/move/state");
      if (this.cancelRequested) return;
      // The source answered: an earlier round's error (a blip on the way) is over.
      s.error = null;
      if (s.status === "switched") {
        if (state.undoRequested || state.state === "rolled_back") await this.stepBack();
        else if (state.state === "finished") {
          // Finished on the source: the move is over here too (it said "switched" for good before, 2026-11-14).
          s.status = "finished";
          this.stop();
        }
        return;
      }
      if (["cancelled", "failed", "rolled_back"].includes(state.state)) {
        this.stop();
        if (existsSync(this.staging)) removeOrSetAside(this.staging, this.d.dataDir);
        s.status =
          state.state === "cancelled" ? "cancelled" : state.state === "failed" ? "failed" : "rolled_back";
        s.error =
          state.state === "cancelled"
            ? "The move was cancelled on the other machine."
            : "The move stopped on the other machine. Nothing here was changed.";
        return;
      }
      if (!state.confirmed) return;
      if (s.status === "waiting_confirmation") s.status = "seeding";
      const pending = state.snapshots.filter((x) => !s.restored.includes(x.id));
      const latest = pending.at(-1);
      if (latest) {
        snapshotInProgress = latest.id;
        await this.restore(latest.id);
        if (this.cancelRequested) return;
        s.restored.push(...pending.map((x) => x.id));
        s.status = state.state === "switching" ? "switching" : "ready";
        this.save();
        await this.call("POST", "/api/v1/move/progress", {
          restoredSnapshot: latest.id,
          bytes: latest.bytes,
          errors: [],
        });
      }
      if (state.switchRequested && state.finalSnapshot && s.restored.includes(state.finalSnapshot)) {
        s.status = "switching";
        s.sourceCritical = state.sourceCritical;
        this.takeOver();
      }
    } catch (e) {
      if (this.cancelRequested) return;
      if (this.st && e instanceof ReceiveRefusal) {
        this.stop();
        const message = e.message;
        this.st.status = "failed";
        this.st.error = message;
        this.activeAbort = undefined;
        await this.call("POST", "/api/v1/move/progress", {
          restoredSnapshot: snapshotInProgress,
          bytes: this.st.bytesDone,
          errors: [message],
        }).catch(() => undefined);
        return;
      }
      // After the switch the source being out of reach is expected (it is stopped, or it finished and was wiped):
      // it isn't shown as this machine's error, only logged.
      if (this.st && this.st.status !== "switched") this.st.error = (e as Error).message;
      this.d.log?.[this.st?.status === "switched" ? "info" : "warn"]?.(
        `Following the move: ${(e as Error).message}`,
      );
    } finally {
      this.activeAbort = undefined;
      if (this.cancelRequested) {
        if (this.st)
          await this.call("POST", "/api/v1/move/progress", {
            restoredSnapshot: snapshotInProgress,
            bytes: this.st.bytesDone,
            errors: ["Receiving was cancelled on the target. Nothing was imported."],
          }).catch(() => undefined);
        if (existsSync(this.staging)) removeOrSetAside(this.staging, this.d.dataDir);
        this.st = undefined;
        this.cancelRequested = false;
      }
      this.working = false;
      this.save();
    }
  }

  private async repository(): Promise<{ repo: ResticRepository; close?: () => Promise<void> }> {
    const s = this.st as TargetState;
    const password = movePassword(s.code.secret, s.moveId);
    if (s.transport === "file") return { repo: { repository: join(this.staging, "repo"), password } };
    // TurnPanel Cloud: this machine's own credentials for the move's repository, which outlive the source's sealed
    // ones (those expire in 6 hours, and a catch-up can come days later).
    const own = s.transport === "cloud" ? this.d.cloudRepository?.() : undefined;
    if (own && (!own.moveId || own.moveId === s.moveId)) return { repo: { ...own.repo, password } };
    if (s.sealedRepository) {
      const r = JSON.parse(open(s.boxKey.privateKey, s.sealedRepository)) as {
        repository: string;
        s3: ResticRepository["s3"] | null;
      };
      return { repo: { repository: r.repository, password, ...(r.s3 ? { s3: r.s3 } : {}) } };
    }
    const proxy = await startMoveProxy({
      source: s.source,
      moveId: s.moveId,
      authKey: authKey(s.code.secret, s.moveId),
      targetPrivateKey: s.targetKey.privateKey,
      ...(this.d.fetch ? { fetch: this.d.fetch } : {}),
    });
    return { repo: { repository: `rest:${proxy.url}`, password }, close: proxy.close };
  }

  /** Restores a snapshot into the staging folder; a catch-up rewrites only what changed (section 4). */
  private async restore(snapshotId: string): Promise<void> {
    const s = this.st as TargetState;
    s.phase = `restore:${snapshotId.slice(0, 8)}`;
    const { repo, close } = await this.repository();
    try {
      const into = join(this.staging, "snap");
      mkdirSync(into, { recursive: true, mode: 0o700 });
      // Progress is this snapshot's: restored plus already-in-place (skipped) bytes out of restic's own total, never
      // going backwards. The source's size estimate is only the total until restic says (found 2026-11-14: done was
      // restored bytes alone against the estimate, so a catch-up read as a few percent and numbers didn't add up).
      s.bytesDone = 0;
      const summary = await this.d.restic(repo).restore(snapshotId, {
        target: into,
        overwrite: "if-changed",
        delete: true,
        noLock: true,
        ...(this.activeAbort ? { signal: this.activeAbort.signal } : {}),
        onProgress: (p) => {
          if (p.totalBytes > 0) s.bytesTotal = p.totalBytes;
          s.bytesDone = Math.min(
            s.bytesTotal || Number.MAX_SAFE_INTEGER,
            Math.max(s.bytesDone, p.bytesRestored + p.bytesSkipped),
          );
        },
      });
      if (summary.totalBytes > 0) s.bytesTotal = summary.totalBytes;
      s.bytesDone = s.bytesTotal;
      if (this.cancelRequested) return;
      try {
        this.validateSnapshot();
      } catch (error) {
        throw new ReceiveRefusal((error as Error).message);
      }
    } finally {
      await close?.();
    }
  }

  /**
   * Section 6.3, step 1: the final snapshot is restored; put it together as an organization in setup's restore
   * staging (`.restore-staging`, with `READY`), keep what the target needs after the restart in it, and restart.
   */
  takeOver(): void {
    const s = this.st as TargetState;
    if (!this.d.fresh())
      throw new ReceiveRefusal(
        "This target now has work. Keep using the source and receive on an empty installation.",
      );
    this.validateSnapshot();
    this.stop();
    const snap = join(this.staging, "snap");
    const into = stagingFolder(this.d.dataDir);
    if (existsSync(into)) removeOrSetAside(into, this.d.dataDir);
    mkdirSync(into, { recursive: true, mode: 0o700 });
    assemble(snap, into, this.d.nodeSecretKey(), {
      moveId: s.moveId,
      source: s.source,
      at: new Date().toISOString(),
    });
    s.movedAt = new Date().toISOString();
    writeFileSync(join(into, MOVE_TARGET_FILE), JSON.stringify(s), { mode: 0o600 });
    markStagingReady(this.d.dataDir, {
      organizationId: s.organization.id,
      snapshotId: s.restored.at(-1) ?? "",
      at: s.movedAt,
      spaces: existsSync(join(into, "spaces")) ? readdirSync(join(into, "spaces")) : [],
    });
    removeOrSetAside(this.staging, this.d.dataDir);
    this.d.restart();
  }

  /** Section 6.3, steps 2 and 3, after the restart: the health gate, then the source says what of the address. */
  private async afterSwitch(): Promise<void> {
    const s = this.st as TargetState;
    const known = new Set(s.sourceCritical ?? []);
    const read = async () => {
      const raw = (await this.d.health?.()) ?? { healthy: true, checks: [], spaces: [] };
      return { raw, newCritical: raw.checks.filter((c) => c.status === "critical" && !known.has(c.id)) };
    };
    // Just after the restart some checks can't pass yet: the add-on and the account connection come up a few seconds
    // after the server, and until then Sign in with TurnPanel, a Cloud computer's only way in, reads as impossible
    // (found 2026-11-13: every Cloud switch rolled back on workspace.sign_in). So it is checked again for a while.
    let { raw, newCritical } = await read();
    const until = Date.now() + (this.d.gateSettleMs ?? 120_000);
    while (newCritical.length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, this.d.gateRetryMs ?? 10_000));
      ({ raw, newCritical } = await read());
    }
    const gate = { ...raw, healthy: newCritical.length === 0 };
    if (s.transport === "file") {
      s.status = "switched";
      this.save();
      return;
    }
    try {
      const a = await this.call<{ startTunnel: boolean; state: moveTools.MoveState }>(
        "POST",
        "/api/v1/move/started",
        gate,
      );
      if (a.state === "rolled_back" || !gate.healthy) {
        await this.stepBack();
        return;
      }
      s.status = "switched";
      s.startTunnel = a.startTunnel;
      this.save();
      if (a.startTunnel) await this.d.startTunnel?.();
    } catch (e) {
      this.d.log?.warn(`Telling the other machine the organization started: ${(e as Error).message}`);
    }
  }

  /** Undo or rollback after the switch (section 7): stop the organization here and tell the source. */
  private async stepBack(): Promise<void> {
    const s = this.st as TargetState;
    await this.d.stopOrganization?.();
    s.status = "rolled_back";
    s.error = "The organization went back to the other machine.";
    this.stop();
    this.save();
    await this.call("POST", "/api/v1/move/undone", {}).catch(() => undefined);
  }

  /** Inspect decrypted data without changing account mappings or sandbox boundaries. */
  private validateSnapshot(): moveTools.SetupMoveOpened["spaces"] {
    const manifestFile = join(this.staging, "snap", "manifest.json");
    if (!existsSync(manifestFile))
      throw new ApiError(
        "invalid_input",
        "The move snapshot has no manifest. Export it again from the source.",
      );
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as {
      turnpanelVersion?: string;
      shares?: unknown[];
    };
    if (typeof manifest.turnpanelVersion !== "string")
      throw new ApiError("invalid_input", "The move snapshot has no source version.");
    if (compareVersions(this.d.version, manifest.turnpanelVersion) < 0)
      throw new ApiError(
        "conflict",
        `Update this target to TurnPanel ${manifest.turnpanelVersion} or later before importing.`,
      );
    if (manifest.shares?.length)
      throw new ApiError(
        "conflict",
        "This move contains shared host folders whose paths cannot be safely recreated here. Keep using the source and move these folders into a space before exporting again; host access is never silently remapped.",
      );
    const db = Database.openReadOnly(join(this.staging, "snap", "org", "cluster.db"), "cluster");
    try {
      const organization = db.get<{ id: string; name: string }>("select id, name from workspace limit 1");
      if (!organization)
        throw new ApiError("invalid_input", "This snapshot does not match the move code's organization.");
      if (this.st) this.st.organization = organization;
      if (this.d.personal?.()) {
        const people = db.all<{ role: string; removed_at: string | null }>(
          "select role, removed_at from people",
        );
        if (
          people.length !== 1 ||
          people[0]?.role !== "owner" ||
          people[0].removed_at ||
          db.get("select 1 from invitations limit 1")
        )
          throw new ApiError(
            "conflict",
            "Personal supports one owner only. This organization has other people or invitations. Receive it on Server or Cloud to preserve their access.",
          );
      }
      const caps = this.d.sandbox();
      return db
        .all<{ id: string; name: string; kind: string; sandbox: string }>(
          "select id, name, kind, sandbox from spaces where kind != 'super'",
        )
        .map((sp) => ({
          id: sp.id,
          name: sp.name,
          sandbox: sp.kind === "local" ? "host" : sp.sandbox,
          bytes: 0,
          startsOnTarget: sp.kind === "local" || (sp.sandbox === "container" ? caps.containers : caps.vms),
        }));
    } finally {
      db.close();
    }
  }

  /** File imports have no online phrase confirmation; the person approves the checked source explicitly. */
  importFile(): void {
    if (this.working || this.st?.transport !== "file" || this.st.status !== "waiting_confirmation")
      throw new ApiError("conflict", "Open and check a Move file first.");
    const unsupported = this.validateSnapshot().filter((sp) => !sp.startsOnTarget);
    if (unsupported.length)
      throw new ApiError(
        "conflict",
        `${unsupported.map((sp) => sp.name).join(", ")} need a sandbox this target cannot run. Use a compatible destination or migrate these spaces on the source first.`,
      );
    this.st.status = "switching";
    try {
      this.takeOver();
    } catch (error) {
      this.st.status = "waiting_confirmation";
      throw error;
    }
  }

  // -- the file transport (section 4.3) ---------------------------------------------------------------------------------

  /** `POST /api/v1/setup/move/open-file` and `turnpanel move receive --file`: the file is the final snapshot. */
  async openFile(code: string, file: string): Promise<moveTools.SetupMoveOpened> {
    if (!this.d.fresh()) {
      throw new ApiError(
        "conflict",
        "This machine already has an organization, and a move never merges organizations.",
        {
          reason: "not_fresh",
        },
      );
    }
    if (this.working || (this.st && !["cancelled", "failed", "rolled_back"].includes(this.st.status)))
      throw new ApiError(
        "conflict",
        "This machine is already receiving a move. Stop it before opening another file.",
      );
    const p = decodeCode(code, 0);
    this.working = true;
    this.activeAbort = new AbortController();
    try {
      if (existsSync(this.staging)) removeOrSetAside(this.staging, this.d.dataDir);
      mkdirSync(join(this.staging, "repo"), { recursive: true, mode: 0o700 });
      await untar(file, join(this.staging, "repo"));
      if (this.cancelRequested) throw new Error("The file import was cancelled.");
      const trailerFile = join(this.staging, "repo", "tpmove.json");
      if (!existsSync(trailerFile))
        throw new ApiError(
          "invalid_input",
          "That file isn't a TurnPanel Move file. For a backup, use Restore from a backup.",
        );
      const trailer = JSON.parse(readFileSync(trailerFile, "utf8")) as FileTrailer;
      if (trailer.moveId !== p.moveId)
        throw new ApiError(
          "invalid_input",
          "That file belongs to another move. Use the code supplied with this file.",
        );
      this.st = {
        moveId: p.moveId,
        code: p,
        source: p.source[0] ?? "",
        targetKey: ed25519Pair(),
        boxKey: x25519Pair(),
        transport: "file",
        organization: trailer.organization,
        checkPhrase: "",
        restored: [],
        status: "seeding",
        error: null,
        bytesDone: 0,
        bytesTotal: trailer.bytes,
      };
      this.save();
      await this.restore(trailer.snapshot);
      if (this.cancelRequested) throw new Error("The file import was cancelled.");
      this.st.restored.push(trailer.snapshot);
      const spaces = this.validateSnapshot();
      this.st.spaces = spaces;
      this.st.status = "waiting_confirmation";
      this.st.phase = "File checked. Ready to import.";
      this.save();
      return {
        moveId: p.moveId,
        organization: this.st.organization,
        source: this.st.source,
        checkPhrase: "",
        spaces,
        sizeBytes: trailer.bytes,
        transport: "file",
      };
    } catch (e) {
      this.st = undefined;
      if (existsSync(this.staging)) removeOrSetAside(this.staging, this.d.dataDir);
      throw new ApiError(
        "invalid_input",
        `The Move file could not be opened: ${(e as Error).message} Check the file and its code. The target is unchanged. If the source is paused, use Undo there before trying again.`,
      );
    } finally {
      this.working = false;
      this.activeAbort = undefined;
      this.cancelRequested = false;
    }
  }
}

export interface FileTrailer {
  moveId: string;
  organization: { id: string; name: string };
  snapshot: string;
  bytes: number;
}

/**
 * The organization out of a restored move snapshot (`/org`, `/spaces`, `/manifest.json`): into an empty folder as a
 * data folder, the node re-keyed under this machine's key (section 5.3), the spaces resumed (not paused as after a
 * restore) and `moved_from` set for the banner (section 11.3).
 */
export function assemble(
  snap: string,
  into: string,
  nodeKey: Buffer,
  movedFrom: { moveId: string; source: string; at: string },
): void {
  const org = join(snap, "org");
  if (!existsSync(join(org, "cluster.db"))) {
    throw new ApiError("invalid_input", "The move's snapshot has no organization in it.", {
      reason: "restore_failed",
    });
  }
  const oldKeyFile = join(snap, SNAPSHOT_SECRET_KEY);
  const oldKey = existsSync(oldKeyFile)
    ? Buffer.from(readFileSync(oldKeyFile, "utf8").trim(), "base64")
    : undefined;
  if (existsSync(oldKeyFile)) rmSync(oldKeyFile);
  for (const name of readdirSync(org)) renameSync(join(org, name), join(into, name));
  installSnapshotSpaces(snap, into);
  rekeyNode(into, oldKey, nodeKey);
  const db = new DatabaseSync(join(into, "cluster.db"));
  try {
    db.prepare(
      "update workspace set settings = json_set(coalesce(settings, '{}'), '$.moved_from', json(?))",
    ).run(JSON.stringify(movedFrom));
  } finally {
    db.close();
  }
  forgetSourceMoves(join(into, "cluster.db"));
}

/**
 * The source's own moves, this one too, are the source machine's business: the copy took the database while the move
 * was switching, so here it would be a move "under way" for good, refusing every later move (and a restart would
 * try to roll it back). The target keeps where it came from in `moved_from` (found 2026-11-13).
 */
export function forgetSourceMoves(clusterDb: string): void {
  const db = new DatabaseSync(clusterDb);
  try {
    db.exec("delete from machine_move_nonces");
    db.exec("delete from machine_moves");
    db.prepare("delete from workspace_secrets where name like 'move.%'").run();
  } finally {
    db.close();
  }
}

/** Extracts a `.tpmove` (a tar of the repository) with the system's tar. */
export async function untar(file: string, into: string): Promise<void> {
  // A Move file holds a repository, never links or paths outside staging. Inspect before extracting anything.
  const listing = async (args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (output.length > 64 * 1024 * 1024) child.kill();
      });
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0
          ? resolve(output)
          : reject(
              new ApiError(
                "invalid_input",
                "That Move file could not be read. Choose the .tpmove file exported by the source.",
              ),
            ),
      );
    });
  const names = (await listing(["-tf", file])).split("\n").filter(Boolean);
  if (
    names.some(
      (name) => name.startsWith("/") || name.split("/").includes("..") || !/^[a-zA-Z0-9._/-]+$/.test(name),
    )
  )
    throw new ApiError("invalid_input", "This Move file contains an unsafe path.");
  if (
    (await listing(["-tvf", file]))
      .split("\n")
      .filter(Boolean)
      .some((line) => !/^[d-]/.test(line))
  )
    throw new ApiError("invalid_input", "This Move file contains links or unsupported archive entries.");
  return new Promise((resolve, reject) => {
    const p = spawn("tar", ["-xf", file, "-C", into], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c: Buffer) => {
      err += c.toString();
    });
    p.on("error", reject);
    p.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new ApiError("invalid_input", `That move file couldn't be read: ${err.trim()}`)),
    );
  });
}

/** Writes a `.tpmove`: the repository folder and its trailer, as an uncompressed tar. */
export function tar(repoDir: string, trailer: FileTrailer, out: string): Promise<void> {
  writeFileSync(join(repoDir, "tpmove.json"), JSON.stringify(trailer), { mode: 0o600 });
  return new Promise((resolve, reject) => {
    const p = spawn("tar", ["-cf", out, "-C", repoDir, "."], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c: Buffer) => {
      err += c.toString();
    });
    p.on("error", reject);
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar: ${err.trim()}`))));
  });
}
