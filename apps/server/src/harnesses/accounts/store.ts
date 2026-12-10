import type { harnessTools } from "@turnpanel/api";
import { open, seal } from "../../secrets/cipher.js";
import type { Database } from "../../storage/database.js";
import { credentialEmail, emailOf } from "./identity.js";

type LoginState = harnessTools.HarnessLoginState;

/** Where a sign-in counts: every space (`""`) or one space, for a harness whose sign-in stays in a home folder. */
export const EVERY_SPACE = "";

/** A person's account with one harness, without its credential (harnesses.md §6). */
export interface HarnessAccountRow {
  personId: string;
  harness: string;
  spaceId: string;
  state: LoginState;
  accountLabel: string | null;
  hasCredential: boolean;
  version: number;
  checkedAt: string | null;
  signedInAt: string | null;
  updatedAt: string;
}

interface Raw {
  person_id: string;
  harness: string;
  space_id: string;
  state: LoginState;
  account_label: string | null;
  credential: Uint8Array | null;
  nonce: Uint8Array | null;
  version: number;
  checked_at: string | null;
  signed_in_at: string | null;
  updated_at: string;
}

const aad = (personId: string, harness: string, spaceId: string) =>
  `harness-account:${personId}:${harness}:${spaceId}`;

function toRow(r: Raw): HarnessAccountRow {
  return {
    personId: r.person_id,
    harness: r.harness,
    spaceId: r.space_id,
    state: r.state,
    accountLabel: r.account_label,
    hasCredential: r.credential !== null,
    version: r.version,
    checkedAt: r.checked_at,
    signedInAt: r.signed_in_at,
    updatedAt: r.updated_at,
  };
}

/**
 * People's harness accounts in the cluster directory (`harness_accounts`, data-schemas.md §2): the state each person
 * is in with each harness, and the credential TurnPanel keeps for them, sealed under the workspace data key like
 * workspace secrets. Credentials come out only through `credential`, which only the credential broker calls; no tool
 * returns one. `accountEmail` reads a kept sign-in here and gives out only the address it names.
 */
export class HarnessAccounts {
  private readonly keyOf: () => Buffer;
  private readonly signInListeners = new Set<(personId: string, harness: string) => void>();

  constructor(
    private readonly db: Database,
    dataKey: Buffer | (() => Buffer),
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.keyOf = typeof dataKey === "function" ? dataKey : () => dataKey;
  }

  /**
   * Hears of every new sign-in kept (saveSignIn: a login, a saved account switched in), never of a refresh of the
   * kept credential. Processes already running still hold the credential they started with.
   */
  onSignIn(listener: (personId: string, harness: string) => void): () => void {
    this.signInListeners.add(listener);
    return () => this.signInListeners.delete(listener);
  }

  private now(): string {
    return this.clock().toISOString();
  }

  get(personId: string, harness: string, spaceId: string = EVERY_SPACE): HarnessAccountRow | undefined {
    const r = this.db.get<Raw>(
      "select * from harness_accounts where person_id = ? and harness = ? and space_id = ?",
      [personId, harness, spaceId],
    );
    return r ? toRow(r) : undefined;
  }

  /** Every person's rows for a harness where it counts in `spaceId` (or in every space). */
  forHarness(harness: string, spaceId: string = EVERY_SPACE): HarnessAccountRow[] {
    return this.db
      .all<Raw>("select * from harness_accounts where harness = ? and space_id = ?", [harness, spaceId])
      .map(toRow);
  }

  forPerson(personId: string): HarnessAccountRow[] {
    return this.db
      .all<Raw>("select * from harness_accounts where person_id = ? order by harness, space_id", [personId])
      .map(toRow);
  }

  /**
   * Records what a check found. A check that began before the one already recorded never replaces it (checks overlap
   * while the sign-in dialog polls). The credential is left as it is.
   */
  recordState(input: {
    personId: string;
    harness: string;
    spaceId?: string;
    state: LoginState;
    accountLabel?: string | null;
    at?: string;
  }): void {
    const at = input.at ?? this.now();
    this.db.run(
      `insert into harness_accounts (person_id, harness, space_id, state, account_label, checked_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict (person_id, harness, space_id) do update set
         state = excluded.state,
         account_label = coalesce(excluded.account_label, case when excluded.state = 'signed_in' then harness_accounts.account_label end),
         checked_at = excluded.checked_at,
         updated_at = excluded.updated_at
       where harness_accounts.checked_at is null or excluded.checked_at >= harness_accounts.checked_at`,
      [
        input.personId,
        input.harness,
        input.spaceId ?? EVERY_SPACE,
        input.state,
        input.accountLabel ?? null,
        at,
        this.now(),
      ],
    );
  }

  /**
   * Keeps a new sign-in: the credential, signed in, a new version. Returns the version. The account label is the
   * email the sign-in's own file names, when it names one, else the one given.
   */
  saveSignIn(input: {
    personId: string;
    harness: string;
    credential: Uint8Array;
    accountLabel?: string | null;
  }): number {
    const now = this.now();
    const sealed = seal(
      Buffer.from(input.credential).toString("base64"),
      this.keyOf(),
      aad(input.personId, input.harness, EVERY_SPACE),
    );
    this.db.run(
      `insert into harness_accounts (person_id, harness, space_id, state, account_label, credential, nonce, version, checked_at, signed_in_at, updated_at)
       values (?, ?, '', 'signed_in', ?, ?, ?, 1, ?, ?, ?)
       on conflict (person_id, harness, space_id) do update set
         state = 'signed_in', account_label = excluded.account_label, credential = excluded.credential,
         nonce = excluded.nonce, version = harness_accounts.version + 1, checked_at = excluded.checked_at,
         signed_in_at = excluded.signed_in_at, updated_at = excluded.updated_at`,
      [
        input.personId,
        input.harness,
        credentialEmail(input.credential) ?? input.accountLabel ?? null,
        sealed.ciphertext,
        sealed.nonce,
        now,
        now,
        now,
      ],
    );
    for (const listener of this.signInListeners) {
      try {
        listener(input.personId, input.harness);
      } catch {
        // A listener never undoes a sign-in that is already kept.
      }
    }
    return this.get(input.personId, input.harness)?.version ?? 0;
  }

  /**
   * Replaces the credential with one the harness refreshed, only while the stored one is still `version` (another
   * process or node may have saved a newer one since). Returns the new version, or undefined when it lost.
   */
  replaceCredential(
    personId: string,
    harness: string,
    credential: Uint8Array,
    version: number,
  ): number | undefined {
    const sealed = seal(
      Buffer.from(credential).toString("base64"),
      this.keyOf(),
      aad(personId, harness, EVERY_SPACE),
    );
    // A refreshed file still names its account; it labels the sign-in if it hadn't been yet.
    const changed = this.db.run(
      `update harness_accounts set credential = ?, nonce = ?, version = version + 1,
         account_label = coalesce(?, account_label), updated_at = ?
       where person_id = ? and harness = ? and space_id = '' and version = ? and credential is not null`,
      [sealed.ciphertext, sealed.nonce, credentialEmail(credential), this.now(), personId, harness, version],
    ).changes;
    return changed > 0 ? version + 1 : undefined;
  }

  /**
   * The email of the person's kept sign-in, read from the credential itself (only the address comes out), and kept
   * as its account label when it wasn't yet: a sign-in made before labels were read gets one the first time it is
   * looked at. Null when the credential names no address.
   */
  accountEmail(personId: string, harness: string): string | null {
    const row = this.get(personId, harness);
    if (!row?.hasCredential) return null;
    const known = emailOf(row.accountLabel);
    if (known) return known;
    const kept = this.credential(personId, harness);
    const email = kept ? credentialEmail(kept.bytes) : null;
    if (email) this.setAccountLabel(personId, harness, email, kept?.version);
    return email;
  }

  /**
   * Labels the kept sign-in with who it belongs to, learned elsewhere (Claude's profile for a Claude Code token).
   * With `version`, only while the credential is still that one, so a label never lands on a newer sign-in.
   */
  setAccountLabel(personId: string, harness: string, label: string, version?: number): void {
    this.db.run(
      `update harness_accounts set account_label = ?
       where person_id = ? and harness = ? and space_id = '' and credential is not null
         and (? is null or version = ?)`,
      [label, personId, harness, version ?? null, version ?? null],
    );
  }

  /** The kept credential and its version. Only the credential broker calls this; never a tool. */
  credential(personId: string, harness: string): { bytes: Uint8Array; version: number } | undefined {
    const r = this.db.get<Raw>(
      "select * from harness_accounts where person_id = ? and harness = ? and space_id = ''",
      [personId, harness],
    );
    if (!r?.credential || !r.nonce) return undefined;
    const text = open(
      Buffer.from(r.credential),
      Buffer.from(r.nonce),
      this.keyOf(),
      aad(personId, harness, EVERY_SPACE),
    );
    return { bytes: new Uint8Array(Buffer.from(text, "base64")), version: r.version };
  }

  /** Forgets the person's account with the harness (sign-out). True when there was one. */
  remove(personId: string, harness: string, spaceId: string = EVERY_SPACE): boolean {
    return (
      this.db.run("delete from harness_accounts where person_id = ? and harness = ? and space_id = ?", [
        personId,
        harness,
        spaceId,
      ]).changes > 0
    );
  }
}
