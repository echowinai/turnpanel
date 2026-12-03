import { randomBytes } from "node:crypto";
import type { Principal } from "@turnpanel/api";
import type { Settings } from "@turnpanel/config";
import { Database } from "../storage/database.js";
import { MemoryAudit } from "../testing/fakes.js";
import { createAuth, IP_HEADER, ORIGIN_HEADER, type TurnpanelAuth } from "./auth.js";
import { EmailSecondFactor } from "./email-second-factor.js";
import type { IdentityContext } from "./people.js";

/** Test setup shared by the identity tests: an in-memory directory, a fake mailbox, a fictional workspace. */
export const SAM = { name: "Sam Rivera", email: "sam@example.org", password: "correct horse battery 7" };
export const PRIYA = {
  name: "Priya Shah",
  email: "priya@example.org",
  password: "violet lantern harbour 42",
};

export class Harness {
  readonly db = Database.openMemory("cluster");
  readonly audit = new MemoryAudit();
  readonly mail: { to: string; subject: string; text: string }[] = [];
  readonly auth: TurnpanelAuth;
  readonly ctx: IdentityContext;
  /** The emailed code after a password, when the test asks for it (`secondFactor`). */
  readonly secondFactor: EmailSecondFactor | undefined;
  /** Milliseconds added to the emailed code's clock, to let codes and cooldowns run out. */
  codeClockOffset = 0;
  // Better Auth's rate limiter is per client address and shared by the process; one address per harness keeps tests apart.
  private static count = 0;
  private readonly ip = `192.168.${Math.floor(++Harness.count / 250)}.${Harness.count % 250}`;
  // Starts at the real time because Better Auth checks key and session expiry against the real clock.
  now = new Date();
  /** Sessions Better Auth ended, and people whose sessions were revoked, as the server hears of them (ticket #213). */
  readonly endedSessions: { id: string; userId: string }[] = [];
  readonly sessionsEndedFor: string[] = [];

  constructor(
    opts: {
      smtp?: boolean;
      hosts?: () => string[];
      methods?: () => Pick<Settings, "signInMethods">;
      /** The organization setting `email_second_factor`; left out, there is no code step at all. */
      secondFactor?: () => boolean;
    } = {},
  ) {
    const mailer =
      opts.smtp === false
        ? undefined
        : () => ({
            send: (to: string, subject: string, text: string) => {
              this.mail.push({ to, subject, text });
            },
          });
    this.secondFactor = opts.secondFactor
      ? new EmailSecondFactor({
          db: this.db,
          audit: this.audit,
          mailer: () => mailer?.(),
          enabled: opts.secondFactor,
          now: () => Date.now() + this.codeClockOffset,
        })
      : undefined;
    this.auth = createAuth({
      db: this.db,
      ...(opts.methods ? { methods: opts.methods } : {}),
      baseURL: "https://panel.example.org",
      ...(opts.hosts ? { hosts: opts.hosts } : {}),
      secret: randomBytes(32).toString("hex"),
      ...(mailer ? { smtp: mailer } : {}),
      ...(this.secondFactor ? { secondFactor: this.secondFactor } : {}),
      audit: this.audit,
      onSessionEnded: (session) => this.endedSessions.push(session),
    });
    this.ctx = {
      db: this.db,
      auth: this.auth,
      audit: this.audit,
      now: () => this.now,
      sessionsEnded: (personId) => this.sessionsEndedFor.push(personId),
      ...(this.secondFactor ? { secondFactor: this.secondFactor } : {}),
    };
    const t = "2030-01-01T00:00:00Z";
    this.db.run(
      "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values ('node_a', 'a', 'k', 'f', 'linux', 'x64', ?)",
      [t],
    );
    this.db.run(
      "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_one', 'One', 'regular', 'node_a', ?)",
      [t],
    );
    this.db.run(
      "insert into spaces (id, name, kind, home_node_id, created_at, archived_at) values ('spc_old', 'Old', 'regular', 'node_a', ?, ?)",
      [t, t],
    );
  }

  /** Calls a Better Auth route as the server would after `mountAuth` has set the origin header. */
  async post(
    path: string,
    body: unknown,
    o: { origin?: "local" | "lan" | "outside"; cookie?: string; userAgent?: string } = {},
  ): Promise<Response> {
    const headers = new Headers({
      "content-type": "application/json",
      [ORIGIN_HEADER]: o.origin ?? "lan",
      [IP_HEADER]: this.ip,
      "user-agent": o.userAgent ?? "test-agent",
    });
    if (o.cookie) headers.set("cookie", o.cookie);
    return this.auth.handler(
      new Request(`https://panel.example.org/api/auth${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
  }

  async get(path: string, o: { cookie?: string; userAgent?: string } = {}): Promise<Response> {
    const headers = new Headers({ [ORIGIN_HEADER]: "lan", "user-agent": o.userAgent ?? "test-agent" });
    if (o.cookie) headers.set("cookie", o.cookie);
    return this.auth.handler(new Request(`https://panel.example.org/api/auth${path}`, { headers }));
  }

  /** The session cookie from a sign-in response, ready to send back. */
  static cookieOf(res: Response): string {
    const set = res.headers.getSetCookie().find((c) => c.includes("session_token"));
    if (!set) throw new Error("The response set no session cookie.");
    return (set.split(";")[0] as string).trim();
  }

  /** The raw token a cookie carries (the value before the signature). */
  static tokenOf(cookie: string): string {
    const value = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1));
    return value.slice(0, value.lastIndexOf("."));
  }

  async signIn(email: string, password: string, o: Parameters<Harness["post"]>[2] = {}): Promise<Response> {
    return this.post("/sign-in/email", { email, password }, o);
  }

  asPerson(personId: string, role: Principal["workspaceRole"] = "owner"): Principal {
    return { caller: "session", personId, workspaceRole: role, spaces: "all", origin: "local" };
  }

  close(): void {
    this.db.close();
  }
}
