import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { type AuditRecordInput, newId } from "@turnpanel/api";
import type { Settings, SignInMethod } from "@turnpanel/config";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin, deviceAuthorization, emailOTP } from "better-auth/plugins";
import { accountCodeEmail, accountCodeLifetimeSeconds } from "../notifications/email-templates.js";
import type { AuditRecorder } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import type { EmailSecondFactor } from "./email-second-factor.js";
import { FailureTracker, WindowLimiter } from "./lockout.js";
import {
  assertPasswordAllowed,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  passwordProblem,
} from "./passwords.js";
import { sessionHashingAdapter } from "./session-hash.js";
import { allowsMethod, methodOff, passwordsOff } from "./sign-in-methods.js";
import { turnpanelSession } from "./turnpanel-session.js";

/**
 * Headers the server sets itself before a request reaches Better Auth. A client may send these too,
 * so `routes.ts` removes any client-sent copy first and only then writes the real values; nothing
 * outside that file may trust them. A request that arrives without the origin header (a test, a
 * script calling `auth.handler` directly) is treated as coming from outside, the strictest case.
 */
export const ORIGIN_HEADER = "x-turnpanel-origin";
export const IP_HEADER = "x-turnpanel-ip";

const DAY = 24 * 3600;

export interface AuthSmtp {
  send(to: string, subject: string, text: string, html: string): Promise<void> | void;
}

export interface AuthOptions {
  db: Database;
  /**
   * The workspace's front-door URL, such as https://panel.example.org. Decides cookie security and is the address
   * used when a call has no request behind it (a server-side `auth.api` call without a Host header).
   */
  baseURL: string;
  /**
   * The hosts (with port when not the default) the workspace answers on, read on every request: Better Auth takes
   * the request's own host as its base URL when it is listed, which is what makes a passkey belong to the address
   * it was made on (identity.md section 3). Without it only the host of `baseURL` is known.
   */
  hosts?: () => string[];
  /** At least 32 random characters; signs cookies. */
  secret: string;
  /** The sender in force, read on every use; undefined while the organization can't send email, and then no emailed code is ever sent. */
  smtp?: () => AuthSmtp | undefined;
  /**
   * The emailed code after a correct password (identity.md section 3.2). While it is active a correct password
   * answers `{ secondFactor }` instead of a session; its failures are the password lockout's too.
   */
  secondFactor?: EmailSecondFactor;
  audit: AuditRecorder;
  /** Extra origins allowed to post to the auth routes (for example a LAN address). */
  trustedOrigins?: string[] | (() => string[]);
  /** Tests inject a clock and counters; production leaves these out. */
  failures?: FailureTracker;
  /** The variant, read on every sign-in: Personal has no way to sign in but Sign in with TurnPanel (editions.md section 0). */
  variant?: () => "personal" | "server" | undefined;
  /** The organization's `sign_in_methods`, read on every request (identity.md section 3); all of them when left out. */
  methods?: () => Pick<Settings, "signInMethods">;
  /** Called once a session is gone (signed out, or ended by Better Auth), so what it opened can end too (ticket #213). */
  onSessionEnded?: (session: { id: string; userId: string }) => void;
}

/** In Personal these sign a person in, and Personal's one person signs in only through TurnPanel from elsewhere. */
const PERSONAL_SIGN_INS = [
  "/sign-in/email",
  "/sign-in/email-otp",
  "/email-otp/send-verification-otp",
  "/sign-in/passkey",
];

/** Which `sign_in_methods` entry each Better Auth route that signs someone in, or sets a password, belongs to. */
const METHOD_OF_PATH: [string, SignInMethod][] = [
  ["/sign-in/email-otp", "code"],
  ["/sign-in/email", "password"],
  ["/change-password", "password"],
  ["/passkey/generate-authenticate-options", "passkey"],
  ["/passkey/verify-authentication", "passkey"],
];

/** Better Auth routes that would bypass TurnPanel's own rules, or that don't work with hashed tokens. */
const DISABLED_PATHS = [
  // People are created by invitation or setup only (people.ts).
  "/sign-up/email",
  // Forgot password is TurnPanel's own emailed link (password-reset.ts); Better Auth's reset links and reset codes
  // would be a second way to do the same thing.
  "/request-password-reset",
  "/reset-password",
  "/forget-password",
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/forget-password/email-otp",
  // Compare listed tokens against the current one; people.ts lists and revokes sessions by id instead.
  "/list-sessions",
  "/revoke-session",
  "/revoke-other-sessions",
  // Roles, removal and keys go through people.ts and keys.ts so the owner rule, scopes and audit hold.
  "/admin/set-role",
  "/admin/create-user",
  "/admin/list-users",
  "/admin/get-user",
  "/admin/update-user",
  "/admin/ban-user",
  "/admin/unban-user",
  "/admin/impersonate-user",
  "/admin/stop-impersonating",
  "/admin/list-user-sessions",
  "/admin/revoke-user-session",
  "/admin/revoke-user-sessions",
  "/admin/remove-user",
  "/admin/set-user-password",
  "/admin/has-permission",
  "/api-key/create",
  "/api-key/update",
  "/api-key/delete",
  "/api-key/delete-all-expired-api-keys",
];

function actorFor(userId: string | undefined, headers: Headers | undefined): AuditRecordInput["actor"] {
  return {
    type: "person",
    id: userId ?? "unknown",
    via: "session",
    ip: headers?.get(IP_HEADER) ?? undefined,
    userAgent: headers?.get("user-agent") ?? undefined,
  };
}

/** A plain ULID, made by the one id generator in packages/api. */
function ulidBody(): string {
  return newId("message").slice("msg_".length);
}

/**
 * The part of Better Auth the rest of the server uses. Spelled out because the inferred type pulls
 * in types from packages that aren't ours to import, which breaks declaration output; this is also
 * the whole surface other modules are allowed to depend on.
 */
export interface TurnpanelAuth {
  handler(request: Request): Promise<Response>;
  options: { telemetry?: { enabled?: boolean } };
  api: {
    getSession(args: { headers: Headers }): Promise<{
      session: { id: string; userId: string; userAgent?: string | null; expiresAt: Date };
      user: { id: string; email: string };
    } | null>;
    /** A session for a person, set in the normal session cookie of the response (turnpanel-session.ts). */
    createTurnpanelSession(args: {
      body: { userId: string };
      headers: Headers;
      asResponse: true;
    }): Promise<Response>;
    verifyApiKey(args: { body: { key: string } }): Promise<{
      valid: boolean;
      key: {
        id: string;
        referenceId: string;
        enabled?: boolean | null;
        expiresAt?: Date | string | null;
      } | null;
    }>;
    createApiKey(args: {
      body: { name: string; userId: string; expiresIn?: number; metadata?: Record<string, unknown> };
    }): Promise<{ id: string; key: string; expiresAt?: Date | string | null }>;
  };
  $context: Promise<{
    password: { hash(password: string): Promise<string> };
    internalAdapter: {
      createUser(data: {
        email: string;
        name: string;
        emailVerified?: boolean;
        role?: string;
      }): Promise<{ id: string }>;
      linkAccount(data: {
        userId: string;
        providerId: string;
        accountId: string;
        password?: string;
      }): Promise<unknown>;
      deleteUser(userId: string): Promise<void>;
      findUserById(userId: string): Promise<{ id: string } | null>;
      findAccounts(userId: string): Promise<{ providerId: string; password?: string | null }[]>;
      updatePassword(userId: string, passwordHash: string): Promise<unknown>;
    };
  }>;
}

export function createAuth(opts: AuthOptions): TurnpanelAuth {
  const { db, baseURL, audit, secondFactor } = opts;
  const mailer = () => opts.smtp?.();
  const secure = baseURL.startsWith("https:");
  const failures = opts.failures ?? secondFactor?.failures ?? new FailureTracker();
  const codeLimiter = new WindowLimiter(5, 10 * 60 * 1000);

  const isRemoved = (email: string): boolean =>
    db.get(
      `select 1 as x from "user" u join people p on p.user_id = u.id where u.email = ? and p.removed_at is not null`,
      [email],
    ) !== undefined;

  const tooMany = (seconds: number) =>
    new APIError("TOO_MANY_REQUESTS", {
      message: `Too many failed attempts. Wait ${seconds} seconds and try again.`,
      code: "TOO_MANY_ATTEMPTS",
      retryAfter: seconds,
    });

  const emailOf = (body: unknown): string | undefined => {
    const email = (body as { email?: unknown } | undefined)?.email;
    return typeof email === "string" ? email.trim().toLowerCase() : undefined;
  };

  const auth = betterAuth({
    appName: "TurnPanel",
    // Dynamic: the base URL is the request's own host when the workspace answers on it, else `baseURL`. The list
    // is read on every request through the getter, so a tunnel that comes up later is covered.
    baseURL: {
      get allowedHosts() {
        return [...new Set([new URL(baseURL).host, ...(opts.hosts?.() ?? [])])];
      },
      fallback: baseURL,
      protocol: "auto",
    },
    basePath: "/api/auth",
    secret: opts.secret,
    trustedOrigins: () => {
      const extra = opts.trustedOrigins;
      return typeof extra === "function" ? extra() : (extra ?? []);
    },
    // Every outside call goes through the config module and can be turned off (AGENTS.md); Better
    // Auth's own usage report is simply never on.
    telemetry: { enabled: false },
    database: sessionHashingAdapter(db.raw()),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
      autoSignIn: false,
      // Resets are TurnPanel's own emailed links (password-reset.ts) or admin links, never Better Auth's reset mail.
    },
    session: {
      // 30 days idle, 7 on plain HTTP (identity.md §4). `updateAge` extends the expiry on use.
      expiresIn: (secure ? 30 : 7) * DAY,
      updateAge: DAY,
    },
    advanced: {
      // On HTTPS the cookies are `__Host-` ones, which a browser keeps to this one host: a sibling name on a shared
      // domain can't set or shadow them (identity.md §4). Better Auth's own secure prefix is `__Secure-`, which
      // still lets a sibling set them for the whole domain, so its prefix is off and ours is given instead.
      useSecureCookies: false,
      ...(secure ? { cookiePrefix: "__Host-better-auth" } : {}),
      defaultCookieAttributes: { secure },
      ipAddress: { ipAddressHeaders: [IP_HEADER] },
      database: {
        generateId: ({ model }) => {
          if (model === "user") return newId("person");
          if (model === "apikey") return newId("key");
          // Sessions, accounts, passkeys and the rest get a plain ULID: the body of an id from packages/api.
          return ulidBody();
        },
      },
    },
    rateLimit: {
      enabled: true,
      storage: "memory",
      window: 60,
      max: 120,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-in/email-otp": { window: 60, max: 10 },
        "/email-otp/send-verification-otp": { window: 60, max: 5 },
      },
    },
    disabledPaths: DISABLED_PATHS,
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: accountCodeLifetimeSeconds,
        storeOTP: "hashed",
        allowedAttempts: 5,
        disableSignUp: true,
        sendVerificationOnSignUp: false,
        async sendVerificationOTP({ email, otp, type }) {
          // The endpoint answers the same whether or not the email has an account; here we only
          // decide whether a message goes out. Removed people get nothing.
          const smtp = mailer();
          if (!smtp || isRemoved(email.toLowerCase())) return;
          // A reset is an emailed link (password-reset.ts), never a code.
          if (type === "forget-password") return;
          const { subject, text, html } = accountCodeEmail(otp, "sign-in");
          await smtp.send(email, subject, text, html);
        },
      }),
      // No fixed rpID or origin: the plugin then takes the relying party from the request's own host (the base URL
      // above) and the expected origin from the browser's Origin header, which Better Auth has already checked
      // against the trusted origins. routes.ts refuses passkey requests on a host that can't hold passkeys.
      passkey({ rpName: "TurnPanel" }),
      admin({ defaultRole: "member" }),
      apiKey({
        defaultPrefix: "tp_key_",
        enableMetadata: true,
        requireName: true,
        // The type says milliseconds, but 1.7.13 reads this value as seconds (the test in credentials.test.ts pins 90 days).
        keyExpiration: { defaultExpiresIn: 90 * DAY, maxExpiresIn: 365 },
        rateLimit: { enabled: false },
      }),
      turnpanelSession(),
      deviceAuthorization({
        validateClient: (clientId) => clientId === "turnpanel-cli" || clientId === "turnpanel-connect",
      }),
    ],
    databaseHooks: {
      session: {
        create: {
          // Written before the session exists, so a sign-in can't succeed without a record.
          before: async (session, ctx) => {
            audit.record({
              actor: actorFor(session.userId, ctx?.headers ?? undefined),
              action: "session.sign_in",
              outcome: "success",
              target: { type: "person", id: session.userId },
              details: { path: ctx?.path },
            });
          },
        },
        delete: {
          after: async (session) => {
            opts.onSessionEnded?.({ id: session.id, userId: session.userId });
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const path = ctx.path;
        const email = emailOf(ctx.body);

        if (opts.variant?.() === "personal" && PERSONAL_SIGN_INS.some((p) => path.startsWith(p))) {
          throw new APIError("FORBIDDEN", {
            message:
              "TurnPanel Personal has no passwords or accounts. On the computer it runs on you're already in; from another device, sign in with TurnPanel.",
            code: "PERSONAL_NO_SIGN_IN",
          });
        }

        // Methods the organization doesn't list are refused whoever asks (identity.md section 3). An emailed code
        // asked for to reset a password belongs to passwords; one asked for to sign in, to codes.
        const listed = opts.methods?.();
        if (listed) {
          const otpType = (ctx.body as { type?: unknown } | undefined)?.type;
          const method: SignInMethod | undefined =
            path === "/email-otp/send-verification-otp"
              ? otpType === "forget-password"
                ? "password"
                : "code"
              : METHOD_OF_PATH.find(([p]) => path === p)?.[1];
          if (method && !allowsMethod(listed, method))
            throw new APIError("FORBIDDEN", {
              message: method === "password" ? (passwordsOff(listed) ?? "") : methodOff(listed, method),
              code: "SIGN_IN_METHOD_OFF",
            });
        }

        if (path === "/sign-in/email" || path === "/sign-in/email-otp") {
          if (email) {
            const wait = failures.waitSeconds(email);
            if (wait > 0) throw tooMany(wait);
          }
        }

        // A correct password only starts the emailed code step while it is on (identity.md section 3.2): the password
        // is checked here, as Better Auth's own route would, and no session is made until the code comes back.
        if (path === "/sign-in/email" && secondFactor?.active() && email) {
          const password = (ctx.body as { password?: unknown } | undefined)?.password;
          const found = await ctx.context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
          const stored = found?.accounts.find(
            (a) => a.providerId === "credential" && a.accountId === found.user.id,
          )?.password;
          const banned = (found?.user as { banned?: unknown } | undefined)?.banned;
          let correct = false;
          if (typeof password === "string" && password.length <= MAX_PASSWORD_LENGTH) {
            if (stored) correct = await ctx.context.password.verify({ hash: stored, password });
            // The same work whether or not there is an account, so the time taken reveals nothing.
            else await ctx.context.password.hash(password);
          }
          if (!correct || !found || banned) {
            const wait = failures.failed(email);
            audit.record({
              actor: actorFor(undefined, ctx.headers),
              action: "session.sign_in_failed",
              outcome: "failure",
              reason: "wrong_password",
              target: { type: "person", name: email },
              details: wait > 0 ? { lockedSeconds: wait } : undefined,
            });
            throw new APIError("UNAUTHORIZED", {
              message: "Invalid email or password",
              code: "INVALID_EMAIL_OR_PASSWORD",
            });
          }
          try {
            const challenge = await secondFactor.begin(
              { id: found.user.id, email: found.user.email },
              "sign_in",
              {
                ip: ctx.headers?.get(IP_HEADER) ?? undefined,
                userAgent: ctx.headers?.get("user-agent") ?? undefined,
              },
            );
            return ctx.json({ secondFactor: challenge });
          } catch (err) {
            const e = err as { message?: string; code?: string; details?: { retryAfter?: number } };
            throw new APIError(e.code === "rate_limited" ? "TOO_MANY_REQUESTS" : "SERVICE_UNAVAILABLE", {
              message: e.message ?? "The sign-in code couldn't be sent. Try again.",
              code: e.code === "rate_limited" ? "TOO_MANY_ATTEMPTS" : "EMAIL_UNAVAILABLE",
              ...(e.details?.retryAfter ? { retryAfter: e.details.retryAfter } : {}),
            });
          }
        }

        if (
          path === "/email-otp/send-verification-otp" &&
          (ctx.body as { type?: unknown } | undefined)?.type === "forget-password"
        ) {
          throw new APIError("NOT_FOUND", {
            message: "Passwords are reset with an emailed link from Forgot password on the sign-in page.",
            code: "NOT_FOUND",
          });
        }

        if (path === "/email-otp/send-verification-otp") {
          if (!mailer()) {
            throw new APIError("NOT_FOUND", {
              message:
                "Emailed codes aren't set up on this organization. Sign in with a passkey or ask an admin for a link.",
              code: "EMAIL_NOT_CONFIGURED",
            });
          }
          // Limited per address whether or not it has an account, so the answer reveals nothing.
          if (email && !codeLimiter.allow(email)) throw tooMany(600);
        }

        if (path === "/sign-in/email-otp" && !mailer()) {
          throw new APIError("NOT_FOUND", {
            message:
              "Emailed codes aren't set up on this organization. Sign in with a passkey or ask an admin for a link.",
            code: "EMAIL_NOT_CONFIGURED",
          });
        }

        // Passwords chosen or changed are checked against the common list (sign-up is disabled).
        if (path === "/change-password") {
          const body = ctx.body as { newPassword?: string; password?: string } | undefined;
          const chosen = body?.newPassword ?? body?.password;
          const problem = typeof chosen === "string" ? passwordProblem(chosen) : undefined;
          if (problem) throw new APIError("BAD_REQUEST", { message: problem, code: "PASSWORD_NOT_ALLOWED" });
        }

        if (path === "/sign-out") {
          const token = await ctx.getSignedCookie(
            ctx.context.authCookies.sessionToken.name,
            ctx.context.secret,
          );
          const session = token ? await ctx.context.internalAdapter.findSession(token) : null;
          audit.record({
            actor: actorFor(session?.user.id, ctx.headers),
            action: "session.sign_out",
            outcome: "success",
            target: session ? { type: "person", id: session.user.id } : undefined,
          });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const path = ctx.path;
        const returned = ctx.context.returned;
        const failed = returned instanceof APIError;
        const email = emailOf(ctx.body);
        const session = ctx.context.newSession ?? ctx.context.session;
        const userId = session?.user.id;

        if (path === "/sign-in/email" || path === "/sign-in/email-otp") {
          if (failed && email) {
            const wait = failures.failed(email);
            // A lockout this very attempt caused is reported to the caller as such.
            audit.record({
              actor: actorFor(undefined, ctx.headers),
              action: "session.sign_in_failed",
              outcome: "failure",
              reason: path === "/sign-in/email" ? "wrong_password" : "wrong_code",
              target: { type: "person", name: email },
              details: wait > 0 ? { lockedSeconds: wait } : undefined,
            });
          } else if (email && !failed) {
            failures.succeeded(email);
          }
        }
        if (failed) return;

        if (path === "/passkey/verify-registration") {
          // The address it was made on is the host the relying party was taken from for this very request.
          const made = (returned as { id?: unknown } | undefined)?.id;
          const baseUrl = ctx.context.options.baseURL;
          if (typeof made === "string" && typeof baseUrl === "string") {
            db.run(`insert or replace into passkey_addresses (passkey_id, address) values (?, ?)`, [
              made,
              new URL(baseUrl).hostname,
            ]);
          }
          audit.record({
            actor: actorFor(userId, ctx.headers),
            action: "passkey.added",
            outcome: "success",
            target: { type: "person", id: userId },
          });
        }
        if (path === "/passkey/delete-passkey") {
          audit.record({
            actor: actorFor(userId, ctx.headers),
            action: "passkey.removed",
            outcome: "success",
            target: { type: "person", id: userId },
          });
        }
        if (path === "/change-password") {
          audit.record({
            actor: actorFor(userId, ctx.headers),
            action: "password.changed",
            outcome: "success",
            target: { type: "person", id: userId },
          });
        }
        if (path === "/revoke-sessions") {
          audit.record({
            actor: actorFor(userId, ctx.headers),
            action: "session.revoked",
            outcome: "success",
            target: { type: "person", id: userId },
          });
        }
      }),
    },
  });
  // Better Auth's inferred type is far wider than the surface above; this is the one place that narrows it.
  return auth as unknown as TurnpanelAuth;
}

export { assertPasswordAllowed };
