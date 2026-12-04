import { createHash } from "node:crypto";
import type { HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import type { HarnessProcess, ProcessLauncher } from "../types.js";
import type { HarnessAccounts } from "./store.js";

/** Whose processes these are and where: the person, the space, the harness, and the person's home there. */
export interface BrokerTarget {
  personId: string;
  spaceId: string;
  entry: HarnessCatalogueEntry;
  /** The person's Linux user in the space. */
  user: string;
  /** The person's home in the space, as the launcher sees it. */
  home: string;
}

export interface CredentialBrokerDeps {
  accounts: HarnessAccounts;
  /** The platform a space's processes run on: the host's for a space on the host, Linux in a VM. Default Linux. */
  platformOf?(spaceId: string): NodeJS.Platform;
  /** How often a person's running processes' copies are read back while any runs. Default one minute. */
  syncIntervalMs?: number;
  /** Something went wrong copying a sign-in; never given the credential. */
  onError?(message: string, err: unknown): void;
  /** How long a capture looks again for a sign-in file that isn't there yet. Default five seconds. */
  captureWaitMs?: number;
}

/**
 * What became of a sign-in file a login wrote. `path` is where it was looked for, from the person's home (`~/...`).
 * Nothing here ever holds what the file says.
 */
export type CaptureResult =
  | { kept: true; path: string }
  | {
      kept: false;
      path: string;
      /**
       * missing: no file there; empty: a file with nothing in it; unreadable: the file couldn't be read; not_saved: it
       * was read but couldn't be kept; unsupported: this launcher or harness can't hand files back.
       */
      problem: "missing" | "empty" | "unreadable" | "not_saved" | "unsupported";
      /** Why, for unreadable, not_saved and unsupported: an error's message, never the file. */
      detail?: string;
      /** How long it was looked for, for missing and empty. */
      waitedMs?: number;
    };

/** A path inside the person's home as `~/...`, so a message names it the way the person sees it. */
function homeRelative(path: string, home: string): string {
  const root = home.replace(/[\\/]+$/, "");
  return path.startsWith(`${root}/`) ? `~/${path.slice(root.length + 1)}` : path;
}

/** An error's message, short, for saying why a sign-in file wasn't kept. */
function reasonOf(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
  return text.length > 200 ? `${text.slice(0, 200)}...` : text || "an unknown error";
}

/** One home a person's file credential is written into, and what TurnPanel last wrote there. */
interface HomeCopy {
  launcher: ProcessLauncher;
  user: string;
  path: string;
  /** Processes running with this copy. The file is removed when the last one ends. */
  live: number;
  written: { hash: string; version: number } | undefined;
  /** Goes up with every switch of account; a process started before it holds the account before. */
  generation: number;
  /**
   * Processes still running with the account before a switch. While there are any, nothing is read back from this
   * home (a refresh of theirs would be the old account's), and when the last ends the kept file is written again.
   */
  detached: number;
}

interface PersonCopies {
  homes: Map<string, HomeCopy>;
  timer: NodeJS.Timeout | undefined;
}

const hashOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** When a file credential was last refreshed, where the harness says (Codex's `last_refresh`). */
function refreshedAt(bytes: Uint8Array): number | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>;
    const at = typeof parsed.last_refresh === "string" ? Date.parse(parsed.last_refresh) : Number.NaN;
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

/** The long strings in a JSON credential (tokens), for a job's redactor. */
function secretStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (value.length >= 20 && Number.isNaN(Date.parse(value))) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) secretStrings(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) secretStrings(v, out);
  }
  return out;
}

/**
 * The credential broker (harnesses.md §6, "Accounts belong to the person"): the one place a person's harness
 * credential leaves the directory, and only for that person's own processes of that harness.
 *
 * - A token credential (Claude Code) goes into each process's environment and is never written anywhere.
 * - A file credential (Codex, Grok) is written into the person's home in the space before a process starts and read
 *   back after it ends, every minute while it runs, and before another process starts; a copy the harness changed
 *   (it refreshed its token) becomes the kept one, and is written into every other home where one of the person's
 *   processes runs, so their next refresh finds it. The file is removed when the person's last process in that
 *   space ends.
 *
 * Processes don't wait for each other: any number of the person's processes run at once on a shared lease, and only
 * the copying in and out takes the person's lock (per person and harness, in this server), so two copies never
 * cross. Between nodes the kept credential's version decides: a node writes back only over the version it read.
 */
export class CredentialBroker {
  private readonly people = new Map<string, PersonCopies>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly deps: CredentialBrokerDeps) {}

  /** Runs `fn` holding the person's lock for the harness; callers queue in order. */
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

  private copiesOf(key: string): PersonCopies {
    let copies = this.people.get(key);
    if (!copies) {
      copies = { homes: new Map(), timer: undefined };
      this.people.set(key, copies);
    }
    return copies;
  }

  /** A launcher whose processes get the person's account with the harness (and nothing for another harness). */
  wrap(launcher: ProcessLauncher, target: BrokerTarget): ProcessLauncher {
    const credential = target.entry.login.credential;
    if (!credential) return launcher;
    const broker = this;
    return {
      writeFile: (opts) => launcher.writeFile(opts),
      ...(launcher.installHarness ? { installHarness: launcher.installHarness.bind(launcher) } : {}),
      ...(launcher.readFile ? { readFile: launcher.readFile.bind(launcher) } : {}),
      ...(launcher.removeFile ? { removeFile: launcher.removeFile.bind(launcher) } : {}),
      ...(launcher.linkSkills ? { linkSkills: launcher.linkSkills.bind(launcher) } : {}),
      async start(opts) {
        if (credential.kind === "env") {
          const kept = broker.deps.accounts.credential(target.personId, target.entry.id);
          const generation = broker.deps.accounts.get(target.personId, target.entry.id)?.signedInAt;
          const env = kept
            ? { ...opts.env, [credential.env]: Buffer.from(kept.bytes).toString("utf8") }
            : opts.env;
          const proc = await launcher.start({ ...opts, env });
          proc.usageAccountGeneration = generation ?? undefined;
          return proc;
        }
        const lease = await broker.checkOut(launcher, target);
        let proc: HarnessProcess;
        try {
          proc = await launcher.start(
            credential.env ? { ...opts, env: { ...opts.env, ...credential.env } } : opts,
          );
        } catch (err) {
          if (lease !== undefined) await broker.checkIn(target, lease);
          throw err;
        }
        if (lease !== undefined) void proc.exited.then(() => broker.checkIn(target, lease)).catch(() => {});
        return proc;
      },
    };
  }

  /** What a job's events must never show: the person's credential for the harness, in the forms a process sees it. */
  redactions(personId: string, entry: HarnessCatalogueEntry): { name: string; value: string }[] {
    const credential = entry.login.credential;
    if (!credential) return [];
    const kept = this.deps.accounts.credential(personId, entry.id);
    if (!kept) return [];
    const text = Buffer.from(kept.bytes).toString("utf8");
    const name = `${entry.label} sign-in`;
    if (credential.kind === "env") return [{ name, value: text }];
    try {
      return secretStrings(JSON.parse(text)).map((value) => ({ name, value }));
    } catch {
      return [{ name, value: text }];
    }
  }

  private pathOf(target: BrokerTarget): string {
    const credential = target.entry.login.credential;
    if (credential?.kind !== "file") throw new Error(`${target.entry.label} keeps no file credential.`);
    const path =
      (this.deps.platformOf?.(target.spaceId) === "darwin" && credential.paths?.darwin) || credential.path;
    return `${target.home.replace(/[\\/]+$/, "")}/${path}`;
  }

  private homeKey(target: BrokerTarget): string {
    return JSON.stringify([target.spaceId, target.home]);
  }

  private keyOf(target: { personId: string; entry: { id: string } }): string {
    return `${target.personId}/${target.entry.id}`;
  }

  /**
   * Writes the kept file into the home before a process starts. Returns the home's generation the process starts in,
   * or undefined when the person has none kept.
   */
  private async checkOut(launcher: ProcessLauncher, target: BrokerTarget): Promise<number | undefined> {
    const key = this.keyOf(target);
    return this.locked(key, async () => {
      const copies = this.copiesOf(key);
      let home = copies.homes.get(this.homeKey(target));
      if (!home) {
        home = {
          launcher,
          user: target.user,
          path: this.pathOf(target),
          live: 0,
          written: undefined,
          generation: 0,
          detached: 0,
        };
        copies.homes.set(this.homeKey(target), home);
      }
      home.launcher = launcher;
      // A process already running here may have refreshed the file: read it back before anything is written.
      await this.sync(target, copies);
      const kept = this.deps.accounts.credential(target.personId, target.entry.id);
      if (!kept) {
        if (home.live === 0) copies.homes.delete(this.homeKey(target));
        return undefined;
      }
      const hash = hashOf(kept.bytes);
      if (home.written?.hash !== hash) {
        await launcher.writeFile({ user: home.user, path: home.path, bytes: kept.bytes, mode: 0o600 });
        home.written = { hash, version: kept.version };
      }
      home.live += 1;
      this.keepSyncing(target, copies);
      return home.generation;
    });
  }

  /** After a process ends: read its copy back, and remove the file once the person's last process there ended. */
  private async checkIn(target: BrokerTarget, generation: number): Promise<void> {
    const key = this.keyOf(target);
    await this.locked(key, async () => {
      const copies = this.copiesOf(key);
      const home = copies.homes.get(this.homeKey(target));
      if (!home) return;
      const before = generation < home.generation;
      // Read back while a process of the account before still counts, so its copy is never the one kept.
      const readable = await this.sync(target, copies);
      if (before) home.detached = Math.max(0, home.detached - 1);
      home.live = Math.max(0, home.live - 1);
      if (home.live > 0) {
        // The last process of the account before a switch ended: the file is the account in use's again, whatever
        // that process left in it.
        if (before && home.detached === 0) {
          const kept = this.deps.accounts.credential(target.personId, target.entry.id);
          if (kept) {
            await home.launcher
              .writeFile({ user: home.user, path: home.path, bytes: kept.bytes, mode: 0o600 })
              .then(() => {
                home.written = { hash: hashOf(kept.bytes), version: kept.version };
              })
              .catch((err) => this.deps.onError?.(`Couldn't write ${target.entry.label}'s sign-in`, err));
          }
        }
        return;
      }
      // A copy that couldn't be read is left in place rather than lose a refresh; the next start reads it again. One
      // the person signed out of (nothing written any more) goes.
      if (!home.written || readable.has(this.homeKey(target))) {
        await home.launcher.removeFile?.({ user: home.user, path: home.path }).catch(() => {});
        copies.homes.delete(this.homeKey(target));
      }
      if ([...copies.homes.values()].every((h) => h.live === 0)) this.stopSyncing(copies);
    });
  }

  private keepSyncing(target: BrokerTarget, copies: PersonCopies): void {
    if (copies.timer) return;
    const every = this.deps.syncIntervalMs ?? 60_000;
    copies.timer = setInterval(() => {
      void this.locked(this.keyOf(target), () => this.sync(target, copies)).catch((err) =>
        this.deps.onError?.(`Couldn't read back ${target.entry.label}'s sign-in`, err),
      );
    }, every);
    copies.timer.unref?.();
  }

  private stopSyncing(copies: PersonCopies): void {
    if (copies.timer) clearInterval(copies.timer);
    copies.timer = undefined;
  }

  /**
   * Reads back every home the broker wrote a copy into and that is still in use, keeps the newest copy, and writes it
   * into the homes that hold another. Call holding the person's lock. Returns the homes whose copy could be read
   * (or was missing).
   */
  private async sync(target: { personId: string; entry: HarnessCatalogueEntry }, copies: PersonCopies) {
    const readable = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const kept = this.deps.accounts.credential(target.personId, target.entry.id);
      if (!kept) return readable;
      const changed: Uint8Array[] = [];
      for (const [homeKey, home] of copies.homes) {
        if (!home.written || home.detached > 0) continue;
        let bytes: Uint8Array | undefined;
        try {
          bytes = home.launcher.readFile
            ? await home.launcher.readFile({ user: home.user, path: home.path })
            : undefined;
        } catch (err) {
          this.deps.onError?.(`Couldn't read back ${target.entry.label}'s sign-in`, err);
          continue;
        }
        readable.add(homeKey);
        if (bytes && bytes.length > 0 && hashOf(bytes) !== home.written.hash) changed.push(bytes);
      }
      // The newest copy wins: the harness's own refresh time where it records one; a copy the harness changed counts
      // as newer than the kept one when it doesn't.
      let winner: Uint8Array = kept.bytes;
      let winnerAt = refreshedAt(kept.bytes) ?? Number.NEGATIVE_INFINITY;
      let fromHome = false;
      for (const bytes of changed) {
        const at = refreshedAt(bytes) ?? Number.POSITIVE_INFINITY;
        if (!fromHome ? at >= winnerAt : at > winnerAt) {
          winner = bytes;
          winnerAt = at;
          fromHome = true;
        }
      }
      let version = kept.version;
      if (fromHome) {
        const saved = this.deps.accounts.replaceCredential(
          target.personId,
          target.entry.id,
          winner,
          kept.version,
        );
        // Another node saved a newer one since this was read: read again and decide again.
        if (saved === undefined) continue;
        version = saved;
      }
      const hash = hashOf(winner);
      for (const home of copies.homes.values()) {
        if (home.detached > 0) continue;
        if (!home.written || (home.written.hash === hash && home.written.version === version)) continue;
        if (home.written.hash !== hash) {
          try {
            await home.launcher.writeFile({ user: home.user, path: home.path, bytes: winner, mode: 0o600 });
          } catch (err) {
            this.deps.onError?.(`Couldn't write ${target.entry.label}'s sign-in`, err);
            continue;
          }
        }
        home.written = { hash, version };
      }
      return readable;
    }
    return readable;
  }

  /**
   * Keeps the file a sign-in just wrote into its own login home in a space, as the person's credential for every
   * space, and removes it there. Homes where one of the person's processes runs get the new copy. When it can't, says
   * why and where it looked, never what the file holds.
   */
  async capture(
    launcher: ProcessLauncher,
    target: BrokerTarget,
    accountLabel: string | null,
    /** The home the login ran with: its own, so the copies written into the person's home never cross it. */
    loginHome: string,
    /** Runs once the file is found, just before it is kept (an added account moves the one in use aside). */
    beforeSave?: () => void,
  ): Promise<CaptureResult> {
    if (target.entry.login.credential?.kind !== "file") {
      return { kept: false, path: "", problem: "unsupported", detail: "it keeps no sign-in file" };
    }
    const path = this.pathOf({ ...target, home: loginHome });
    const shownPath = homeRelative(path, target.home);
    const read = launcher.readFile?.bind(launcher);
    if (!read) {
      return {
        kept: false,
        path: shownPath,
        problem: "unsupported",
        detail: "this space gives TurnPanel no way to read files back",
      };
    }
    // The harness may still be finishing the file as its exit is seen: look again for a few seconds first.
    const waitMs = this.deps.captureWaitMs ?? 5_000;
    const deadline = Date.now() + waitMs;
    for (;;) {
      let found: Uint8Array | undefined;
      try {
        found = await read({ user: target.user, path });
      } catch (err) {
        return { kept: false, path: shownPath, problem: "unreadable", detail: reasonOf(err) };
      }
      if (found && found.length > 0) break;
      if (Date.now() >= deadline) {
        return { kept: false, path: shownPath, problem: found ? "empty" : "missing", waitedMs: waitMs };
      }
      await new Promise((r) => setTimeout(r, Math.min(250, Math.max(10, waitMs / 10))));
    }
    const key = this.keyOf(target);
    return this.locked(key, async (): Promise<CaptureResult> => {
      let bytes: Uint8Array | undefined;
      try {
        bytes = await read({ user: target.user, path });
      } catch (err) {
        return { kept: false, path: shownPath, problem: "unreadable", detail: reasonOf(err) };
      }
      if (!bytes || bytes.length === 0) {
        return { kept: false, path: shownPath, problem: bytes ? "empty" : "missing", waitedMs: waitMs };
      }
      let version: number;
      try {
        if (beforeSave) {
          // What the person's running processes refreshed is read back first, so the copy moved aside is the freshest.
          const running = this.people.get(key);
          if (running) await this.sync(target, running);
          beforeSave();
        }
        version = this.deps.accounts.saveSignIn({
          personId: target.personId,
          harness: target.entry.id,
          credential: bytes,
          accountLabel,
        });
      } catch (err) {
        // What failed here had the file in hand, so its message isn't shown; it goes to the log (without the file).
        this.deps.onError?.(`Couldn't keep ${target.entry.label}'s new sign-in`, err);
        return { kept: false, path: shownPath, problem: "not_saved", detail: "TurnPanel couldn't store it" };
      }
      await launcher.removeFile?.({ user: target.user, path }).catch(() => {});
      const hash = hashOf(bytes);
      const copies = this.copiesOf(key);
      // The new sign-in replaces whatever the person's running processes hold, in this space too.
      for (const home of copies.homes.values()) {
        if (!home.written) continue;
        await home.launcher
          .writeFile({ user: home.user, path: home.path, bytes, mode: 0o600 })
          .then(() => {
            home.written = { hash, version };
          })
          .catch((err) => this.deps.onError?.(`Couldn't write ${target.entry.label}'s sign-in`, err));
      }
      return { kept: true, path: shownPath };
    });
  }

  /** Removes what a login that didn't finish may have left in its own home. */
  async discardLogin(launcher: ProcessLauncher, target: BrokerTarget, loginHome: string): Promise<void> {
    if (target.entry.login.credential?.kind !== "file") return;
    await launcher.removeFile?.({ user: target.user, path: this.pathOf({ ...target, home: loginHome }) });
  }

  /**
   * Runs `fn` holding the person's lock for the harness, for a switch to another of their accounts (harnesses.md §6,
   * "Several accounts"): what their running processes refreshed is read back first, so the freshest copy is the one
   * moved aside, and afterwards nothing those processes hold is read back over the account now in use. Their copies
   * stay until they end; the next process anywhere gets the new account.
   */
  async exclusive<T>(personId: string, entry: HarnessCatalogueEntry, fn: () => Promise<T>): Promise<T> {
    const key = this.keyOf({ personId, entry });
    return this.locked(key, async () => {
      const copies = this.people.get(key);
      if (copies) await this.sync({ personId, entry }, copies);
      const out = await fn();
      if (copies) {
        for (const home of copies.homes.values()) {
          home.generation += 1;
          home.detached = home.live;
          home.written = undefined;
        }
      }
      return out;
    });
  }

  /** Sign-out: the kept credential is already gone; remove the copies in homes where nothing of the person runs. */
  async signedOut(personId: string, entry: HarnessCatalogueEntry): Promise<void> {
    const key = this.keyOf({ personId, entry });
    await this.locked(key, async () => {
      const copies = this.people.get(key);
      if (!copies) return;
      for (const [homeKey, home] of copies.homes) {
        // A running process keeps its copy until it ends; nothing is written back over the sign-out.
        if (home.live > 0) {
          home.written = undefined;
          continue;
        }
        await home.launcher.removeFile?.({ user: home.user, path: home.path }).catch(() => {});
        copies.homes.delete(homeKey);
      }
    });
  }
}
