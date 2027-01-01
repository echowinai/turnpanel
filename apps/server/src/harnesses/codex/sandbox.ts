import { stripVTControlCharacters } from "node:util";
import { ApiError } from "@turnpanel/api";
import { endProcess, withTimeout } from "../streams.js";
import type { HarnessProcess, JobLaunch } from "../types.js";

// Run as the job's user, in its space, rather than testing the server's kernel or root's privileges.
// The sysctls alone cannot account for seccomp, AppArmor, or nested namespace limits, so they are only
// diagnostics. On hosts the actual Codex sandbox can succeed even if policy blocks unshare.
// Exit 42: not Linux (Codex uses a different sandbox). Exit 43: no
// `unshare` to ask, so nothing is known. Exit 1: `unshare` failed, with its message last.
export const NAMESPACE_PROBE = `
[ "$(uname -s)" = Linux ] || exit 42
for p in /proc/sys/kernel/unprivileged_userns_clone /proc/sys/user/max_user_namespaces /proc/sys/kernel/apparmor_restrict_unprivileged_userns /proc/self/attr/current; do
  printf '%s=%s\\n' "$p" "$(tr -d '\\000' 2>/dev/null < "$p" || echo missing)" >&2
done
printf 'image=%s\\n' "$(cat /usr/lib/turnpanel/image-version 2>/dev/null || echo unknown)" >&2
printf 'uptime=%s\\n' "$(cut -d' ' -f1 /proc/uptime 2>/dev/null)" >&2
printf 'user_namespaces_seen=%s\\n' "$(readlink /proc/[0-9]*/ns/user 2>/dev/null | sort -u | wc -l)" >&2
sed -n 's/^\\(Seccomp[^:]*\\):[[:space:]]*/\\1=/p' /proc/self/status >&2
if command -v bwrap >/dev/null 2>&1; then printf 'bwrap=%s\\n' "$(ls -l "$(command -v bwrap)")" >&2; fi
missing=0
if command -v unshare >/dev/null 2>&1; then
  out=$(unshare -Ur true 2>&1) && exit 0
  printf 'unshare=%s\\n' "$out" >&2
else
  missing=1
fi
# A host can grant bubblewrap a different AppArmor profile from unshare.
# Keep Codex output out of diagnostics (it can contain local configuration).
if [ "$#" = 2 ]; then
  "$1" sandbox -c "sandbox_mode=$2" -- /bin/true >/dev/null 2>&1 && exit 0
fi
[ "$missing" = 1 ] && exit 43
exit 1
`;

/** Errors `unshare(CLONE_NEWUSER)` gives, by the message `unshare` prints for them. */
const ERRNOS: [RegExp, string][] = [
  [/operation not permitted/i, "EPERM"],
  [/no space left on device/i, "ENOSPC"],
  [/cannot allocate memory/i, "ENOMEM"],
  [/resource temporarily unavailable/i, "EAGAIN"],
  [/too many users/i, "EUSERS"],
  [/invalid argument/i, "EINVAL"],
  [/permission denied/i, "EACCES"],
];

/**
 * Errors that come and go: the user namespace limit reached while earlier sandboxes' namespaces are still being
 * freed (ENOSPC, EUSERS), or the space short of memory for a moment (ENOMEM, EAGAIN). Worth asking again.
 */
const TRANSIENT = new Set(["ENOSPC", "ENOMEM", "EAGAIN", "EUSERS"]);

/** How long to wait before each further attempt. */
export const PROBE_RETRY_DELAYS_MS = [250, 1000];

const PROBE_TIMEOUT_MS = 5000;

export interface ProbeResult {
  outcome: "ok" | "not_linux" | "refused" | "unknown";
  /** `unshare`'s error, as an errno name, when it said one. */
  errno?: string;
  /** What the probe printed: the sysctls, AppArmor label, seccomp state, bubblewrap and `unshare`'s message. */
  diagnostics: Record<string, string>;
  /** Why nothing is known, for `unknown`. */
  cause?: string;
}

/** Reads the probe's `key=value` lines. */
export function parseDiagnostics(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stripVTControlCharacters(text).split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

export function errnoOf(message: string | undefined): string | undefined {
  if (!message) return undefined;
  return ERRNOS.find(([pattern]) => pattern.test(message))?.[1];
}

async function probeOnce(job: JobLaunch, executable?: string): Promise<ProbeResult> {
  let probe: HarnessProcess | undefined;
  try {
    // Not started as one of the job's processes (no `jobId`): when the job's last process ends, the guest agent
    // deletes the job's file-mode secrets and the egress proxy drops its bindings, and a probe that ends before
    // the harness starts would be that last process.
    const argv = ["/bin/sh", "-c", NAMESPACE_PROBE];
    const host = job.spaceRuntime === "host" && executable;
    if (host) {
      const mode =
        job.permissionMode === "on-request" && !job.backgroundCompletion ? "workspace-write" : "read-only";
      argv.push("codex-probe", executable, mode);
    }
    probe = await job.launcher.start({
      user: job.user,
      argv,
      cwd: job.workdir,
      env: host ? { HOME: job.home } : {},
      label: "Codex user namespace probe",
    });
    const started = probe;
    const decoder = new TextDecoder();
    let stderr = "";
    const read = Promise.all([
      (async () => {
        for await (const chunk of started.stderr) stderr += decoder.decode(chunk, { stream: true });
      })(),
      // Drain stdout too so a transport never holds completion behind an unread stream.
      (async () => {
        for await (const _ of started.stdout) {
          /* no output expected */
        }
      })(),
    ]);
    const [exit] = await withTimeout(
      Promise.all([started.exited, read]),
      PROBE_TIMEOUT_MS,
      "The user namespace probe timed out.",
    );
    const diagnostics = parseDiagnostics(stderr.slice(-8000));
    if (exit.code === 0) return { outcome: "ok", diagnostics };
    if (exit.code === 42) return { outcome: "not_linux", diagnostics };
    if (exit.code === 1) {
      const errno = errnoOf(diagnostics.unshare ?? stderr.slice(-2000));
      return { outcome: "refused", diagnostics, ...(errno ? { errno } : {}) };
    }
    return {
      outcome: "unknown",
      diagnostics,
      cause:
        exit.code === 43
          ? "unshare is not installed in the space"
          : `the probe ended with ${exit.code === null ? `signal ${exit.signal ?? "unknown"}` : `exit ${exit.code}`}`,
    };
  } catch (err) {
    return { outcome: "unknown", diagnostics: {}, cause: err instanceof Error ? err.message : String(err) };
  } finally {
    if (probe) await endProcess(probe, 1000).catch(() => {});
  }
}

/**
 * Asks, as the job's user, whether a user namespace can be made. An error that comes and goes, or a probe that
 * couldn't run, is asked again after a moment; a refusal that stays (EPERM from a seccomp filter or a sysctl) is
 * the answer at once.
 */
export async function probeUserNamespaces(
  job: JobLaunch,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  executable?: string,
): Promise<ProbeResult & { attempts: number }> {
  let result = await probeOnce(job, executable);
  let attempts = 1;
  for (const delay of PROBE_RETRY_DELAYS_MS) {
    const again =
      result.outcome === "unknown" || (result.outcome === "refused" && TRANSIENT.has(result.errno ?? ""));
    if (!again) break;
    await wait(delay);
    result = await probeOnce(job, executable);
    attempts++;
  }
  return { ...result, attempts };
}

/**
 * Codex's modes that ask need its own sandbox (bubblewrap, which needs a user namespace). Before starting one,
 * check that the namespace can be made; otherwise the job fails with what to do (harnesses.md, "Codex Linux
 * sandbox capability"). Every refusal is logged with its real cause.
 */
export async function requireCodexSandbox(
  job: JobLaunch,
  opts: {
    executable?: string;
    wait?: (ms: number) => Promise<void>;
    log?: (line: string, fields: object) => void;
  } = {},
): Promise<void> {
  if (!job.spaceRuntime || (job.spaceRuntime === "host" && process.platform === "win32")) return;
  const result = await probeUserNamespaces(job, opts.wait, opts.executable);
  if (result.outcome === "ok" || result.outcome === "not_linux") return;
  const log = opts.log ?? ((line: string, fields: object) => console.warn(line, fields));
  log("Codex sandbox unavailable", {
    spaceId: job.spaceId,
    jobId: job.jobId,
    runtime: job.spaceRuntime,
    image: job.spaceImage ?? result.diagnostics.image ?? "unknown",
    outcome: result.outcome,
    errno: result.errno ?? "unknown",
    attempts: result.attempts,
    ...(result.cause ? { cause: result.cause } : {}),
    diagnostics: result.diagnostics,
  });
  if (result.outcome === "unknown") {
    // A probe that couldn't run is no proof either way, and not the space's settings: say so, and leave the
    // person free to send again (a space just started or resumed, its agent reconnecting).
    throw new ApiError(
      "unavailable",
      `Couldn't check whether Codex's sandbox can run in this space (${result.cause}). Send your message again in a moment.`,
      { reason: "sandbox_check_failed" },
    );
  }
  const cause = result.errno ? ` (${result.errno})` : "";
  throw new ApiError(
    "unavailable",
    job.spaceRuntime === "host"
      ? `Codex could not create the user namespace its sandbox needs${cause}. Allow unprivileged user namespaces on this computer or run the job in a VM space.`
      : job.spaceRuntime === "container"
        ? "Codex could not create the user namespace its sandbox needs: this space is a container, and containers never allow one. Use Always allow for Codex here, or a VM space for Codex's own sandbox."
        : `Codex could not create the user namespace its sandbox needs in this space${cause}.`,
    {
      reason: job.spaceRuntime === "host" ? "host_sandbox_unavailable" : "space_sandbox_unavailable",
      ...(result.errno ? { errno: result.errno } : {}),
    },
  );
}
