import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { ApiError, type AuditRecordInput } from "@turnpanel/api";
import { accountCodeEmail, accountCodeLifetimeSeconds } from "../notifications/email-templates.js";
import type { AuditRecorder } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import { FailureTracker, WindowLimiter } from "./lockout.js";

/**
 * The emailed code asked for after a correct password (identity.md section 3.2). A correct password doesn't sign
 * anyone in while it is on: it starts a challenge, emails a 6-digit code, and only the code makes the session.
 * Joining from an invitation with an email nobody has checked takes the same step, which marks the email verified.
 *
 * Challenges are kept in memory on the node that checked the password, like the password lockout: a restart only
 * means signing in again. A code is stored hashed, works once, and is good for `accountCodeLifetimeSeconds`.
 */

/** Wrong codes one challenge takes before it is void and the person signs in again. */
export const CODE_ATTEMPTS = 5;
/** How long after sending a code another may be asked for. */
export const RESEND_SECONDS = 30;
/** Codes one challenge sends in all, the first included. */
export const MAX_SENDS = 5;
/** How long a challenge lasts, so a code that ran out can still be replaced without the password again. */
export const CHALLENGE_SECONDS = 30 * 60;

export type SecondFactorPurpose = "sign_in" | "verify_email";

/** What the browser gets instead of a session: enough to show the code step. */
export interface SecondFactorChallenge {
  challenge: string;
  /** The address the code went to. */
  email: string;
  purpose: SecondFactorPurpose;
  /** When the code just sent stops working. */
  expiresAt: string;
  /** When another code may be asked for. */
  resendAt: string;
  attemptsLeft: number;
}

/** Why a code was refused; the sign-in page turns each into its own state. */
export type CodeRefusal = "wrong" | "expired" | "used" | "attempts" | "locked" | "cooldown" | "gone";

export interface SecondFactorMailer {
  send(to: string, subject: string, text: string, html: string): Promise<void> | void;
}

export interface EmailSecondFactorDeps {
  db: Database;
  audit: AuditRecorder;
  /** The sender in force now, or undefined when the organization can't send email. */
  mailer: () => SecondFactorMailer | undefined;
  /** The organization setting `email_second_factor`. */
  enabled: () => boolean;
  /** Shared with the password lockout, so wrong codes and wrong passwords for one email add up. */
  failures?: FailureTracker;
  now?: () => number;
}

interface Pending {
  personId: string;
  email: string;
  purpose: SecondFactorPurpose;
  codeHash: Buffer;
  codeExpiresAt: number;
  expiresAt: number;
  sentAt: number;
  sends: number;
  attemptsLeft: number;
  usedAt?: number;
}

/** Who is asking, for the audit record. */
export interface Caller {
  ip?: string | undefined;
  userAgent?: string | undefined;
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();

export class EmailSecondFactor {
  private readonly pending = new Map<string, Pending>();
  readonly failures: FailureTracker;
  private readonly now: () => number;
  /** Codes sent to one address, whatever the challenge, so nobody can fill a mailbox. */
  private readonly perEmail: WindowLimiter;

  constructor(private readonly d: EmailSecondFactorDeps) {
    this.now = d.now ?? Date.now;
    this.failures = d.failures ?? new FailureTracker(this.now);
    this.perEmail = new WindowLimiter(10, 10 * 60 * 1000, this.now);
  }

  /** Why the step isn't asked for now, or undefined when it is: off in settings, or no way to send email. */
  inactiveReason(): "off" | "no_email" | undefined {
    if (!this.d.enabled()) return "off";
    if (!this.d.mailer()) return "no_email";
    return undefined;
  }

  active(): boolean {
    return this.inactiveReason() === undefined;
  }

  /** Whether joining with this person's email still needs the code to prove it. */
  needsVerifiedEmail(personId: string): boolean {
    if (!this.active()) return false;
    const row = this.d.db.get<{ emailVerified: number }>(`select "emailVerified" from "user" where id = ?`, [
      personId,
    ]);
    return row !== undefined && row.emailVerified !== 1;
  }

  /** Starts a challenge for a person whose first factor just passed, and emails its first code. */
  async begin(
    person: { id: string; email: string },
    purpose: SecondFactorPurpose,
    caller: Caller = {},
  ): Promise<SecondFactorChallenge> {
    this.sweep();
    const challenge = randomBytes(32).toString("base64url");
    const key = sha256(challenge).toString("hex");
    const t = this.now();
    const entry: Pending = {
      personId: person.id,
      email: person.email,
      purpose,
      codeHash: Buffer.alloc(32),
      codeExpiresAt: 0,
      expiresAt: t + CHALLENGE_SECONDS * 1000,
      sentAt: 0,
      sends: 0,
      attemptsLeft: CODE_ATTEMPTS,
    };
    await this.sendCode(key, entry, caller);
    this.pending.set(key, entry);
    return this.view(challenge, entry);
  }

  /** Sends a new code for a challenge, replacing the last one, once the cooldown has passed. */
  async resend(challenge: string, caller: Caller = {}): Promise<SecondFactorChallenge> {
    const key = sha256(challenge).toString("hex");
    const entry = this.live(key, caller);
    const t = this.now();
    const wait = Math.ceil((entry.sentAt + RESEND_SECONDS * 1000 - t) / 1000);
    if (wait > 0)
      throw this.refuse("cooldown", entry, caller, `You can send a new code in ${wait} seconds.`, wait);
    if (entry.sends >= MAX_SENDS)
      throw this.refuse(
        "attempts",
        entry,
        caller,
        "That's as many codes as one sign-in sends. Sign in again to get a new one.",
      );
    await this.sendCode(key, entry, caller);
    return this.view(challenge, entry);
  }

  /** Checks a code. Success uses the challenge up and marks the email verified; the caller starts the session. */
  verify(
    challenge: string,
    code: string,
    caller: Caller = {},
  ): { personId: string; purpose: SecondFactorPurpose } {
    const key = sha256(challenge).toString("hex");
    const entry = this.live(key, caller);
    const locked = this.failures.waitSeconds(entry.email);
    if (locked > 0)
      throw this.refuse(
        "locked",
        entry,
        caller,
        `Too many failed attempts. Wait ${locked} seconds and try again.`,
        locked,
      );
    if (this.now() > entry.codeExpiresAt)
      throw this.refuse("expired", entry, caller, "This code has expired. Send a new code and use that one.");
    const given = code.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(given) || !timingSafeEqual(this.hashCode(key, given), entry.codeHash)) {
      entry.attemptsLeft -= 1;
      const wait = this.failures.failed(entry.email);
      if (entry.attemptsLeft <= 0) {
        this.pending.delete(key);
        throw this.refuse("attempts", entry, caller, "Too many wrong codes. Sign in again to get a new one.");
      }
      if (wait > 0)
        throw this.refuse(
          "locked",
          entry,
          caller,
          `Too many failed attempts. Wait ${wait} seconds and try again.`,
          wait,
        );
      const left = entry.attemptsLeft;
      throw this.refuse(
        "wrong",
        entry,
        caller,
        `That code isn't right. Check the latest email and try again (${left} ${left === 1 ? "try" : "tries"} left).`,
      );
    }
    entry.usedAt = this.now();
    this.failures.succeeded(entry.email);
    // The code reached that mailbox, which is what verifying an email means.
    this.d.db.run(`update "user" set "emailVerified" = 1 where id = ? and "emailVerified" <> 1`, [
      entry.personId,
    ]);
    return { personId: entry.personId, purpose: entry.purpose };
  }

  /** A challenge that can still take a code, else the refusal saying why not. */
  private live(key: string, caller: Caller): Pending {
    const entry = this.pending.get(key);
    if (!entry || this.now() > entry.expiresAt) {
      this.pending.delete(key);
      throw new ApiError("invalid_input", "This sign-in has expired. Sign in again to get a new code.", {
        reason: "gone",
      });
    }
    if (entry.usedAt !== undefined)
      throw this.refuse(
        "used",
        entry,
        caller,
        "This code has already been used. Sign in again if you need to.",
      );
    return entry;
  }

  private async sendCode(key: string, entry: Pending, caller: Caller): Promise<void> {
    const mailer = this.d.mailer();
    if (!mailer)
      throw new ApiError(
        "unavailable",
        "This organization can't send email right now, so no code could be sent. Try again later, or ask an admin.",
      );
    if (!this.perEmail.allow(entry.email))
      throw this.refuse(
        "cooldown",
        entry,
        caller,
        "Too many codes were sent to this address. Wait 10 minutes and try again.",
        600,
      );
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const { subject, text, html } = accountCodeEmail(
      code,
      entry.purpose === "sign_in" ? "sign-in" : "verify-email",
    );
    try {
      await mailer.send(entry.email, subject, text, html);
    } catch (err) {
      throw new ApiError(
        "unavailable",
        `The code couldn't be emailed (${(err as Error).message}). Try again, or ask an admin to check the email settings.`,
      );
    }
    const t = this.now();
    entry.codeHash = this.hashCode(key, code);
    entry.codeExpiresAt = t + accountCodeLifetimeSeconds * 1000;
    entry.sentAt = t;
    entry.sends += 1;
    this.d.audit.record({
      actor: this.actor(entry, caller),
      action: "sign_in_code.sent",
      outcome: "success",
      target: { type: "person", id: entry.personId },
      details: { purpose: entry.purpose, sends: entry.sends },
    });
  }

  private refuse(
    reason: CodeRefusal,
    entry: Pending,
    caller: Caller,
    message: string,
    retryAfter?: number,
  ): ApiError {
    this.d.audit.record({
      actor: this.actor(entry, caller),
      action: "sign_in_code.refused",
      outcome: "failure",
      reason,
      target: { type: "person", id: entry.personId },
      details: { purpose: entry.purpose },
    });
    const limited = reason === "attempts" || reason === "locked" || reason === "cooldown";
    return new ApiError(limited ? "rate_limited" : "invalid_input", message, {
      reason,
      attemptsLeft: Math.max(0, entry.attemptsLeft),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  }

  private hashCode(key: string, code: string): Buffer {
    return sha256(`${key}:${code}`);
  }

  private view(challenge: string, entry: Pending): SecondFactorChallenge {
    return {
      challenge,
      email: entry.email,
      purpose: entry.purpose,
      expiresAt: new Date(entry.codeExpiresAt).toISOString(),
      resendAt: new Date(entry.sentAt + RESEND_SECONDS * 1000).toISOString(),
      attemptsLeft: entry.attemptsLeft,
    };
  }

  private actor(entry: Pending, caller: Caller): AuditRecordInput["actor"] {
    return { type: "person", id: entry.personId, via: "session", ip: caller.ip, userAgent: caller.userAgent };
  }

  private sweep(): void {
    const t = this.now();
    for (const [key, entry] of this.pending) if (t > entry.expiresAt) this.pending.delete(key);
  }
}
