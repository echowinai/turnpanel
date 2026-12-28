import type { healthTools, SpaceVmStatus } from "@turnpanel/api";

import type { VerificationStatus } from "../audit/verification.js";
export const CHAIN_CACHE_MS = 10 * 60_000;
type HealthCheckResult = healthTools.HealthCheckResult;
type HealthStatus = healthTools.HealthStatus;

/**
 * Health checks are pure functions from collected facts to results (health.md §1), so each rule is
 * tested without a disk, a clock or a network.
 */

export interface HealthFacts {
  now: Date;
  platform: NodeJS.Platform;
  dataDir: string;
  /** The data folder's filesystem, or null when it couldn't be read. */
  disk: { freeBytes: number; totalBytes: number } | null;
  dataFolder: {
    exists: boolean;
    readable: boolean;
    writable: boolean;
    /** POSIX permission bits; undefined on Windows, where folder ACLs decide. */
    mode: number | undefined;
  };
  secretKey: {
    source: "key-file" | "credentials-directory" | "keychain" | undefined;
    /** Set when the key file can be read by other users on this computer. */
    fileTooOpen: string | undefined;
  };
  audit: {
    writable: boolean;
    chain: VerificationStatus;
  };
  clock: { offsetMs: number | null };
  certificate: {
    mode: "off" | "acme" | "tailscale" | "files";
    expiresAt: Date | null;
    problem: string | undefined;
  };
  vm: { available: boolean; reason: string };
  spaces: { id: string; name: string; status: SpaceVmStatus; stoppedOnPurpose: boolean }[];
  modelEngine: { expected: boolean; running: boolean; detail: string | undefined } | null;
  smtp: {
    configured: boolean;
    host: string | undefined;
    port: number | undefined;
    reachable: boolean | null;
    error: string | undefined;
  };
  /**
   * TurnPanel's mail bridge when `mail_transport` is turnpanel (notifications/mail.ts), or null (or left out) when
   * email goes through SMTP.
   */
  mailBridge?: {
    unavailable: string | null;
    limitedUntil: string | null;
    problem: string | null;
    lastSentAt: string | null;
  } | null;
  /** Whether anyone can sign in with the organization's `sign_in_methods` (identity.md section 3). */
  signIn?: {
    personal?: boolean;
    methods: string[];
    /** Why Sign in with TurnPanel is unavailable right now, or null when it works. */
    turnpanelProblem: string | null;
    /** Whether emailed codes can be sent. */
    codes: boolean;
    /** How many passkeys people have made. */
    passkeys: number;
  } | null;
  /** The TurnPanel add-on on this node, or null where the server doesn't report one. */
  addon: {
    state:
      | "not_installed"
      | "air_gap"
      | "refused"
      | "downloading"
      | "starting"
      | "running"
      | "failed"
      | "stopped";
    version: string | null;
    unsigned: boolean;
    path: string | null;
    reason: string | null;
    updateProblem: string | null;
    /** Why the copy bundled with this build was ignored, when it failed its check. */
    bundledProblem?: string | null;
  } | null;
  airGap: boolean;
  /**
   * Backups (backups.md section 6, step 5): each target's own state from the engine, worst first decided here.
   * Null or left out where the server reports none.
   */
  backups?: {
    targets: { id: string; name: string; status: HealthStatus; detail: string }[];
    /** Why the managed target file can't be used, or null. */
    problem: string | null;
  } | null;
}

const GIB = 1024 ** 3;
const DAY_MS = 86_400_000;

type Check = Omit<HealthCheckResult, "spaceId" | "fix"> & {
  spaceId?: string | null;
  fix?: HealthCheckResult["fix"] | undefined;
};

const make = (c: Check): HealthCheckResult => ({ ...c, spaceId: c.spaceId ?? null, fix: c.fix ?? null });

const gib = (bytes: number): string => `${(bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1)} GiB`;

export function diskFree(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.disk_free", scope: "node" as const, title: "Disk space for TurnPanel's data" };
  if (!f.disk) {
    return make({ ...base, status: "unknown", detail: `The free space of ${f.dataDir} couldn't be read.` });
  }
  const { freeBytes, totalBytes } = f.disk;
  const detail = `${gib(freeBytes)} free of ${gib(totalBytes)} where the data folder is.`;
  const fix = {
    label: "Free up disk space, or move the data folder to a bigger disk.",
    route: "/settings/health",
  };
  if (freeBytes < 1 * GIB) return make({ ...base, status: "critical", detail, fix });
  if (freeBytes < 5 * GIB || freeBytes / totalBytes < 0.05)
    return make({ ...base, status: "warn", detail, fix });
  return make({ ...base, status: "pass", detail });
}

export function dataFolderPermissions(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.data_permissions", scope: "node" as const, title: "Data folder permissions" };
  const d = f.dataFolder;
  if (!d.exists) {
    return make({
      ...base,
      status: "critical",
      detail: `${f.dataDir} doesn't exist.`,
      fix: { label: "Create the folder, or fix TURNPANEL_DATA_DIR." },
    });
  }
  if (!d.readable || !d.writable) {
    return make({
      ...base,
      status: "critical",
      detail: `TurnPanel can't ${!d.readable ? "read" : "write to"} ${f.dataDir}.`,
      fix: { label: "Give the account that runs TurnPanel access to the folder." },
    });
  }
  if (d.mode !== undefined && (d.mode & 0o077) !== 0) {
    return make({
      ...base,
      status: "warn",
      detail: `${f.dataDir} can be opened by other users on this computer (mode ${(d.mode & 0o777).toString(8)}).`,
      fix: {
        label: "Limit the folder to the account that runs TurnPanel.",
        command: `chmod 700 ${f.dataDir}`,
      },
    });
  }
  if (d.mode === undefined) {
    return make({
      ...base,
      status: "info",
      detail:
        "On this system, folder access is set by the folder's access list, which TurnPanel doesn't inspect. It can read and write the folder.",
    });
  }
  return make({
    ...base,
    status: "pass",
    detail: "Only the account that runs TurnPanel can use the data folder.",
  });
}

const KEY_SOURCES = {
  "key-file": "a key file",
  "credentials-directory": "the service's credentials folder",
  keychain: "the operating system's keychain",
} as const;

export function secretKeySource(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.secret_key", scope: "node" as const, title: "Node secret key" };
  const { source, fileTooOpen } = f.secretKey;
  if (!source)
    return make({
      ...base,
      status: "unknown",
      detail: "Where this node's secret key came from isn't known.",
    });
  if (fileTooOpen) {
    return make({
      ...base,
      status: "warn",
      detail: `The secret key is read from ${fileTooOpen}, and other users on this computer can open it.`,
      fix: {
        label: "Make the key file readable only by the account that runs TurnPanel.",
        command: `chmod 600 ${fileTooOpen}`,
      },
    });
  }
  return make({
    ...base,
    status: "pass",
    detail: `The secret key comes from ${KEY_SOURCES[source]}, outside the data folder.`,
  });
}

export function auditLogWritable(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.audit_writable", scope: "node" as const, title: "Audit log can be written" };
  return f.audit.writable
    ? make({ ...base, status: "pass", detail: "The audit log's folder is writable." })
    : make({
        ...base,
        status: "critical",
        detail:
          "TurnPanel can't write to the audit log's folder. Actions that must be recorded will be refused.",
        fix: { label: "Check the disk and the permissions of the data folder." },
      });
}

export function auditChain(f: HealthFacts): HealthCheckResult {
  return verificationCheck(f.audit.chain, f.now);
}

export function verificationCheck(state: VerificationStatus, now: Date): HealthCheckResult {
  const base = { id: "node.audit_chain", scope: "node" as const, title: "Audit log chain" };
  const c = state.result;
  const last =
    c && state.completedAt !== undefined
      ? ` Last ${state.mode} check completed at ${new Date(state.completedAt).toISOString()} with ${c.events} events and ${c.seals} seals.`
      : "";
  const pending = state.running
    ? ` Verification in progress (${state.running}) through event ${state.progress}.`
    : "";
  if (state.failed)
    return make({
      ...base,
      status: "critical",
      detail:
        `Audit verification could not complete.${last}${pending} ${c?.firstBreak?.problem ?? ""}`.trim(),
    });
  if (!c) return make({ ...base, status: "unknown", detail: `Audit verification is pending.${pending}` });
  if (c.ok) {
    const age = now.getTime() - (state.completedAt ?? 0);
    if (pending || age < 0 || age >= CHAIN_CACHE_MS)
      return make({
        ...base,
        status: "unknown",
        detail: `The previous audit result is stale.${last}${pending}`,
      });
    return make({ ...base, status: "pass", detail: `The local audit chain verified.${last}` });
  }
  return make({
    ...base,
    status: "critical",
    detail: `The audit log doesn't verify: ${c.firstBreak?.problem ?? "a record is missing or changed"}. Records after that point can't be trusted.${last}${pending}`,
    fix: {
      label: "Run an audit verification and keep a copy of the audit folder for investigation.",
      command: "turnpanel audit verify",
    },
  });
}

export function clockInSync(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.clock", scope: "node" as const, title: "Clock in sync" };
  const offset = f.clock.offsetMs;
  if (offset === null) {
    return make({
      ...base,
      status: "info",
      detail: "There's no other node to compare this clock with, so it wasn't checked.",
    });
  }
  const seconds = Math.abs(offset) / 1000;
  const detail = `This node's clock is ${seconds.toFixed(1)} seconds ${offset >= 0 ? "ahead of" : "behind"} the primary's.`;
  const fix = { label: "Turn on automatic time sync in the operating system." };
  if (seconds > 300) return make({ ...base, status: "critical", detail, fix });
  if (seconds > 5) return make({ ...base, status: "warn", detail, fix });
  return make({ ...base, status: "pass", detail });
}

export function httpsCertificate(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.https_certificate", scope: "node" as const, title: "HTTPS certificate" };
  const c = f.certificate;
  if (c.mode === "off")
    return make({ ...base, status: "info", detail: "HTTPS is off on the direct listener." });
  if (!c.expiresAt) {
    return make({
      ...base,
      status: "warn",
      detail: c.problem ?? "The certificate's expiry couldn't be read.",
      fix: { label: "Check the HTTPS settings.", route: "/settings/network" },
    });
  }
  const days = Math.floor((c.expiresAt.getTime() - f.now.getTime()) / DAY_MS);
  const renewing = c.mode === "acme" || c.mode === "tailscale";
  const fix = {
    label: renewing
      ? "Check that renewal can reach the certificate service."
      : "Install a new certificate file before it expires.",
    route: "/settings/network",
  };
  if (days < 0)
    return make({ ...base, status: "critical", detail: `The certificate expired ${-days} days ago.`, fix });
  if (days < 7)
    return make({ ...base, status: "critical", detail: `The certificate expires in ${days} days.`, fix });
  // A renewing certificate should be replaced a month early; this close to the end, renewal isn't working.
  if (days < (renewing ? 14 : 21)) {
    return make({
      ...base,
      status: "warn",
      detail: `The certificate expires in ${days} days${renewing ? " and hasn't been renewed" : ""}.`,
      fix,
    });
  }
  return make({ ...base, status: "pass", detail: `The certificate is valid for another ${days} days.` });
}

export function virtualisation(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.virtualisation", scope: "node" as const, title: "Virtualisation for spaces" };
  if (f.vm.available) return make({ ...base, status: "pass", detail: f.vm.reason });
  // Without it, spaces can't start; that matters once any space exists.
  return make({
    ...base,
    status: f.spaces.length > 0 ? "critical" : "warn",
    detail: `Spaces can't run on this node: ${f.vm.reason}`,
    fix: { label: "See what this system needs for virtualisation.", route: "/docs/platforms" },
  });
}

export function spaceVm(_f: HealthFacts, space: HealthFacts["spaces"][number]): HealthCheckResult {
  const base = {
    id: "space.vm_running",
    scope: "space" as const,
    spaceId: space.id,
    title: `${space.name} is running`,
  };
  const fix = { label: "Restart the space.", route: `/spaces/${space.id}/runtime` };
  switch (space.status) {
    case "running":
      return make({ ...base, status: "pass", detail: "The space's VM is running." });
    case "stopped":
      return space.stoppedOnPurpose
        ? make({
            ...base,
            status: "info",
            detail: "The space is stopped on purpose, and starts when it is needed.",
          })
        : make({
            ...base,
            status: "warn",
            detail: "The space is stopped and wasn't stopped on purpose.",
            fix,
          });
    case "starting":
    case "stopping":
    case "restarting":
      return make({ ...base, status: "info", detail: `The space is ${space.status}.` });
    case "crashed":
      return make({ ...base, status: "critical", detail: "The space's VM crashed.", fix });
    default:
      return make({
        ...base,
        status: "warn",
        detail: "The space can't run on its home node right now.",
        fix,
      });
  }
}

export function modelEngine(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.model_engine", scope: "node" as const, title: "Model engine" };
  const m = f.modelEngine;
  if (!m?.expected)
    return make({ ...base, status: "info", detail: "No local models are placed on this node." });
  if (m.running) return make({ ...base, status: "pass", detail: m.detail ?? "The model engine is running." });
  return make({
    ...base,
    status: "warn",
    detail: m.detail ?? "Models are placed on this node but the engine isn't running.",
    fix: { label: "Open Models to see why.", route: "/settings/models" },
  });
}

/** `workspace.mail`: whether email can go out, through SMTP or TurnPanel's mail bridge (health.md section 1). */
export function mailSending(f: HealthFacts): HealthCheckResult {
  const base = { id: "workspace.mail", scope: "workspace" as const, title: "Email sending" };
  const b = f.mailBridge;
  if (b) {
    const fix = {
      label: "Open Account to check the TurnPanel account connection.",
      route: "/settings/account",
    };
    if (b.unavailable)
      return make({ ...base, status: "warn", detail: `${b.unavailable} Email won't be sent.`, fix });
    if (b.problem) return make({ ...base, status: "warn", detail: b.problem });
    if (b.limitedUntil)
      return make({
        ...base,
        status: "warn",
        detail: `The allowance for email through TurnPanel is used up until ${b.limitedUntil}, so no email is sent until then.`,
      });
    return make({
      ...base,
      status: "pass",
      detail: `Email goes through TurnPanel's mail bridge as the connected account${b.lastSentAt ? `; the last was sent at ${b.lastSentAt}` : ""}.`,
    });
  }
  const s = f.smtp;
  if (!s.configured)
    return make({
      ...base,
      status: "info",
      detail: "Email isn't set up, so notifications and invitations can't be emailed.",
    });
  if (s.reachable === null)
    return make({ ...base, status: "unknown", detail: `${s.host}:${s.port} wasn't checked.` });
  if (s.reachable)
    return make({ ...base, status: "pass", detail: `${s.host}:${s.port} accepts connections.` });
  return make({
    ...base,
    status: "warn",
    detail: `${s.host}:${s.port} can't be reached${s.error ? ` (${s.error})` : ""}. Email won't be sent.`,
    fix: { label: "Check the SMTP settings and the network.", route: "/settings/email" },
  });
}

const METHOD_WORDS: Record<string, string> = {
  password: "a password",
  code: "an emailed code",
  passkey: "a passkey",
  turnpanel: "Sign in with TurnPanel",
};

/**
 * `workspace.sign_in`: a `sign_in_methods` list nobody can use right now locks everyone out, so it is critical
 * (identity.md section 3, decided 2026-11-11). The server never widens the list by itself; a one-time sign-in link
 * from the server's shell always works, and the fix says so.
 */
export function signInPossible(f: HealthFacts): HealthCheckResult {
  const base = { id: "workspace.sign_in", scope: "workspace" as const, title: "Ways to sign in" };
  const s = f.signIn;
  if (!s) return make({ ...base, status: "info", detail: "The ways to sign in weren't reported." });
  if (s.personal)
    return make({
      ...base,
      status: "info",
      detail:
        "TurnPanel Personal opens without signing in on this computer, and from other devices with Sign in with TurnPanel.",
    });
  const why: Record<string, string | null> = {
    password: null,
    code: s.codes ? null : "emailed codes aren't sent here",
    passkey: s.passkeys > 0 ? null : "nobody has made a passkey yet",
    turnpanel: s.turnpanelProblem,
  };
  const usable = s.methods.filter((m) => why[m] === null);
  const words = (list: string[]) => list.map((m) => METHOD_WORDS[m] ?? m).join(", ");
  if (usable.length > 0) {
    const off = s.methods.filter((m) => why[m]);
    return make({
      ...base,
      status: "pass",
      detail: `People can sign in with ${words(usable)}.${off.length ? ` Not right now: ${off.map((m) => `${METHOD_WORDS[m] ?? m} (${why[m]})`).join(", ")}.` : ""}`,
    });
  }
  return make({
    ...base,
    status: "critical",
    detail: `sign_in_methods allows only ${words(s.methods)}, and ${s.methods.map((m) => why[m]?.replace(/\.$/, "")).join("; ")}. Nobody can sign in until that changes.`,
    fix: {
      label:
        "Fix what is named above. Meanwhile `turnpanel signin-link <email>` on the server prints a one-time link that signs that person in.",
      command: "turnpanel signin-link <email>",
    },
  });
}

export function addonState(f: HealthFacts): HealthCheckResult {
  const base = { id: "node.addon", scope: "node" as const, title: "TurnPanel add-on" };
  const a = f.addon;
  if (!a) return make({ ...base, status: "unknown", detail: "The add-on's state wasn't reported." });
  const off =
    "the account connection, hosted models, TurnPanel's web search, the tunnel and the default marketplace are off";
  switch (a.state) {
    case "not_installed":
      return make({
        ...base,
        status: "info",
        detail: `This build has no TurnPanel add-on, so ${off}. Everything else works. The add-on comes with TurnPanel's official builds.`,
      });
    case "air_gap":
      return make({
        ...base,
        status: "info",
        detail: "Air-gapped mode is on, so the add-on is stopped and makes no outside calls.",
      });
    case "refused":
      return make({
        ...base,
        status: "warn",
        detail: `${a.reason ?? "The add-on from addon_path was refused."} Until then ${off}.`,
        fix: { label: "Remove addon_path, or set addon_unsigned to allow for development." },
      });
    case "running":
      if (a.unsigned)
        return make({
          ...base,
          status: "warn",
          detail: `The add-on${a.version ? ` ${a.version}` : ""} runs from addon_path (${a.path ?? "unknown"}) without a signature check. Use this only for development.`,
          fix: { label: "Remove addon_path to use the signed add-on." },
        });
      return make({
        ...base,
        status: a.updateProblem || a.bundledProblem ? "warn" : "pass",
        detail: a.updateProblem
          ? `The add-on ${a.version ?? ""} is running, but an update failed: ${a.updateProblem}`
          : a.bundledProblem
            ? `The add-on ${a.version ?? ""} is running, but ${a.bundledProblem}`
            : `The add-on ${a.version ?? ""} is running, signed and checked.`,
      });
    case "downloading":
    case "starting":
      return make({ ...base, status: "info", detail: "The add-on is starting." });
    default:
      return make({
        ...base,
        status: "warn",
        detail: `The add-on isn't running${a.reason ? `: ${a.reason}` : "."} Until it is, ${off}.`,
        fix: { label: "Read <data>/node/logs/addon.log, then restart TurnPanel." },
      });
  }
}

export function airGapState(f: HealthFacts): HealthCheckResult {
  const base = { id: "workspace.air_gap", scope: "workspace" as const, title: "Outside calls" };
  return f.airGap
    ? make({
        ...base,
        status: "info",
        detail:
          "Air-gapped mode is on. TurnPanel makes no outside calls: updates, the marketplace, hosted models and telemetry are off.",
      })
    : make({
        ...base,
        status: "pass",
        detail: "Outside calls are allowed, each with its own off switch in Settings.",
      });
}

const SEVERITY_ORDER: HealthStatus[] = ["critical", "warn", "unknown", "pass", "info"];

/**
 * `workspace.backups` (backups.md section 6, step 5): `info` with no target, else the worst target's state: `pass`
 * while the newest good restore point is younger than twice the schedule's interval, `warn` up to four times,
 * `critical` beyond.
 */
export function backupsRecent(f: HealthFacts): HealthCheckResult {
  const base = { id: "workspace.backups", scope: "workspace" as const, title: "Backups" };
  const b = f.backups;
  const fix = { label: "Open Settings > Backups", route: "/settings/backups" };
  if (!b) return make({ ...base, status: "info", detail: "Backups weren't reported." });
  if (b.problem && b.targets.length === 0) return make({ ...base, status: "warn", detail: b.problem, fix });
  if (b.targets.length === 0)
    return make({
      ...base,
      status: "info",
      detail: "Nothing is backed up to another place. Add an S3-compatible bucket in Settings > Backups.",
      fix: { label: "Add a place to back up to", route: "/settings/backups" },
    });
  const worst = [...b.targets].sort(
    (x, y) => SEVERITY_ORDER.indexOf(x.status) - SEVERITY_ORDER.indexOf(y.status),
  )[0] as (typeof b.targets)[number];
  const others = b.targets.filter((t) => t !== worst && t.status !== "pass" && t.status !== "info");
  const detail = [worst.detail, ...others.map((t) => t.detail), ...(b.problem ? [b.problem] : [])].join(" ");
  return make({
    ...base,
    status: worst.status,
    detail,
    ...(worst.status === "pass" || worst.status === "info" ? {} : { fix }),
  });
}

/** Every check, in a fixed order. */
export function runChecks(f: HealthFacts): HealthCheckResult[] {
  return [
    diskFree(f),
    dataFolderPermissions(f),
    secretKeySource(f),
    auditLogWritable(f),
    auditChain(f),
    clockInSync(f),
    httpsCertificate(f),
    virtualisation(f),
    ...f.spaces.map((s) => spaceVm(f, s)),
    modelEngine(f),
    mailSending(f),
    signInPossible(f),
    addonState(f),
    airGapState(f),
    backupsRecent(f),
  ];
}

const SEVERITY: Record<HealthStatus, number> = { critical: 4, warn: 3, unknown: 2, info: 1, pass: 0 };

/** Failing checks first, then in the order they were run. */
export function sortChecks(checks: HealthCheckResult[]): HealthCheckResult[] {
  return checks
    .map((c, i) => ({ c, i }))
    .sort((a, b) => SEVERITY[b.c.status] - SEVERITY[a.c.status] || a.i - b.i)
    .map((x) => x.c);
}

export function overallStatus(checks: readonly HealthCheckResult[]): HealthStatus {
  let worst: HealthStatus = "pass";
  for (const c of checks) if (SEVERITY[c.status] > SEVERITY[worst]) worst = c.status;
  // Info is not a problem: a workspace with only notes is healthy.
  return worst === "info" ? "pass" : worst;
}
