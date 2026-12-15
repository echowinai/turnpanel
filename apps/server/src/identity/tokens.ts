import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Internal credentials are signed, so they can be verified without storing the token itself. */
const kindPrefix = { job: "tp_job_", run: "tp_run_", service: "tp_service_" } as const;
export type TokenKind = keyof typeof kindPrefix;

const base = z.object({
  spaceId: z.string().min(1),
  personId: z.string().min(1).optional(),
  exp: z.number().int(),
});
// `director`: the token of a person's Director job (director.md §3), which acts as that person in every space.
const jobClaims = base.extend({ jobId: z.string().min(1), director: z.literal(true).optional() });
// A run token may name the app whose tool program is running (apps.md section 6): it then acts as that app.
const runClaims = base.extend({
  runId: z.string().min(1),
  appId: z.string().min(1).optional(),
  service: z.object({ id: z.string().min(1), launchId: z.string().min(1) }).optional(),
});
const serviceClaims = z.object({
  personId: z.string().min(1).optional(),
  spaceId: z.string().min(1),
  serviceId: z.string().min(1),
  launchId: z.string().min(1),
});
export type JobClaims = z.infer<typeof jobClaims>;
export type RunClaims = z.infer<typeof runClaims>;

export type VerifiedToken =
  | { kind: "job"; claims: JobClaims }
  | { kind: "run"; claims: RunClaims }
  | { kind: "service"; claims: z.infer<typeof serviceClaims> };

export interface IssueOptions {
  spaceId: string;
  personId?: string;
  /** How long the token lives, in milliseconds. */
  ttlMs: number;
  /** Run tokens only: the app a tool program belongs to. */
  appId?: string;
  service?: RunClaims["service"];
  /** Job tokens only: the person's Director job (director.md §3). */
  director?: true;
}

export class TokenIssuer {
  private readonly key: Buffer;

  constructor(
    key: Uint8Array,
    private readonly now: () => number = Date.now,
  ) {
    if (key.length !== 32) {
      throw new Error(
        `The token key must be 32 bytes, but it is ${key.length}. Derive it from the organization key.`,
      );
    }
    this.key = Buffer.from(key);
  }

  issueJobToken(jobId: string, o: IssueOptions): string {
    return this.sign("job", {
      jobId,
      spaceId: o.spaceId,
      personId: o.personId,
      exp: this.now() + o.ttlMs,
      ...(o.director ? { director: true } : {}),
    });
  }

  issueRunToken(runId: string, o: IssueOptions): string {
    return this.sign("run", {
      runId,
      spaceId: o.spaceId,
      personId: o.personId,
      appId: o.appId,
      service: o.service,
      exp: this.now() + o.ttlMs,
    });
  }

  /** The supervisor checks the launch on every request. A VM process can outlive a server restart. */
  issueServiceToken(
    spaceId: string,
    serviceId: string,
    launchId: string,
    personId: string | null = null,
  ): string {
    return this.sign("service", { spaceId, serviceId, launchId, personId: personId ?? undefined });
  }

  /** Checks the signature and any time limit. The credential resolver checks whether the launch is live. */
  verify(token: string): VerifiedToken | null {
    const kind = (Object.keys(kindPrefix) as TokenKind[]).find((k) => token.startsWith(kindPrefix[k]));
    if (!kind) return null;
    const [payload, mac, ...rest] = token.slice(kindPrefix[kind].length).split(".");
    if (!payload || !mac || rest.length > 0) return null;
    const expected = this.mac(kind, payload);
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (kind === "service") {
      const parsed = serviceClaims.safeParse(json);
      return parsed.success ? { kind, claims: parsed.data } : null;
    }
    const parsed = (kind === "job" ? jobClaims : runClaims).safeParse(json);
    if (!parsed.success || parsed.data.exp <= this.now()) return null;
    return kind === "job"
      ? { kind, claims: parsed.data as JobClaims }
      : { kind, claims: parsed.data as RunClaims };
  }

  private sign(kind: TokenKind, claims: Record<string, unknown>): string {
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${kindPrefix[kind]}${payload}.${this.mac(kind, payload).toString("base64url")}`;
  }

  // The prefix is part of what is signed, so a job token can't be re-labelled as a run token.
  private mac(kind: TokenKind, payload: string): Buffer {
    return createHmac("sha256", this.key).update(`${kindPrefix[kind]}${payload}`).digest();
  }
}
