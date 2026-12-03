import { ApiError, type accountsTools, newId } from "@turnpanel/api";
import { open, seal } from "../secrets/cipher.js";
import type { Database } from "../storage/database.js";

/**
 * A credential in use for a service, where it has always lived: a harness's in `harness_accounts`, GitHub's in the
 * person's GH_TOKEN secret. `meta` is what the service needs back with it (GitHub's user).
 */
export interface LiveCredential {
  bytes: Uint8Array;
  accountLabel: string | null;
  meta?: Record<string, unknown>;
}

/** How one service's credential in use is read and replaced. */
export interface LiveAccountPort {
  /** The service's name in words ("Claude Code", "GitHub"). */
  label: string;
  forget?(personId: string, meta: Record<string, unknown>): void;
  read(personId: string): LiveCredential | undefined;
  write(personId: string, credential: LiveCredential): void | Promise<void>;
  /** Nothing is in use any more (the last account was removed). */
  clear(personId: string): void | Promise<void>;
  /**
   * Runs `fn` so that nothing writes back over the switch: for a harness whose sign-in is a file, the credential
   * broker's lock, with refreshes read back first and running copies left to end (harnesses.md §6).
   */
  exclusive?<T>(personId: string, fn: () => Promise<T>): Promise<T>;
}

/** What automatic switching did (harnesses.md §6, "Several accounts"). */
export type RotationOutcome =
  | {
      kind: "switched";
      label: string;
      from: string;
      to: string;
      toId: string;
      /** The account moved to bills extra usage: only when the person allowed it, or it was already in use. */
      billsExtra?: boolean;
    }
  | {
      kind: "exhausted";
      label: string;
      accounts: string[];
      /** When the first of them is free again as far as TurnPanel knows; null when none will be by itself. */
      resumeAt: string | null;
    };

interface Raw {
  id: string;
  person_id: string;
  service: string;
  name: string | null;
  account_label: string | null;
  meta: string;
  credential: Uint8Array | null;
  nonce: Uint8Array | null;
  active: number;
  rotation: number;
  position: number;
  limited_at: string | null;
  limited_until: string | null;
  bills_extra_at?: string | null;
  signed_in_at: string | null;
  created_at: string;
  updated_at: string;
}

/** How long an account that ran out stays passed over, when the service doesn't say when it resets. */
export const LIMIT_HOLD_MS = 60 * 60_000;
/** The shortest and longest a reset time the service gave may hold an account (a weekly limit is the longest). */
const MIN_HOLD_MS = 60_000;
const MAX_HOLD_MS = 8 * 24 * 60 * 60_000;

const aad = (personId: string, service: string, id: string) => `saved-account:${personId}:${service}:${id}`;

/** The name an account goes by in words: the person's, the service's, or its place in the list. */
export function accountName(row: {
  name: string | null;
  accountLabel: string | null;
  position: number;
}): string {
  return row.name ?? row.accountLabel ?? `Account ${row.position + 1}`;
}

/**
 * People's several accounts with a harness or GitHub (`saved_accounts`, data-schemas.md §2). The account in use
 * keeps its credential where it always has, so the credential broker, jobs and terminals don't change; the others
 * wait here, sealed under the workspace data key. Switching swaps the two. A sign-in made elsewhere (before this
 * existed, or replacing the one in use) becomes a row the first time anything looks.
 */
export class SavedAccounts {
  private readonly keyOf: () => Buffer;
  /** One change at a time per person and service, so two switches never cross. */
  private readonly locks = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(change: { personId: string; service: string }) => void>();

  constructor(
    private readonly db: Database,
    dataKey: Buffer | (() => Buffer),
    private readonly ports: (service: string) => LiveAccountPort | undefined,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.keyOf = typeof dataKey === "function" ? dataKey : () => dataKey;
  }

  private now(): string {
    return this.clock().toISOString();
  }

  /**
   * Called whenever a person's accounts with a service change: which one is in use (a switch, automatic switching,
   * one removed), their names, order or labels, or one ran out. Only who and which service; never an account.
   */
  onChange(listener: (change: { personId: string; service: string }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(personId: string, service: string): void {
    for (const listener of this.listeners) {
      try {
        listener({ personId, service });
      } catch {
        // A listener's failure is its own; the change has happened.
      }
    }
  }

  port(service: string): LiveAccountPort {
    const port = this.ports(service);
    if (!port) {
      throw new ApiError(
        "invalid_input",
        `${service} doesn't take several accounts. Use a harness whose sign-in TurnPanel keeps, or github.`,
      );
    }
    return port;
  }

  private rows(personId: string, service: string): Raw[] {
    return this.db.all<Raw>(
      "select * from saved_accounts where person_id = ? and service = ? order by position, created_at",
      [personId, service],
    );
  }

  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => mine);
    this.locks.set(key, tail);
    await before;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  /**
   * Brings the rows in step with the credential in use: one made elsewhere becomes the active row, and an active row
   * whose credential is gone (signed out elsewhere) goes with it.
   */
  sync(personId: string, service: string): void {
    const port = this.port(service);
    const live = port.read(personId);
    const rows = this.rows(personId, service);
    const active = rows.find((r) => r.active === 1);
    const now = this.now();
    if (live && !active) {
      // The same account signed in again as a new one (`newAccount`) takes its old row's place, never a second row.
      const same = live.accountLabel ? rows.find((r) => r.account_label === live.accountLabel) : undefined;
      if (same) {
        const previous = JSON.parse(same.meta) as Record<string, unknown>;
        if (previous.cliSecretId && previous.cliSecretId !== live.meta?.cliSecretId)
          port.forget?.(personId, previous);
        this.db.run(
          `update saved_accounts set active = 1, credential = null, nonce = null, meta = ?, signed_in_at = ?,
             limited_at = null, limited_until = null, updated_at = ? where id = ?`,
          [JSON.stringify(live.meta ?? {}), now, now, same.id],
        );
        this.changed(personId, service);
        return;
      }
      const position = rows.reduce((max, r) => Math.max(max, r.position + 1), 0);
      this.db.run(
        `insert into saved_accounts (id, person_id, service, account_label, meta, active, rotation, position, signed_in_at, created_at, updated_at)
         values (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`,
        [
          newId("account"),
          personId,
          service,
          live.accountLabel,
          JSON.stringify(live.meta ?? {}),
          position,
          now,
          now,
          now,
        ],
      );
      this.changed(personId, service);
    } else if (
      live &&
      active &&
      live.accountLabel &&
      (live.accountLabel !== active.account_label || JSON.stringify(live.meta ?? {}) !== active.meta)
    ) {
      this.db.run("update saved_accounts set account_label = ?, meta = ?, updated_at = ? where id = ?", [
        live.accountLabel,
        JSON.stringify(live.meta ?? {}),
        now,
        active.id,
      ]);
      this.changed(personId, service);
    } else if (!live && active) {
      port.forget?.(personId, JSON.parse(active.meta));
      this.db.run("delete from saved_accounts where id = ?", [active.id]);
      this.changed(personId, service);
    }
  }

  list(
    personId: string,
    service: string,
  ): { rotation: boolean; allowPaidUsage: boolean; items: accountsTools.SavedAccount[] } {
    this.sync(personId, service);
    const until = this.now();
    return {
      rotation: this.rotationEnabled(personId, service),
      allowPaidUsage: this.allowsPaid(personId, service),
      items: this.rows(personId, service).map((r) => ({
        id: r.id,
        name: r.name,
        accountLabel: r.account_label,
        active: r.active === 1,
        rotation: r.rotation === 1,
        position: r.position,
        limitedUntil: r.limited_until && r.limited_until > until ? r.limited_until : null,
        billsExtra: Boolean(r.bills_extra_at),
        signedInAt: r.signed_in_at,
      })),
    };
  }

  /** Non-secret service metadata; account ownership is checked before reading. */
  metadata(personId: string, service: string, accountId: string): Record<string, unknown> {
    this.sync(personId, service);
    const row = this.find(personId, service, accountId);
    return row.active === 1 ? (this.port(service).read(personId)?.meta ?? {}) : JSON.parse(row.meta);
  }

  /** The id of the account in use, or undefined when there is none. */
  activeId(personId: string, service: string): string | undefined {
    if (!this.ports(service)) return undefined;
    this.sync(personId, service);
    return this.rows(personId, service).find((r) => r.active === 1)?.id;
  }

  rotationEnabled(personId: string, service: string): boolean {
    return (
      this.db.get<{ enabled: number }>(
        "select enabled from account_rotation where person_id = ? and service = ?",
        [personId, service],
      )?.enabled === 1
    );
  }

  /** Whether automatic switching may move to an account that bills extra usage: only when the person said so. */
  allowsPaid(personId: string, service: string): boolean {
    return (
      this.db.get<{ allow_paid: number }>(
        "select allow_paid from account_rotation where person_id = ? and service = ?",
        [personId, service],
      )?.allow_paid === 1
    );
  }

  /** `allowPaid` left out keeps what the person chose before. */
  setRotation(personId: string, service: string, enabled: boolean, allowPaid?: boolean): void {
    this.port(service);
    const paid = allowPaid ?? this.allowsPaid(personId, service);
    this.db.run(
      `insert into account_rotation (person_id, service, enabled, allow_paid, updated_at) values (?, ?, ?, ?, ?)
       on conflict (person_id, service) do update set enabled = excluded.enabled, allow_paid = excluded.allow_paid,
         updated_at = excluded.updated_at`,
      [personId, service, enabled ? 1 : 0, paid ? 1 : 0, this.now()],
    );
    this.changed(personId, service);
  }

  /**
   * A job saw the account bill extra usage (overage), or say it will once its plan's usage runs out: automatic
   * switching passes over it from now on unless the person allows that.
   */
  markBillsExtra(personId: string, service: string, accountId: string): void {
    const row = this.rows(personId, service).find((r) => r.id === accountId);
    if (!row || row.bills_extra_at) return;
    this.db.run("update saved_accounts set bills_extra_at = ? where id = ?", [this.now(), row.id]);
    this.changed(personId, service);
  }

  /** Whether automatic switching can act: on, with another account to move to. */
  rotates(personId: string, service: string): boolean {
    if (!this.ports(service) || !this.rotationEnabled(personId, service)) return false;
    return this.rows(personId, service).length > 1;
  }

  /**
   * Before a sign-in that adds an account: the one in use moves into its row, so the new sign-in doesn't replace it.
   * The new one becomes the active row when it is kept (`sync`).
   */
  stashActive(personId: string, service: string): string | undefined {
    this.sync(personId, service);
    const port = this.port(service);
    const live = port.read(personId);
    const active = this.rows(personId, service).find((r) => r.active === 1);
    if (!live || !active) return undefined;
    const sealed = seal(
      Buffer.from(live.bytes).toString("base64"),
      this.keyOf(),
      aad(personId, service, active.id),
    );
    this.db.run(
      "update saved_accounts set credential = ?, nonce = ?, active = 0, updated_at = ? where id = ?",
      [sealed.ciphertext, sealed.nonce, this.now(), active.id],
    );
    return active.id;
  }

  /** Undoes `stashActive` when what was to replace the account in use didn't happen: it is the one in use again. */
  unstash(accountId: string): void {
    this.db.run(
      "update saved_accounts set active = 1, credential = null, nonce = null, updated_at = ? where id = ?",
      [this.now(), accountId],
    );
  }

  /**
   * The sign-in kept for an account not in use, for reading its usage (harnesses.md §9, "Every account"). Undefined
   * for the one in use (its credential lives with the harness account), one with nothing kept, or one that can't be
   * opened. Never returned to a caller of a tool.
   */
  keptCredential(personId: string, service: string, accountId: string): Uint8Array | undefined {
    const row = this.rows(personId, service).find((r) => r.id === accountId);
    if (!row || row.active === 1 || !row.credential || !row.nonce) return undefined;
    try {
      return this.credentialOf(row);
    } catch {
      return undefined;
    }
  }

  private credentialOf(row: Raw): Uint8Array {
    if (!row.credential || !row.nonce) {
      throw new ApiError("conflict", "That account has no sign-in kept. Remove it and add it again.");
    }
    const text = open(
      Buffer.from(row.credential),
      Buffer.from(row.nonce),
      this.keyOf(),
      aad(row.person_id, row.service, row.id),
    );
    return new Uint8Array(Buffer.from(text, "base64"));
  }

  private find(personId: string, service: string, accountId: string): Raw {
    const row = this.rows(personId, service).find((r) => r.id === accountId);
    if (!row) throw new ApiError("not_found", "There is no such account.");
    return row;
  }

  /** Reconnect one account in place, without changing the default or any space binding. */
  replace(personId: string, service: string, accountId: string, credential: LiveCredential): void {
    this.sync(personId, service);
    const row = this.find(personId, service, accountId);
    if (row.active === 1) {
      const result = this.port(service).write(personId, credential);
      if (result instanceof Promise)
        throw new ApiError("internal", "This service requires asynchronous reconnection.");
      this.db.run("update saved_accounts set meta = ?, account_label = ?, updated_at = ? where id = ?", [
        JSON.stringify(credential.meta ?? {}),
        credential.accountLabel,
        this.now(),
        row.id,
      ]);
    } else {
      const encrypted = seal(
        Buffer.from(credential.bytes).toString("base64"),
        this.keyOf(),
        aad(personId, service, row.id),
      );
      this.db.run(
        "update saved_accounts set meta = ?, account_label = ?, credential = ?, nonce = ?, updated_at = ? where id = ?",
        [
          JSON.stringify(credential.meta ?? {}),
          credential.accountLabel,
          encrypted.ciphertext,
          encrypted.nonce,
          this.now(),
          row.id,
        ],
      );
    }
    const previous = JSON.parse(row.meta) as Record<string, unknown>;
    if (previous.cliSecretId && previous.cliSecretId !== credential.meta?.cliSecretId)
      this.port(service).forget?.(personId, previous);
    this.changed(personId, service);
  }

  /** Puts another account in use. A switch the person makes clears what TurnPanel saw of its usage. */
  async switchTo(
    personId: string,
    service: string,
    accountId: string,
    opts: { automatic?: boolean } = {},
  ): Promise<void> {
    const port = this.port(service);
    await this.locked(`${personId}/${service}`, async () => {
      const run = async () => {
        this.sync(personId, service);
        const target = this.find(personId, service, accountId);
        if (target.active === 1) return;
        const bytes = this.credentialOf(target);
        const meta = JSON.parse(target.meta || "{}") as Record<string, unknown>;
        const stashed = this.stashActive(personId, service);
        try {
          await port.write(personId, { bytes, accountLabel: target.account_label, meta });
        } catch (err) {
          if (stashed) this.unstash(stashed);
          throw err;
        }
        this.db.run(
          `update saved_accounts set credential = null, nonce = null, active = 1, updated_at = ?
             ${opts.automatic ? "" : ", limited_at = null, limited_until = null"}
           where id = ?`,
          [this.now(), target.id],
        );
        this.changed(personId, service);
      };
      if (port.exclusive) await port.exclusive(personId, run);
      else await run();
    });
  }

  /** Forgets one account. The one in use gives way to the next in the order, or to nothing. */
  async remove(personId: string, service: string, accountId: string): Promise<void> {
    this.sync(personId, service);
    const row = this.find(personId, service, accountId);
    if (row.active === 1) {
      const next = this.rows(personId, service).find((r) => r.id !== row.id && r.credential !== null);
      if (next) {
        await this.switchTo(personId, service, next.id);
      } else {
        await this.port(service).clear(personId);
      }
    }
    this.port(service).forget?.(personId, JSON.parse(row.meta));
    this.db.run("delete from saved_accounts where id = ?", [row.id]);
    this.renumber(personId, service);
    this.changed(personId, service);
  }

  /** Signing out of the service forgets every account with it. */
  forget(personId: string, service: string): number {
    this.sync(personId, service);
    for (const row of this.rows(personId, service)) {
      this.port(service).forget?.(personId, this.metadata(personId, service, row.id));
    }
    const removed = this.db.run("delete from saved_accounts where person_id = ? and service = ?", [
      personId,
      service,
    ]).changes;
    if (removed > 0) this.changed(personId, service);
    return removed;
  }

  update(
    personId: string,
    service: string,
    accountId: string,
    change: {
      name?: string | null | undefined;
      rotation?: boolean | undefined;
      position?: number | undefined;
    },
  ): void {
    this.sync(personId, service);
    const row = this.find(personId, service, accountId);
    const now = this.now();
    if (change.name !== undefined) {
      const name = change.name?.trim() || null;
      this.db.run("update saved_accounts set name = ?, updated_at = ? where id = ?", [name, now, row.id]);
    }
    if (change.rotation !== undefined) {
      this.db.run("update saved_accounts set rotation = ?, updated_at = ? where id = ?", [
        change.rotation ? 1 : 0,
        now,
        row.id,
      ]);
    }
    if (change.position !== undefined) {
      const order = this.rows(personId, service).filter((r) => r.id !== row.id);
      order.splice(Math.min(change.position, order.length), 0, row);
      this.renumber(personId, service, order);
    }
    this.changed(personId, service);
  }

  private renumber(personId: string, service: string, order: Raw[] = this.rows(personId, service)): void {
    order.forEach((r, i) => {
      if (r.position !== i) this.db.run("update saved_accounts set position = ? where id = ?", [i, r.id]);
    });
  }

  private limited(r: Raw, now: string): boolean {
    return r.limited_until !== null && r.limited_until > now;
  }

  /** An account automatic switching may move to at some point: in the rotation, kept, and free of charges. */
  private candidate(r: Raw, allowPaid: boolean): boolean {
    return r.rotation === 1 && r.active !== 1 && r.credential !== null && (allowPaid || !r.bills_extra_at);
  }

  /** The next account automatic switching may move to after `from`, in order and round again; none limited. */
  private nextAfter(rows: Raw[], from: Raw | undefined, now: string, allowPaid: boolean): Raw | undefined {
    const start = from ? rows.indexOf(from) : -1;
    for (let i = 1; i <= rows.length; i += 1) {
      const r = rows[(start + i + rows.length) % rows.length];
      if (!r || r === from || !this.candidate(r, allowPaid) || this.limited(r, now)) continue;
      return r;
    }
    return undefined;
  }

  /** The soonest one of the accounts switching may use (the one in use among them) is free again. */
  private soonestFree(rows: Raw[], allowPaid: boolean): string | null {
    const times = rows
      .filter((r) => r.active === 1 || this.candidate(r, allowPaid))
      .map((r) => r.limited_until)
      .filter((t): t is string => Boolean(t))
      .sort();
    return times[0] ?? null;
  }

  /**
   * Whether a job waiting for usage may go on (harnesses.md §6, "Continuing by itself"): null when the account in use
   * or one switching may move to has usage as far as TurnPanel knows, else when the first of them is free again.
   */
  nextFree(personId: string, service: string): string | null {
    if (!this.rotates(personId, service)) return null;
    this.sync(personId, service);
    const now = this.now();
    const allowPaid = this.allowsPaid(personId, service);
    const rows = this.rows(personId, service);
    const active = rows.find((r) => r.active === 1);
    if (active && !this.limited(active, now)) return null;
    if (this.nextAfter(rows, active, now, allowPaid)) return null;
    return this.soonestFree(rows, allowPaid) ?? null;
  }

  /**
   * The account `usedId` (the one a job used; the one in use when not given) ran out of usage or hit a rate limit.
   * With automatic switching on, it is passed over until `resetsAt` (when the service said; else for an hour) and the
   * next account in the order is put in use, never one that bills extra usage unless the person allowed it. Every
   * account limited: nothing is switched, and the outcome says so (never round and round). Undefined when switching
   * is off or there is no other account.
   */
  async rotate(
    personId: string,
    service: string,
    usedId: string | undefined,
    resetsAt?: string,
  ): Promise<RotationOutcome | undefined> {
    if (!this.rotates(personId, service)) return undefined;
    const port = this.port(service);
    this.sync(personId, service);
    const now = this.now();
    const allowPaid = this.allowsPaid(personId, service);
    const given = resetsAt ? Date.parse(resetsAt) - this.clock().getTime() : Number.NaN;
    const holdMs = Number.isFinite(given)
      ? Math.min(Math.max(given, MIN_HOLD_MS), MAX_HOLD_MS)
      : LIMIT_HOLD_MS;
    let rows = this.rows(personId, service);
    const used = rows.find((r) => r.id === usedId) ?? rows.find((r) => r.active === 1);
    if (used) {
      this.db.run("update saved_accounts set limited_at = ?, limited_until = ? where id = ?", [
        now,
        new Date(this.clock().getTime() + holdMs).toISOString(),
        used.id,
      ]);
      this.changed(personId, service);
    }
    rows = this.rows(personId, service);
    const active = rows.find((r) => r.active === 1);
    const usedRow = rows.find((r) => r.id === used?.id);
    const fromName = usedRow ? accountName(this.view(usedRow)) : "the account in use";
    // Another job switched already: the one in use now is the next account, unless it ran out too.
    if (active && usedRow && active.id !== usedRow.id && !this.limited(active, now)) {
      return {
        kind: "switched",
        label: port.label,
        from: fromName,
        to: accountName(this.view(active)),
        toId: active.id,
        ...(active.bills_extra_at ? { billsExtra: true } : {}),
      };
    }
    const next = this.nextAfter(rows, usedRow ?? active, now, allowPaid);
    if (!next) {
      return {
        kind: "exhausted",
        label: port.label,
        accounts: rows
          .filter((r) => r.rotation === 1 || r.active === 1)
          .map((r) => accountName(this.view(r))),
        resumeAt: this.soonestFree(rows, allowPaid),
      };
    }
    await this.switchTo(personId, service, next.id, { automatic: true });
    return {
      kind: "switched",
      label: port.label,
      from: fromName,
      to: accountName(this.view(next)),
      toId: next.id,
      ...(next.bills_extra_at ? { billsExtra: true } : {}),
    };
  }

  /**
   * At a safe point (a job's process about to start): with switching on, an account in use that TurnPanel saw run out
   * gives way to the next one that hasn't. Nothing changes when none is free; the job then says why it stops.
   */
  async beforeStart(personId: string, service: string): Promise<RotationOutcome | undefined> {
    if (!this.rotates(personId, service)) return undefined;
    this.sync(personId, service);
    const now = this.now();
    const rows = this.rows(personId, service);
    const active = rows.find((r) => r.active === 1);
    if (!active || !this.limited(active, now)) return undefined;
    const next = this.nextAfter(rows, active, now, this.allowsPaid(personId, service));
    if (!next) return undefined;
    await this.switchTo(personId, service, next.id, { automatic: true });
    return {
      kind: "switched",
      label: this.port(service).label,
      from: accountName(this.view(active)),
      to: accountName(this.view(next)),
      toId: next.id,
    };
  }

  private view(r: Raw): { name: string | null; accountLabel: string | null; position: number } {
    return { name: r.name, accountLabel: r.account_label, position: r.position };
  }
}
