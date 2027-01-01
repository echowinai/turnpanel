import { rm } from "node:fs/promises";
import { ApiError, type accountsTools, HARNESS_DEFAULT_MODEL, harnessTools, newId } from "@turnpanel/api";
import {
  accountScopeOf,
  acpWrapperId,
  behindPin,
  findHarness,
  HARNESS_CATALOGUE,
  type HarnessCatalogueEntry,
  harnessInstallDir,
  isAlwaysAllow,
  offersLatest,
  pinnedVersion,
} from "@turnpanel/api/harnesses";
import { modelIdFor, resolveSubAgent } from "../jobs/subagent-policy.js";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import type { HarnessInstallRecipe } from "../runtime/types.js";
import type { SavedAccounts } from "../saved-accounts/store.js";
import type { PersonSecrets } from "../secrets/person-secrets.js";
import { readDefaultHarnessModel, readSubAgentHarnesses } from "../spaces/settings-tools.js";
import type { Database } from "../storage/database.js";
import type { CaptureResult, CredentialBroker } from "./accounts/broker.js";
import { emailOf } from "./accounts/identity.js";
import { EVERY_SPACE, type HarnessAccounts } from "./accounts/store.js";
import { AcpSignedOut, probeAcpModels } from "./acp/models.js";
import type { AntigravityUsageReading } from "./antigravity-usage.js";
import { type ClaudeApiModel, claudeModelsFor, claudeModelsFromApi } from "./claude-code/models.js";
import type { ClaudeUsageApi } from "./claude-usage-api.js";
import { CODEX_FALLBACK_MODELS, probeCodexModels } from "./codex/models.js";
import { readEnvText, withHarnessPin, withoutHarnessPin, writeEnvText } from "./env-harnesses.js";
import { HarnessHealthStore } from "./health.js";
import { harnessBinary } from "./installed-adapters.js";
import type { LatestReleases } from "./latest-releases.js";
import type { HarnessModelReports } from "./models.js";
import { TerminalScreen } from "./terminal-screen.js";
import type { HarnessProcess, ProcessLauncher } from "./types.js";
import { type HarnessUsageReports, probeHarnessUsage } from "./usage.js";
import { UsageBurn } from "./usage-burn.js";
import type { SnapshotKey, UsageSnapshots } from "./usage-snapshots.js";

type HarnessInfo = harnessTools.HarnessInfo;
type HarnessChannel = harnessTools.HarnessChannel;
type LoginState = harnessTools.HarnessLoginState;

export interface HarnessToolsDeps {
  route?(req: CallRequest): Promise<unknown>;
  installPolicy?(space: string): "host" | "unsupported" | "offline" | "open";
  /** The space's database (`harness_installs`, `space_settings`). */
  db(spaceId: string): Database;
  /**
   * Whether the space may use Always allow (harnesses.md §7): when not, those modes aren't offered or kept as the
   * space's choice. Absent: it may.
   */
  alwaysAllowed?(spaceId: string): boolean;
  /** People's harness accounts: their state with each harness and the sign-ins TurnPanel keeps (harnesses.md §6). */
  accounts: HarnessAccounts;
  /** Hands a person's processes their kept sign-in, and keeps what a login wrote. */
  broker: CredentialBroker;
  /** A person signed in to a harness: their running processes of it still hold the previous credential. */
  signedIn?(spaceId: string, personId: string, harness: string): void;
  /** People's secrets for every space, where provider API keys for harnesses are saved. */
  personSecrets?: PersonSecrets;
  /** A person's several accounts with a harness: a sign-in that adds one moves the one in use aside first. */
  savedAccounts?: SavedAccounts;
  /** Spaces on this node the person can open, for the Accounts list's "sign in from" (best first). */
  signInSpaces?(personId: string): { id: string; name: string }[];
  /** Starts processes in the space: its VM through the guest agent, or the host for the Super Space. */
  launcher(spaceId: string): ProcessLauncher;
  /** `m-<shortid>` for a person (guest-agent.md §4). */
  linuxUser(personId: string): string;
  /** Where a person's home is from the harness's side (`/home/m-<shortid>`). */
  home(spaceId: string, linuxUser: string): string;
  /** Host path of the space's `space.env.toml` (it lives in the space folder, base-image.md §3). */
  envFilePath(spaceId: string): string;
  /** The people in the space, so an admin can see everyone's sign-in state. */
  members(spaceId: string): string[];
  isSpaceAdmin(personId: string, spaceId: string): boolean;
  /** Tells the composition root that a space's installed harnesses changed, so it rebuilds that space's adapters. */
  installedChanged?(spaceId: string, harness: string): void;
  /** Tells the runtime the environment file changed so it can apply it. */
  envChanged?(spaceId: string): void;
  /** The version of the built-in harness, from the base image's manifest. */
  builtinVersion?(harness: string): string | undefined;
  /** The Linux user installs run as when the launcher can't run recipes as root (the host). */
  installUser?: string;
  /** The platform the host launcher runs on: what a Windows computer can't run is refused with the reason. */
  platform?: NodeJS.Platform;
  /** The user that runs version checks: any user that can read the install, never root. */
  versionUser?: string;
  /**
   * Where a harness is installed, as the launcher sees it. In a VM it is `/opt/harnesses/<id>`; the Super Space
   * installs under a writable folder in its data (`<data>/super/<nodeId>/opt/harnesses`).
   */
  installDir?(spaceId: string, harness: string): string;
  /**
   * The variables the person's and the space's secrets put in a job, each set to a placeholder (never a value), so an
   * API-key harness's status command, and the sign-in state, can see that a key is there.
   */
  keyEnv?(spaceId: string, personId: string): Record<string, string>;
  /** Forwards a local-callback login's loopback port to the node's loopback (vm-networking.md section 6). */
  loginCallbacks?: { forward(spaceId: string, port: number): Promise<{ close(): Promise<void> }> };
  catalogue?: readonly HarnessCatalogueEntry[];
  clock?: () => Date;
  /** How long an install may run before it is given up on. */
  installTimeoutMs?: number;
  /** How long `harnesses.login` waits for the harness to print its link. */
  loginStartTimeoutMs?: number;
  /** How long finishing a copy-code flow waits for the harness to take the pasted code. */
  loginFinishTimeoutMs?: number;
  /** How long after a code typed on a terminal its Enter follows, so it isn't taken as part of a paste. */
  terminalEnterDelayMs?: number;
  /** How long a login attempt may wait for the person before it is ended. */
  loginTtlMs?: number;
  /** The models running harnesses reported, per space (`harnesses.models`). */
  modelReports?: HarnessModelReports;
  /** The allowances people's jobs reported (Claude Code's `rate_limit_event`), for `harnesses.usage`. */
  usageReports?: HarnessUsageReports;
  usageBurn?: UsageBurn;
  usageChanged?(
    spaceId: string,
    personId: string,
    harness: string,
    accountKey: string,
    windows: harnessTools.HarnessUsageWindow[],
  ): void;
  runningSubagents?(spaceId: string, jobId: string): number;
  /**
   * How many jobs in the space run a process of the harness now. An automatic update waits until none do: it
   * replaces the install folder, and a running process would load its next files, or start its next helper, from
   * the new version while its own code is the old one.
   */
  runningProcesses?(spaceId: string, harness: string): number;
  /** Keeps each account's last usage reading across restarts (harnesses.md §9, "Snapshots"). */
  usageSnapshots?: UsageSnapshots;
  /**
   * A newer usage reading of the person's account with the harness (or a failed refresh) is in the cache, so open
   * Usage widgets read it from there (`usage.changed` on `workspace:accounts`).
   */
  usageFetched?(personId: string, harness: string): void;
  /** Where failures nobody else sees are written: a usage read that failed. */
  log?(line: string): void;
  /**
   * The newest releases of npm packages, for harnesses a space installs from the latest channel (harnesses.md §6,
   * "Release channel"). Absent: the newest release is never known, so those spaces keep what they have and a new
   * install takes the pin.
   */
  latestReleases?: LatestReleases;
  /** Whether each installed harness runs; job starts feed it too (harnesses.md §6, "Repair"). */
  health?: HarnessHealthStore;
  /** How long `harnesses.models` waits for a Codex or ACP harness started only to list its models. */
  modelProbeTimeoutMs?: number;
  /** Reads Claude Code limits from Claude's usage endpoint; without it, only the CLI is asked (harnesses.md §9). */
  claudeUsage?: ClaudeUsageApi;
  /**
   * Reads Antigravity limits from Google's quota service with the person's kept sign-in file (harnesses.md §9);
   * without it Antigravity reports none.
   */
  antigravityUsage?(file: string | undefined): Promise<AntigravityUsageReading>;
}

/** The versions an install or update puts in place, and the channel that named them. */
interface Target {
  channel: HarnessChannel;
  version: string;
  /** The ACP package's version, where the harness has one. */
  acpVersion: string | undefined;
}

interface InstallRow {
  harness: string;
  version: string;
  installed_at: string;
  installed_by: string | null;
  /** The harness's ACP package's version, where it has one (`acp.wrapper`). */
  acp_version: string | null;
}

/** What the server can read from the `harness_installs` table: the harnesses installed in a space, with their versions. */
export function installedHarnesses(db: Database): Map<string, { version: string; installedAt: string }> {
  return new Map(
    db
      .all<InstallRow>("select harness, version, installed_at, installed_by from harness_installs")
      .map((r) => [r.harness, { version: r.version, installedAt: r.installed_at }]),
  );
}

// OSC sequences (hyperlinks, titles) and CSI sequences (colours): harnesses print both around the link and code.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes on purpose
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes on purpose
const CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Text a person can read: terminal escapes removed. */
export function plain(text: string): string {
  return text.replace(OSC, "").replace(CSI, "").replace(/\r/g, "");
}

async function readAll(
  stream: AsyncIterable<Uint8Array>,
  into: { text: string },
  onChunk?: (piece: string) => void,
  preserveStart = false,
): Promise<void> {
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream) {
      const piece = decoder.decode(chunk, { stream: true });
      into.text += piece;
      if (into.text.length > 200_000) {
        const end = into.text.lastIndexOf("\n", 16_000);
        const head = preserveStart ? into.text.slice(0, end > 0 ? end : 16_000) : "";
        const tail = into.text.slice(-100_000);
        into.text = head
          ? `${head}\n[Middle of output omitted]\n${tail.slice(tail.indexOf("\n") + 1)}`
          : tail;
      }
      onChunk?.(piece);
    }
  } catch {
    // a closed pipe is the end of the output
  }
}

/**
 * A vendor's installer on the host, like the VM's recipe (guest-agent.md §3). The script installs into the folder it
 * gets as HOME, so it isn't staged elsewhere and moved in (Cursor's links its program by absolute path). It is
 * downloaded whole first: piped into bash, a script that exits early closes the pipe and curl fails with exit 23.
 * The previous install is moved aside, since some scripts (Antigravity's) do nothing when their program is already
 * there, and put back if the new one fails. `$1` is the install folder, `$2` the script's address, `$3` a version.
 */
export const VENDOR_INSTALL_SCRIPT = `set -eo pipefail
target=$1
mkdir -p "\${target%/*}"
stage=$(mktemp -d "\${target}.install.XXXXXX")
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && { [ -e "$stage/previous" ] || [ -L "$stage/previous" ]; }; then
    rm -rf "$target"
    mv "$stage/previous" "$target"
  fi
  rm -rf "$stage"
  return "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
curl -fsSL "$2" -o "$stage/install.sh"
if [ -e "$target" ] || [ -L "$target" ]; then
  mv "$target" "$stage/previous"
fi
mkdir -p "$target"
bash "$stage/install.sh" \${3:+"$3"}
`;

/** Runs a command to its end and returns what it printed, or gives up on it after `timeoutMs`. */
async function run(
  launcher: ProcessLauncher,
  opts: { user: string; argv: string[]; cwd: string; env: Record<string, string>; label: string },
  timeoutMs: number,
  installing = false,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return runProcess(await launcher.start(opts), timeoutMs, installing);
}

async function runProcess(
  proc: HarnessProcess,
  timeoutMs: number,
  installing = false,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  const out = { text: "" };
  const err = { text: "" };
  void readAll(proc.stdout, out, undefined, installing);
  void readAll(proc.stderr, err, undefined, installing);
  const output = () => plain(installing ? `${err.text}\n${out.text}` : `${out.text}\n${err.text}`).trim();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs);
  });
  const result = await Promise.race([proc.exited, timedOut]);
  clearTimeout(timer);
  if (result === true) {
    await proc.signal("SIGKILL").catch(() => {});
    return { code: null, output: output(), timedOut: true };
  }
  // The streams end with the process; give them a tick to flush.
  await new Promise((r) => setTimeout(r, 20));
  return { code: result.code, output: output(), timedOut: false };
}

/** Runs an install recipe through the launcher and returns what `run` would. */
async function runRecipe(
  start: (recipe: HarnessInstallRecipe) => Promise<HarnessProcess>,
  recipe: HarnessInstallRecipe,
  timeoutMs: number,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return runProcess(await start(recipe), timeoutMs, recipe.kind !== "remove");
}

/** Keep the first line in the error message and give the UI the captured output to copy. */
function installDiagnostic(message: string, output: string) {
  if (!output) return new ApiError("unavailable", message);
  const firstLine = output.split("\n", 1)[0];
  return new ApiError("unavailable", `${message}\n${firstLine}`, { installLog: output });
}

function installFailure(label: string, result: { code: number | null; output: string; timedOut: boolean }) {
  const { code, output, timedOut } = result;
  const network =
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ERR_SOCKET_TIMEOUT)\b|npm (?:error|ERR!) network |curl: \((?:5|6|7|28|52|55|56)\)/i.test(
      output,
    );
  const binary = /failed to install the right opencode CLI package/i.test(output)
    ? output.match(/opencode-linux-(arm64|x64)/i)
    : null;
  const summary = timedOut
    ? `Installing ${label} took too long and was stopped.`
    : binary
      ? `OpenCode couldn't install or run its Linux ${binary[1]} binary package.`
      : `Installing ${label} failed (exit code ${code}).`;
  return installDiagnostic(network ? `${summary} Check the space's network and try again.` : summary, output);
}

interface ActiveLogin {
  callback?: { close(): Promise<void> } | undefined;
  loginId: string;
  personId: string;
  harness: string;
  proc: HarnessProcess;
  out: { text: string };
  /** For a login on a pty: its screen, which is where its text is read from (see `TerminalScreen`). */
  screen?: TerminalScreen | undefined;
  exited: { code: number | null } | undefined;
  /** For a sign-in TurnPanel keeps as a file: the home the login runs with, apart from the person's own. */
  loginHome?: string | undefined;
  /** Removes what the login left in its home, for one that ends without its sign-in kept. */
  discard?: (() => Promise<void>) | undefined;
  /** The sign-in adds an account beside the one in use rather than replacing it (harnesses.md §6). */
  newAccount?: boolean | undefined;
  timer: NodeJS.Timeout;
  expiresAt: string;
}

/**
 * How long one account's usage reading stands. The providers' usage endpoints are rate limited per account (a
 * person's own CLI says "Usage endpoint is rate limited until ..." when TurnPanel asked too often), so a reading,
 * or a failed attempt, is reused this long; Refresh asks again only once it is a couple of minutes old.
 */
const USAGE_FRESH_MS = 15 * 60_000;
const USAGE_REFRESH_MIN_MS = 2 * 60_000;

const tail = (text: string, n = 400) => text.trim().slice(-n);

/**
 * What a person is told when a file login ended well but its sign-in wasn't kept: what was checked, where, and what
 * was found. Never what the file holds.
 */
export function notKeptMessage(
  entry: HarnessCatalogueEntry,
  found: (CaptureResult & { kept: false }) | undefined,
): string {
  const credential = entry.login.credential;
  const where = found?.path || (credential?.kind === "file" ? `~/${credential.path}` : "its sign-in file");
  const waited = found?.waitedMs ? Math.max(1, Math.round(found.waitedMs / 1000)) : 0;
  const seconds = waited ? ` after waiting ${waited} second${waited === 1 ? "" : "s"}` : "";
  const why = !found
    ? `couldn't find the sign-in it saves (${where})`
    : found.problem === "missing"
      ? `found no sign-in file at ${where}, where it was told to save it${seconds ? `,${seconds}` : ""}`
      : found.problem === "empty"
        ? `found the sign-in file at ${where} empty${seconds}`
        : found.problem === "unreadable"
          ? `couldn't read the sign-in file at ${where} (${found.detail ?? "no reason given"})`
          : found.problem === "not_saved"
            ? `read the sign-in file at ${where} but couldn't keep it (${found.detail ?? "no reason given"})`
            : `couldn't look for the sign-in file at ${where}: ${found.detail ?? "this space can't read it back"}`;
  return `${entry.label} finished signing in, but TurnPanel ${why}. Start again, and if this repeats, ask an admin to check the space.`;
}

const TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;

/** A login on a pty: wide enough that neither its link nor its token wraps. */
const TERMINAL_SIZE = { cols: 1000, rows: 50 };

/**
 * The token a login printed (Claude Code's setup-token): the first match of `pattern`, joined with the lines that
 * continue it, since the harness wraps a long token at its terminal width. Undefined while there is none, or while
 * the output may still continue it; `final` (the harness has exited) takes what is there.
 */
export function tokenOf(output: string, pattern: string, final = false): string | undefined {
  const text = plain(output);
  const m = new RegExp(pattern).exec(text);
  if (!m) return undefined;
  let token = m[0];
  // The last piece is a line still being printed.
  const lines = text.slice(m.index + m[0].length).split("\n");
  if (lines.length === 1) return final ? token : undefined;
  // Something after the token on its own line ends it.
  if ((lines[0] ?? "").trim() !== "") return token;
  for (let i = 1; i < lines.length; i += 1) {
    const piece = (lines[i] ?? "").trim();
    const continues = piece !== "" && TOKEN_CHARS.test(piece);
    if (i === lines.length - 1) return final ? token + (continues ? piece : "") : undefined;
    if (!continues) return token;
    token += piece;
  }
  return token;
}

/** The loopback port a local-callback login waits on: in the link's redirect address, or printed beside it. */
export function callbackPortOf(link: string, output: string): number | null {
  for (const text of [safeDecode(link), safeDecode(output)]) {
    const m = /(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})/.exec(text);
    if (m) {
      const port = Number(m[1]);
      if (port >= 1024 && port <= 65535) return port;
    }
  }
  return null;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * The Tools page's harness tools (harnesses.md §6): what is installed in a space, installing and removing it on the
 * data disk, each person's sign-in (run as their own Linux user, kept for them in every space by the credential
 * broker), signing out, and the permission mode each harness starts in.
 */
/** What the harness tools give the rest of the server besides the tools themselves. */
export interface HarnessUpdates {
  /**
   * Brings a space's installed harnesses (or the one named) to the versions this TurnPanel pins, ACP packages included
   * (harnesses.md section 6, "Updates"). Resolves when they are current or an update failed; it never throws.
   */
  bringCurrent(spaceId: string, harness?: string): Promise<void>;
}

export function registerHarnessTools(registry: ToolRegistry, deps: HarnessToolsDeps): HarnessUpdates {
  const catalogue = deps.catalogue ?? HARNESS_CATALOGUE;
  const now = () => (deps.clock ?? (() => new Date()))().toISOString();
  const find = (id: string): HarnessCatalogueEntry => {
    const entry = catalogue.find((h) => h.id === id) ?? findHarness(id);
    if (!entry) {
      throw new ApiError(
        "not_found",
        `${id} isn't a harness TurnPanel supports. Choose one from the Tools page: ${catalogue.map((h) => h.id).join(", ")}.`,
      );
    }
    return entry;
  };
  const spaceOf = (spaceId: string | undefined): string => {
    if (!spaceId) throw new ApiError("invalid_input", "Choose a space for this.");
    return spaceId;
  };
  const personOf = (personId: string | undefined): string => {
    if (!personId) throw new ApiError("unauthenticated", "Sign in first.");
    return personId;
  };

  const health = deps.health ?? new HarnessHealthStore(deps.clock);

  // A harness's own models (harnesses.md section 3, Models): probes in flight, by harness, space and person, and a
  // count of the installs each space's harness has had, so a probe of the version before doesn't report its list.
  type ModelsOutput = ReturnType<typeof harnessTools.harnessesModels.output.parse>;
  const probes = new Map<string, Promise<ModelsOutput>>();
  const installGeneration = new Map<string, number>();
  const generationOf = (spaceId: string, harness: string) =>
    installGeneration.get(`${spaceId}/${harness}`) ?? 0;
  /** The harness changed in the space: its model list is asked for again, not reused from the version before. */
  const forgetModels = (spaceId: string, harness: string) => {
    installGeneration.set(`${spaceId}/${harness}`, generationOf(spaceId, harness) + 1);
    deps.modelReports?.forget(spaceId, harness);
    for (const key of probes.keys()) if (key.startsWith(`${harness}/${spaceId}/`)) probes.delete(key);
  };
  const dirOf = (spaceId: string, id: string) => deps.installDir?.(spaceId, id) ?? harnessInstallDir(id);
  const binPath = (spaceId: string, entry: HarnessCatalogueEntry) =>
    harnessBinary(entry, dirOf(spaceId, entry.id));

  const settings = (db: Database): Record<string, string> => {
    const row = db.get<{ value: string }>("select value from space_settings where key = 'permission_modes'");
    return row ? (JSON.parse(row.value) as Record<string, string>) : {};
  };

  const installRow = (db: Database, id: string) =>
    db.get<InstallRow>(
      "select harness, version, installed_at, installed_by, acp_version from harness_installs where harness = ?",
      [id],
    );

  const channels = (db: Database): Record<string, string> => {
    const row = db.get<{ value: string }>("select value from space_settings where key = 'harness_channels'");
    return row ? (JSON.parse(row.value) as Record<string, string>) : {};
  };

  /** The release channel a space installs the harness from: latest only where it is chosen and offered. */
  const channelOf = (spaceId: string, entry: HarnessCatalogueEntry): HarnessChannel =>
    offersLatest(entry) && channels(deps.db(spaceId))[entry.id] === "latest" ? "latest" : "pinned";

  /** The pinned versions: the harness's and its ACP package's, where it has one. */
  const pinTarget = (entry: HarnessCatalogueEntry): Target => ({
    channel: "pinned",
    version: pinnedVersion(entry) ?? "",
    acpVersion: entry.acp?.wrapper?.version,
  });

  /**
   * The newest releases of the harness and its ACP package, from what was last looked up (`peek`) or by asking now.
   * Undefined when either isn't known: a harness on the latest channel is never paired with an ACP package that
   * wasn't looked up with it.
   */
  const latestTarget = (
    entry: HarnessCatalogueEntry,
    look: (pkg: string) => string | undefined,
  ): Target | undefined => {
    if (entry.install.kind !== "npm") return undefined;
    const version = look(entry.install.package);
    const wrapper = entry.acp?.wrapper;
    const acpVersion = wrapper ? look(wrapper.package) : undefined;
    if (!version || (wrapper && !acpVersion)) return undefined;
    return { channel: "latest", version, acpVersion };
  };
  const lookLatest = async (entry: HarnessCatalogueEntry): Promise<Target | undefined> => {
    const releases = deps.latestReleases;
    if (!releases || entry.install.kind !== "npm") return undefined;
    const wrapper = entry.acp?.wrapper;
    await Promise.all([
      releases.get(entry.install.package),
      ...(wrapper ? [releases.get(wrapper.package)] : []),
    ]);
    return latestTarget(entry, (pkg) => releases.peek(pkg));
  };
  const peekLatest = (entry: HarnessCatalogueEntry): Target | undefined =>
    deps.latestReleases ? latestTarget(entry, (pkg) => deps.latestReleases?.peek(pkg)) : undefined;

  /**
   * What the space's channel names now: the pins, or on the latest channel the newest releases. Undefined on the
   * latest channel when they can't be looked up, so nothing is installed over what the space has.
   */
  const targetOf = async (spaceId: string, entry: HarnessCatalogueEntry): Promise<Target | undefined> =>
    channelOf(spaceId, entry) === "latest" ? lookLatest(entry) : pinTarget(entry);

  /**
   * An install whose version, or its ACP package's, isn't what its channel names. On the pinned channel a vendor's
   * script that installs its latest is behind only when it is older than the pin (`behindPin`). On the latest channel
   * an install is behind only when the newest releases are known.
   */
  const outdated = (
    entry: HarnessCatalogueEntry,
    row: InstallRow | undefined,
    target: Target | undefined,
  ): boolean => {
    if (entry.install.kind === "builtin" || row === undefined || target === undefined) return false;
    const acpBehind = entry.acp?.wrapper !== undefined && row.acp_version !== target.acpVersion;
    if (target.channel === "pinned") return behindPin(entry, row.version) || acpBehind;
    return row.version !== target.version || acpBehind;
  };

  const info = (spaceId: string, entry: HarnessCatalogueEntry, viewer: string | undefined): HarnessInfo => {
    const db = deps.db(spaceId);
    const row = installRow(db, entry.id);
    const builtIn = entry.install.kind === "builtin";
    const pinned = pinnedVersion(entry) ?? null;
    const channel = channelOf(spaceId, entry);
    const latest = channel === "latest" ? peekLatest(entry) : undefined;
    const admin = viewer ? deps.isSpaceAdmin(viewer, spaceId) : false;
    // The viewer always sees their own: a workspace admin reaches a space without being one of its members
    // (Computer has none), and their sign-in must still show.
    const people = [...new Set([...(viewer ? [viewer] : []), ...(admin ? deps.members(spaceId) : [])])];
    const allowed = deps.alwaysAllowed?.(spaceId) !== false;
    const chosen = settings(db)[entry.id];
    return {
      id: entry.id,
      label: entry.label,
      adapter: entry.adapter,
      builtIn,
      installed: builtIn || Boolean(row),
      version: builtIn ? (deps.builtinVersion?.(entry.id) ?? null) : (row?.version ?? null),
      pinnedVersion: pinned,
      channel,
      offersLatest: offersLatest(entry),
      latestVersion: latest?.version ?? null,
      latestAcpVersion: latest?.acpVersion ?? null,
      updateAvailable: outdated(entry, row, channel === "latest" ? latest : pinTarget(entry)),
      health:
        builtIn || row
          ? health.get(spaceId, entry.id)
          : { state: "unchecked", problem: null, checkedAt: null },
      installedAt: row?.installed_at ?? null,
      installedBy: row?.installed_by ?? null,
      loginFlow: entry.login.flow,
      accountScope: accountScopeOf(entry),
      permissionModes: allowed
        ? entry.permissionModes
        : entry.permissionModes.filter((m) => !isAlwaysAllow(entry.id, m.id)),
      permissionMode:
        chosen && (allowed || !isAlwaysAllow(entry.id, chosen)) ? chosen : entry.defaultPermissionMode,
      capabilities: entry.capabilities,
      logins: people.map((personId) => {
        const known = stateOf(spaceId, entry, personId);
        return {
          personId,
          state: known.state,
          // An account label is the person's own business: an admin sees that someone is signed in, not as whom.
          accountLabel: personId === viewer ? known.accountLabel : null,
          checkedAt: known.checkedAt,
        };
      }),
    };
  };

  registry.implement(harnessTools.harnessesList, async (_input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    // The newest releases of harnesses on the latest channel, at most one lookup per package per ten minutes.
    await Promise.all(catalogue.filter((e) => channelOf(spaceId, e) === "latest").map((e) => lookLatest(e)));
    return { items: catalogue.map((entry) => info(spaceId, entry, ctx.principal.personId)) };
  });

  // Installing and updating

  const busy = new Set<string>();

  // One update at a time per space and harness: a job start waits on the one a space start began.
  const updating = new Map<string, Promise<void>>();
  const bringOneCurrent = (spaceId: string, entry: HarnessCatalogueEntry): Promise<void> => {
    const key = `${spaceId}/${entry.id}`;
    const running = updating.get(key);
    if (running) return running;
    // An install or removal someone started is left to finish; the next start checks again.
    if (busy.has(key) || !installRow(deps.db(spaceId), entry.id)) return Promise.resolve();
    const done = (async () => {
      const target = await targetOf(spaceId, entry);
      const row = installRow(deps.db(spaceId), entry.id);
      if (!target || !outdated(entry, row, target) || busy.has(key)) return;
      // Jobs still running the installed version keep it; the next start with none of them running updates.
      const runningJobs = deps.runningProcesses?.(spaceId, entry.id) ?? 0;
      if (runningJobs > 0) {
        deps.log?.(
          `Postponed updating ${entry.label} in space ${spaceId} to ${target.version}: ${runningJobs} ${runningJobs === 1 ? "job is" : "jobs are"} running it.`,
        );
        return;
      }
      try {
        await install(spaceId, entry, row?.installed_by ?? undefined, target);
        deps.log?.(`Updated ${entry.label} in space ${spaceId} to ${target.version}.`);
      } catch (err) {
        deps.log?.(`Couldn't update ${entry.label} in space ${spaceId}: ${(err as Error).message}`);
      }
    })().finally(() => updating.delete(key));
    updating.set(key, done);
    return done;
  };

  /**
   * Installs the harness and its ACP package at `target`: by default what the space's channel names, or the pins
   * when the newest releases can't be looked up (a new install or a reinstall has nothing to keep).
   */
  async function install(
    spaceId: string,
    entry: HarnessCatalogueEntry,
    by: string | undefined,
    chosen?: Target,
  ): Promise<void> {
    const spec = entry.install;
    if (spec.kind === "builtin") {
      throw new ApiError(
        "conflict",
        `${entry.label} is part of the base image. It is updated with the image, not here.`,
      );
    }
    const key = `${spaceId}/${entry.id}`;
    if (busy.has(key)) {
      throw new ApiError(
        "conflict",
        `${entry.label} is already being installed or removed in this space. Wait for it to finish.`,
      );
    }
    busy.add(key);
    try {
      const target = chosen ?? (await targetOf(spaceId, entry)) ?? pinTarget(entry);
      const before = installRow(deps.db(spaceId), entry.id)?.version;
      const dir = dirOf(spaceId, entry.id);
      const user = deps.installUser ?? "root";
      const env = installEnv(spaceId, entry);
      const argv =
        spec.kind === "npm"
          ? [
              "npm",
              "install",
              "--prefix",
              dir,
              "--no-save",
              "--package-lock=false",
              "--include=optional",
              `${spec.package}@${target.version}`,
            ]
          : [
              "bash",
              "-c",
              VENDOR_INSTALL_SCRIPT,
              "bash",
              dir,
              spec.url,
              ...(spec.versionArg ? [spec.version] : []),
            ];
      const launcher = deps.launcher(spaceId);
      if (
        !launcher.installHarness &&
        spec.kind === "vendor_script" &&
        (deps.platform ?? process.platform) === "win32"
      ) {
        throw new ApiError(
          "unavailable",
          `${entry.label} installs with a shell script, which a Windows computer can't run. Computer on Windows runs the agents that install with npm (Claude Code, Codex and OpenCode); use a space with a VM for ${entry.label}.`,
        );
      }
      // In a VM the guest agent runs its own install recipe as root; nothing here can name a command for it.
      let result = launcher.installHarness
        ? await runRecipe(
            launcher.installHarness.bind(launcher),
            spec.kind === "npm"
              ? { id: entry.id, kind: "npm", package: spec.package, version: target.version }
              : {
                  id: entry.id,
                  kind: "vendor_script",
                  url: spec.url,
                  ...(spec.versionArg ? { version: spec.version } : {}),
                },
            deps.installTimeoutMs ?? 10 * 60_000,
          )
        : await run(
            launcher,
            { user, argv, cwd: "/", env, label: `install ${entry.id}` },
            deps.installTimeoutMs ?? 10 * 60_000,
            true,
          );
      // The harness's ACP package, in a folder of its own: an npm install into the harness's folder would remove the
      // harness, which no package.json there names.
      const wrapper = entry.acp?.wrapper;
      const acpVersion = target.acpVersion ?? wrapper?.version;
      if (wrapper && acpVersion && result.code === 0 && !result.timedOut) {
        const id = acpWrapperId(entry.id);
        result = launcher.installHarness
          ? await runRecipe(
              launcher.installHarness.bind(launcher),
              { id, kind: "npm", package: wrapper.package, version: acpVersion },
              deps.installTimeoutMs ?? 10 * 60_000,
            )
          : await run(
              launcher,
              {
                user,
                argv: [
                  "npm",
                  "install",
                  "--prefix",
                  dirOf(spaceId, id),
                  "--no-save",
                  "--package-lock=false",
                  "--include=optional",
                  `${wrapper.package}@${acpVersion}`,
                ],
                cwd: "/",
                env,
                label: `install ${id}`,
              },
              deps.installTimeoutMs ?? 10 * 60_000,
              true,
            );
      }
      if (result.timedOut) {
        throw installFailure(entry.label, result);
      }
      // 127: npm itself wasn't found (the host launcher's failed spawn, or the VM shell's "not found"), which no
      // network check fixes.
      if (result.code === 127 && spec.kind === "npm") {
        throw installDiagnostic(
          launcher.installHarness
            ? `Installing ${entry.label} needs npm, and this space's base image doesn't have it. Update the base image in Settings › Updates, restart the space, then try again.`
            : `Installing ${entry.label} needs npm, and TurnPanel couldn't find it on this computer. Update TurnPanel to the latest version, which brings its own, or install Node.js from nodejs.org, then try again.`,
          result.output,
        );
      }
      if (result.code !== 0) {
        throw installFailure(entry.label, result);
      }
      const version = await installedVersion(spaceId, entry, deps.versionUser ?? user, env);
      // An installer that exits 0 without installing (Antigravity's, when its program is already there) must not
      // read as an update: the version would stay behind and "Installed just now" would say otherwise.
      if (
        before !== undefined &&
        version === before &&
        behindPin(entry, version) &&
        target.channel === "pinned"
      ) {
        throw installDiagnostic(
          `${entry.label}'s installer finished but left version ${version} in place, older than ${pinnedVersion(entry)}. Reinstall replaces it with the latest.`,
          result.output,
        );
      }
      if (target.channel === "latest" && version !== target.version) {
        throw installDiagnostic(
          `${entry.label}'s installer finished but ${entry.label} reports version ${version}, not the newest release, ${target.version}. Try updating again, or switch it back to the tested version.`,
          result.output,
        );
      }
      health.ok(spaceId, entry.id);
      const db = deps.db(spaceId);
      db.run(
        "insert or replace into harness_installs (harness, version, installed_at, installed_by, acp_version) values (?, ?, ?, ?, ?)",
        [entry.id, version, now(), by ?? null, wrapper ? (acpVersion ?? null) : null],
      );
      // The environment file is how the install survives image updates and rebuilds (base-image.md §4).
      const path = deps.envFilePath(spaceId);
      writeEnvText(path, withHarnessPin(readEnvText(path), entry.id, version));
      deps.envChanged?.(spaceId);
      forgetModels(spaceId, entry.id);
      deps.installedChanged?.(spaceId, entry.id);
    } finally {
      busy.delete(key);
    }
  }

  /** What an install and its version check run with. */
  function installEnv(spaceId: string, entry: HarnessCatalogueEntry): Record<string, string> {
    const env: Record<string, string> = {
      // Nothing here should look for updates or ask questions.
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
      CI: "1",
    };
    if (entry.install.kind === "vendor_script") {
      env.HOME = dirOf(spaceId, entry.id);
      // An installer links itself into a folder already on PATH (Grok's into /usr/local/bin); with only the
      // system folders on PATH there is none it may write, so everything stays in the install folder.
      env.PATH = "/usr/bin:/bin";
    }
    return env;
  }

  /** Deletes a harness's install folder (the VM's own recipe, or `rm -rf` on the host). */
  async function wipe(spaceId: string, entry: HarnessCatalogueEntry): Promise<void> {
    const key = `${spaceId}/${entry.id}`;
    if (busy.has(key))
      throw new ApiError("conflict", `${entry.label} is being installed or removed. Wait for it to finish.`);
    busy.add(key);
    try {
      const launcher = deps.launcher(spaceId);
      const ids = [...(entry.acp?.wrapper ? [acpWrapperId(entry.id)] : []), entry.id];
      if (!launcher.installHarness) {
        // On the host the install folder is the server's own to delete, on any platform (Windows has no rm).
        for (const id of ids) await rm(dirOf(spaceId, id), { recursive: true, force: true });
        return;
      }
      let result = { code: 0 as number | null, output: "", timedOut: false };
      for (const id of ids) {
        result = await runRecipe(launcher.installHarness.bind(launcher), { id, kind: "remove" }, 60_000);
        if (result.code !== 0) break;
      }
      if (result.code !== 0) {
        throw new ApiError(
          "unavailable",
          `Removing ${entry.label} failed (exit code ${result.code}): ${tail(result.output) || "no output"}.`,
        );
      }
    } finally {
      busy.delete(key);
    }
  }

  /** The version the installed harness says it is, falling back to the pin when it can't say. */
  async function installedVersion(
    spaceId: string,
    entry: HarnessCatalogueEntry,
    user: string,
    env: Record<string, string>,
  ): Promise<string> {
    const pin = pinnedVersion(entry) ?? "unknown";
    const result = await run(
      deps.launcher(spaceId),
      {
        user,
        argv: [binPath(spaceId, entry), ...entry.versionCheck.argv],
        cwd: "/",
        // A user that can't write to the install gets a throwaway home, so a version check can't fail on a config file.
        env: { ...env, HOME: deps.versionUser ? "/tmp" : dirOf(spaceId, entry.id) },
        label: `${entry.id} version`,
      },
      30_000,
      true,
    ).catch(() => undefined);
    if (result?.code !== 0) {
      throw installDiagnostic(
        `${entry.label} was installed but doesn't run. Try installing again.`,
        result?.output ?? "",
      );
    }
    return new RegExp(entry.versionCheck.pattern).exec(result.output)?.[1] ?? pin;
  }

  type Result = harnessTools.PreparedHarness;
  function preparationError(space: string, error: unknown): Result {
    const code = error instanceof ApiError ? error.code : undefined;
    const denied = code === "forbidden" || code === "not_found" || code === "unauthenticated";
    const offline = code === "unavailable_in_air_gap";
    return {
      space,
      installed: null,
      changed: false,
      model: null,
      status: denied ? "denied" : offline ? "offline" : "failed",
      next: denied
        ? "Check the space ID and ask its admin for access."
        : offline
          ? "Outside downloads are disabled."
          : "Check space availability and the Tools page before retrying.",
    };
  }

  registry.implement(harnessTools.harnessesEnsure, async ({ spaces, ...input }, ctx) => {
    const ids = [...new Set(spaces)];
    const items: Result[] = [];
    let cursor = 0;
    async function worker() {
      while (cursor < ids.length) {
        const index = cursor++;
        const space = ids[index] as string;
        try {
          items[index] = (await (deps.route
            ? deps.route({
                principal: ctx.principal,
                requestId: ctx.requestId,
                tool: "harnesses.prepare",
                space,
                input,
              })
            : ctx.call("harnesses.prepare", input, space))) as Result;
        } catch (error) {
          items[index] = preparationError(space, error);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, ids.length) }, worker));
    return { items };
  });

  registry.implement(harnessTools.harnessesPrepare, async (input, ctx): Promise<Result> => {
    const space = spaceOf(ctx.spaceId);
    const person = personOf(ctx.principal.personId);
    const entry = catalogue.find((h) => h.id === input.harness);
    let installed: boolean | null = null;
    let changed = false;
    let model = input.model ?? null;
    const result = (status: Result["status"], next: string): Result => ({
      space,
      status,
      installed,
      changed,
      model,
      next,
    });
    if (!entry) return result("unsupported", "Choose a supported agent from harnesses.list.");
    try {
      const db = deps.db(space);
      const pick = input.forWorker
        ? resolveSubAgent(
            {
              allow: readSubAgentHarnesses(db),
              installed: [entry.id],
              fallback: readDefaultHarnessModel(db) ?? { harness: "pi", model: null },
            },
            input,
          )
        : input;
      model = pick.model ?? null;
      const key = `${space}/${entry.id}`;
      installed = entry.install.kind === "builtin" || !!installRow(db, entry.id);
      if (busy.has(key)) return result("failed", "Wait for the current installation to finish and retry.");
      const runtime = deps.installPolicy?.(space);
      if (runtime === "unsupported") return result("unsupported", "Choose a space with a supported runtime.");
      if (!installed) {
        if (runtime === "host")
          return result(
            "host_install_required",
            "Ask the person to install the agent on the host from Tools.",
          );
        if (runtime === "offline") return result("offline", "This space cannot download the agent.");
        await ctx.call("harnesses.install", { harness: entry.id });
        changed = true;
        installed = true;
      } else if (entry.install.kind !== "builtin") {
        await ctx.call("harnesses.check", { harness: entry.id });
      }
      if (health.get(space, entry.id).state === "broken")
        return result("repair_required", "Review the failed check in Tools before repairing the agent.");
      const row = installRow(db, entry.id);
      if (entry.install.kind !== "builtin" && !row)
        return result("failed", "The installation changed. Retry preparation.");
      if (
        outdated(entry, row, channelOf(space, entry) === "latest" ? peekLatest(entry) : pinTarget(entry)) ||
        (entry.acp?.wrapper && !row?.acp_version)
      )
        return result("update_required", "Review the agent update in Tools before starting a job.");
      if (stateOf(space, entry, person).state !== "signed_in")
        return result(
          "sign_in_required",
          accountScopeOf(entry) === "space"
            ? "Sign in from Tools in this space."
            : "Sign in from Settings under Profile.",
        );
      if (model && model !== HARNESS_DEFAULT_MODEL) {
        const list = entry.capabilities.anyModel
          ? ((await ctx.call("models.list", { spaceId: space })) as {
              items: { id: string; name: string }[];
              source?: never;
            })
          : ((await ctx.call("harnesses.models", { harness: entry.id })) as ModelsOutput);
        if (!list.items.length || list.source === "catalogue")
          return result("model_unverified", "Verify the requested model in the model picker.");
        model =
          modelIdFor(
            model,
            list.items.map((m) => ({ id: m.id, name: "label" in m ? m.label : m.name })),
          ) ?? model;
        if (!list.items.some((m) => m.id === model))
          return result("model_unavailable", "Choose an available model from jobs.subAgentOptions.");
      }
      // Policies can change during a download or a model probe.
      const final = input.forWorker
        ? resolveSubAgent(
            {
              allow: readSubAgentHarnesses(db),
              installed: [entry.id],
              fallback: { harness: entry.id, model: null },
            },
            { harness: entry.id, model: model ?? undefined },
          )
        : { model };
      if ((final.model ?? null) !== model)
        return result("denied", "Agent policy changed. Retry preparation.");
      return result("ready", "Start the job with this agent.");
    } catch (error) {
      const failure = preparationError(space, error);
      return result(
        failure.status,
        failure.status === "denied"
          ? "Ask the space admin to check agent policy and install rights."
          : failure.next,
      );
    }
  });

  registry.implement(harnessTools.harnessesInstall, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    await install(spaceId, entry, ctx.principal.personId);
    return info(spaceId, entry, ctx.principal.personId);
  });

  registry.implement(harnessTools.harnessesUpdate, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    if (!installRow(deps.db(spaceId), entry.id)) {
      throw new ApiError("conflict", `${entry.label} isn't installed in this space. Install it first.`);
    }
    const target = await targetOf(spaceId, entry);
    // On the latest channel an update that can't learn the newest release keeps what the space has.
    if (!target) {
      throw new ApiError(
        "unavailable",
        `TurnPanel couldn't look up ${entry.label}'s newest release, so it was left as it is. Outside calls may be off, or the npm registry didn't answer. Try again later, or switch ${entry.label} to the tested version.`,
      );
    }
    await install(spaceId, entry, ctx.principal.personId, target);
    return info(spaceId, entry, ctx.principal.personId);
  });

  registry.implement(harnessTools.harnessesSetChannel, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    if (input.channel === "latest" && !offersLatest(entry)) {
      throw new ApiError(
        "invalid_input",
        entry.install.kind === "builtin"
          ? `${entry.label} comes with TurnPanel, so it is always the version TurnPanel ships.`
          : `${entry.label} installs with its vendor's script, which TurnPanel can't ask for its newest version, so it only offers the version TurnPanel tested with.`,
      );
    }
    const db = deps.db(spaceId);
    const chosen = channels(db);
    if (input.channel === "latest") chosen[entry.id] = "latest";
    else delete chosen[entry.id];
    db.run(
      "insert into space_settings (key, value) values ('harness_channels', ?) on conflict (key) do update set value = excluded.value",
      [JSON.stringify(chosen)],
    );
    if (input.channel === "latest") await lookLatest(entry);
    return info(spaceId, entry, ctx.principal.personId);
  });

  registry.implement(harnessTools.harnessesRemove, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    if (entry.install.kind === "builtin") {
      throw new ApiError("conflict", `${entry.label} is part of the base image and can't be removed.`);
    }
    const db = deps.db(spaceId);
    if (!installRow(db, entry.id))
      throw new ApiError("not_found", `${entry.label} isn't installed in this space.`);
    await wipe(spaceId, entry);
    db.run("delete from harness_installs where harness = ?", [entry.id]);
    health.forget(spaceId, entry.id);
    forgetModels(spaceId, entry.id);
    const path = deps.envFilePath(spaceId);
    writeEnvText(path, withoutHarnessPin(readEnvText(path), entry.id));
    deps.envChanged?.(spaceId);
    deps.installedChanged?.(spaceId, entry.id);
    return { removed: true as const };
  });

  // Repair (harnesses.md §6): find out whether an install still runs, and put it back from scratch when it doesn't.

  registry.implement(harnessTools.harnessesCheck, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    // A built-in harness has no install of its own to run here; its health comes from the jobs it starts.
    if (entry.install.kind === "builtin") return info(spaceId, entry, ctx.principal.personId);
    const db = deps.db(spaceId);
    const row = installRow(db, entry.id);
    if (!row)
      throw new ApiError("conflict", `${entry.label} isn't installed in this space. Install it first.`);
    try {
      const version = await installedVersion(
        spaceId,
        entry,
        deps.versionUser ?? deps.installUser ?? "root",
        installEnv(spaceId, entry),
      );
      health.ok(spaceId, entry.id);
      // A vendor's script may have moved it on; the Tools page shows what really runs.
      if (version !== row.version)
        db.run("update harness_installs set version = ? where harness = ?", [version, entry.id]);
    } catch (err) {
      health.broken(spaceId, entry.id, err instanceof Error ? err.message : String(err));
    }
    return info(spaceId, entry, ctx.principal.personId);
  });

  registry.implement(harnessTools.harnessesReinstall, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    if (entry.install.kind === "builtin") {
      throw new ApiError(
        "conflict",
        `${entry.label} comes with TurnPanel, so it can't be reinstalled here. Update TurnPanel (or, in a space with a VM, its base image) to repair it.`,
      );
    }
    if (!installRow(deps.db(spaceId), entry.id)) {
      throw new ApiError("conflict", `${entry.label} isn't installed in this space. Install it instead.`);
    }
    // From scratch: an install over a damaged folder can keep what is damaged (npm sees the package and skips it).
    await wipe(spaceId, entry);
    forgetModels(spaceId, entry.id);
    deps.installedChanged?.(spaceId, entry.id);
    try {
      await install(spaceId, entry, ctx.principal.personId);
    } catch (err) {
      // The old install is gone; it stays listed, broken, so Reinstall (or Remove) is offered again.
      health.broken(
        spaceId,
        entry.id,
        `Reinstalling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
    return info(spaceId, entry, ctx.principal.personId);
  });

  // Signing in: run as the person's own user in this space, kept for the person (harnesses.md §6)

  const logins = new Map<string, ActiveLogin>();
  const loginEnv = (entry: HarnessCatalogueEntry, home: string): Record<string, string> => ({
    HOME: home,
    // Nothing in a VM can open a browser; the link is for the person to open.
    BROWSER: "true",
    NO_COLOR: "1",
    ...Object.fromEntries(
      Object.entries(entry.login.env ?? {}).map(([k, v]) => [k, v.replaceAll("{home}", home)]),
    ),
    // The login writes the sign-in where the harness's jobs will read it (Cursor's file store).
    ...(entry.login.credential?.kind === "file" ? entry.login.credential.env : {}),
  });

  /** Where a sign-in's state is kept: for the person in every space, or (Cursor) in this space only. */
  const spaceKeyOf = (entry: HarnessCatalogueEntry, spaceId: string) =>
    accountScopeOf(entry) === "person" ? EVERY_SPACE : spaceId;

  /** The person's user and home in the space, and a launcher that hands their processes their account. */
  const asPerson = (spaceId: string, entry: HarnessCatalogueEntry, personId: string) => {
    const user = deps.linuxUser(personId);
    const home = deps.home(spaceId, user);
    const raw = deps.launcher(spaceId);
    const target = { personId, spaceId, entry, user, home };
    return { user, home, raw, target, launcher: deps.broker.wrap(raw, target) };
  };

  /** The person's kept Claude Code sign-in, read afresh. */
  const keptClaudeToken = (personId: string, harness: string): string | undefined => {
    const kept = deps.accounts.credential(personId, harness);
    return kept ? Buffer.from(kept.bytes).toString("utf8").trim() || undefined : undefined;
  };

  /** Claude Code's models from Anthropic's Models API (harnesses.md section 3). Undefined when it can't answer. */
  const claudeLiveModels = async (
    entry: HarnessCatalogueEntry,
    personId: string | undefined,
  ): Promise<ClaudeApiModel[] | undefined> => {
    if (!personId || !deps.claudeUsage || entry.login.credential?.kind !== "env") return undefined;
    return deps.claudeUsage.models(personId, () => keptClaudeToken(personId, entry.id));
  };

  /**
   * Claude Code's limits from Claude's usage endpoint, with the person's kept token (harnesses.md §9). Undefined when
   * that can't answer (no kept token, air-gapped, an unknown answer), so the CLI is asked instead.
   */
  const claudeUsageRow = async (
    entry: HarnessCatalogueEntry,
    personId: string,
    base: harnessTools.HarnessUsage,
    cached: harnessTools.HarnessUsage | undefined,
  ): Promise<harnessTools.HarnessUsage | undefined> => {
    if (entry.id !== "claude-code" || !deps.claudeUsage || entry.login.credential?.kind !== "env")
      return undefined;
    const reading = await deps.claudeUsage.read(personId, () => keptClaudeToken(personId, entry.id));
    const checkedAt = (deps.clock?.() ?? new Date()).toISOString();
    switch (reading.kind) {
      case "windows":
        return { ...base, status: "reported", windows: reading.windows, checkedAt };
      case "expired":
        return {
          ...base,
          status: "expired",
          checkedAt,
          note: `Your ${entry.label} sign-in has expired. Sign in again to see its limits.`,
        };
      case "rate_limited": {
        const retryAt = reading.retryAt.toISOString();
        const note = `${entry.label} asked to be checked less often, so its limits are paused for now.`;
        return cached?.windows.length
          ? { ...cached, stale: true, retryAt, note }
          : { ...base, status: "rate_limited", retryAt, note };
      }
      default:
        return undefined;
    }
  };

  /**
   * Antigravity's limits from Google's quota service, with the person's kept sign-in (harnesses.md §9). agy renews
   * that sign-in while it runs, so one that has run out keeps the last limits, marked stale, until the next job.
   */
  const antigravityUsageRow = async (
    entry: HarnessCatalogueEntry,
    personId: string,
    base: harnessTools.HarnessUsage,
    cached: harnessTools.HarnessUsage | undefined,
  ): Promise<harnessTools.HarnessUsage | undefined> => {
    if (entry.id !== "antigravity" || !deps.antigravityUsage) return undefined;
    const kept = deps.accounts.credential(personId, entry.id);
    const reading = await deps.antigravityUsage(kept ? Buffer.from(kept.bytes).toString("utf8") : undefined);
    const checkedAt = (deps.clock?.() ?? new Date()).toISOString();
    if (reading.kind === "windows")
      return { ...base, status: "reported", windows: reading.windows, checkedAt };
    if (reading.kind === "unavailable") throw new Error(reading.reason);
    const note = `${entry.label} renews its sign-in while a job runs. Its limits update during your next ${entry.label} job.`;
    return cached?.windows.length
      ? { ...cached, stale: true, note, untilNextJob: true }
      : { ...base, status: "unavailable", checkedAt, note, untilNextJob: true };
  };

  // Cached by person and account: two viewers never share account allowances or credentials.
  const usageCache = new Map<string, { at: number; row: harnessTools.HarnessUsage }>();
  const usagePending = new Map<string, Promise<harnessTools.HarnessUsage>>();
  const usageBurn = deps.usageBurn ?? new UsageBurn();
  const snapshots = deps.usageSnapshots;
  /** Whether what a reading says changed from the one before, so open widgets are only told about news. */
  const differs = (a: harnessTools.HarnessUsage | undefined, b: harnessTools.HarnessUsage) =>
    !a ||
    JSON.stringify([a.status, a.windows, a.checkedAt, a.stale, a.note, a.retryAt, a.untilNextJob]) !==
      JSON.stringify([b.status, b.windows, b.checkedAt, b.stale, b.note, b.retryAt, b.untilNextJob]);
  /** The person's accounts with the harness, where TurnPanel keeps several; undefined where it doesn't. */
  const savedListOf = (
    entry: HarnessCatalogueEntry,
    personId: string,
  ): accountsTools.SavedAccount[] | undefined => {
    if (!deps.savedAccounts || accountScopeOf(entry) !== "person" || entry.login.flow === "none")
      return undefined;
    try {
      return deps.savedAccounts.list(personId, entry.id).items;
    } catch {
      // A harness whose sign-in TurnPanel doesn't keep has one account at most.
      return undefined;
    }
  };
  /** Where the account in use keeps its snapshot: by its saved account, so a switch back finds it again. */
  const snapshotKeyOf = (
    entry: HarnessCatalogueEntry,
    personId: string,
    spaceId: string,
    signedInAt: string | null | undefined,
    list: accountsTools.SavedAccount[] | undefined,
  ): SnapshotKey => {
    const active = list?.find((a) => a.active);
    return {
      personId,
      harness: entry.id,
      scope: accountScopeOf(entry) === "person" ? "" : spaceId,
      account: active?.id ?? `signin:${signedInAt ?? "unknown"}`,
    };
  };
  /** A window whose reset has passed is back to nothing used; its next reset is unknown until it is read again. */
  const resetPassed = (windows: harnessTools.HarnessUsageWindow[], now: number) =>
    windows.map((w) =>
      w.resetsAt && Date.parse(w.resetsAt) <= now ? { ...w, usedPercent: 0, resetsAt: null } : w,
    );

  type AccountReading = Pick<
    harnessTools.HarnessAccountUsage,
    "status" | "windows" | "checkedAt" | "stale" | "note" | "retryAt"
  >;
  // The accounts not in use: what TurnPanel last read of each, by person and account.
  const otherUsage = new Map<string, { at: number; row: AccountReading }>();
  const otherPending = new Map<string, Promise<AccountReading>>();
  /**
   * An account not in use (harnesses.md §9, "Every account"). Claude Code's is read from Claude's usage endpoint
   * with that account's own kept token, at the same pace as the one in use; another harness's can only be read by
   * starting its CLI as that account, so its last snapshot from while it was in use is shown with its age.
   */
  const otherAccountUsage = async (
    entry: HarnessCatalogueEntry,
    personId: string,
    account: accountsTools.SavedAccount,
    input: { refresh?: boolean | undefined; stale?: boolean | undefined },
  ): Promise<harnessTools.HarnessAccountUsage> => {
    const who = {
      id: account.id,
      name: account.name,
      account: account.accountLabel,
      active: false,
      limitedUntil: account.limitedUntil,
      ...(account.billsExtra ? { billsExtra: true } : {}),
    };
    const now = (deps.clock?.() ?? new Date()).getTime();
    const key: SnapshotKey = { personId, harness: entry.id, scope: "", account: account.id };
    const kept = snapshots?.get(key);
    const keptWindows = kept ? resetPassed(kept.windows, now) : [];
    const savedAccounts = deps.savedAccounts;
    const claude = deps.claudeUsage;
    const readable =
      entry.id === "claude-code" && entry.login.credential?.kind === "env" && claude && savedAccounts;
    if (!readable) {
      return kept
        ? {
            ...who,
            status: "reported",
            windows: keptWindows,
            checkedAt: kept.checkedAt,
            stale: false,
            note: "As of when this account was last in use.",
          }
        : {
            ...who,
            status: "unavailable",
            windows: [],
            checkedAt: null,
            stale: false,
            note: "Its usage shows here once it has been in use.",
          };
    }
    const token = () => {
      const bytes = savedAccounts.keptCredential(personId, entry.id, account.id);
      return bytes ? Buffer.from(bytes).toString("utf8").trim() || undefined : undefined;
    };
    if (!token())
      return {
        ...who,
        status: "signed_out",
        windows: keptWindows,
        checkedAt: kept?.checkedAt ?? null,
        stale: Boolean(kept),
        note: "No sign-in is kept for this account. Sign in again to use it.",
      };
    const memoryKey = `${personId}/${entry.id}/${account.id}`;
    const cached = otherUsage.get(memoryKey);
    const last: AccountReading | undefined =
      cached?.row ??
      (kept
        ? { status: "reported", windows: keptWindows, checkedAt: kept.checkedAt, stale: false, note: null }
        : undefined);
    const lastAt = cached?.at ?? (kept?.checkedAt ? Date.parse(kept.checkedAt) : 0);
    if (last && now - lastAt < (input.refresh ? 60_000 : USAGE_FRESH_MS)) return { ...who, ...last };
    let pending = otherPending.get(memoryKey);
    if (!pending) {
      pending = (async (): Promise<AccountReading> => {
        let row: AccountReading;
        const failed = (note: string): AccountReading =>
          last?.windows.length
            ? { ...last, stale: true, note }
            : { status: "unavailable", windows: [], checkedAt: null, stale: false, note };
        try {
          const reading = await claude.read(`${personId}/${account.id}`, token);
          const checkedAt = (deps.clock?.() ?? new Date()).toISOString();
          if (reading.kind === "windows")
            row = { status: "reported", windows: reading.windows, checkedAt, stale: false, note: null };
          else if (reading.kind === "expired")
            row = {
              status: "expired",
              windows: last?.windows ?? [],
              checkedAt: last?.checkedAt ?? null,
              stale: Boolean(last?.windows.length),
              note: "This account's sign-in has expired. Sign in again to see its limits.",
            };
          else if (reading.kind === "rate_limited") {
            const note = `${entry.label} asked to be checked less often, so this account's limits are paused for now.`;
            row = last?.windows.length
              ? { ...last, stale: true, note, retryAt: reading.retryAt.toISOString() }
              : { ...failed(note), status: "rate_limited", retryAt: reading.retryAt.toISOString() };
          } else row = failed("Couldn't read this account's limits.");
        } catch (err) {
          deps.log?.(
            `${entry.id} usage read of another account failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
          );
          row = failed("Couldn't read this account's limits.");
        } finally {
          otherPending.delete(memoryKey);
        }
        otherUsage.set(memoryKey, { at: now, row });
        if (row.status === "reported" && !row.stale)
          snapshots?.put(key, {
            harness: entry.id,
            label: entry.label,
            status: "reported",
            windows: row.windows,
            checkedAt: row.checkedAt,
            stale: false,
            note: null,
          });
        if (JSON.stringify(row) !== JSON.stringify(last)) deps.usageFetched?.(personId, entry.id);
        return row;
      })();
      otherPending.set(memoryKey, pending);
    }
    if (input.stale && last) return { ...who, ...last };
    return { ...who, ...(await pending) };
  };

  /** The account in use, as the every-account view lists it: the reading above, by its saved account's name. */
  const activeAccountUsage = (
    account: accountsTools.SavedAccount,
    row: harnessTools.HarnessUsage,
  ): harnessTools.HarnessAccountUsage => ({
    id: account.id,
    name: account.name,
    account: row.account ?? account.accountLabel,
    active: true,
    status:
      row.status === "reported" || row.status === "expired" || row.status === "rate_limited"
        ? row.status
        : row.status === "signed_out"
          ? "signed_out"
          : "unavailable",
    windows: row.windows,
    checkedAt: row.checkedAt,
    stale: row.stale,
    note: row.note,
    retryAt: row.retryAt ?? null,
    limitedUntil: account.limitedUntil,
    ...(account.billsExtra ? { billsExtra: true } : {}),
  });

  registry.implement(harnessTools.harnessesUsage, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const personId = personOf(ctx.principal.personId);
    const usageOf = async (
      entry: HarnessCatalogueEntry,
      list: accountsTools.SavedAccount[] | undefined,
    ): Promise<harnessTools.HarnessUsage> => {
      const base: harnessTools.HarnessUsage = {
        harness: entry.id,
        label: entry.label,
        status: "unsupported",
        windows: [],
        checkedAt: null,
        stale: false,
        note: null,
      };
      const known = info(spaceId, entry, personId);
      if (!known.installed) return { ...base, status: "not_installed", note: "Not installed in this space." };
      if (
        !["claude-code", "codex", "grok"].includes(entry.id) &&
        !(entry.id === "antigravity" && deps.antigravityUsage)
      )
        return {
          ...base,
          note:
            entry.id === "pi"
              ? "Limits belong to the selected model provider, not pi."
              : entry.id === "cursor"
                ? "No structured allowance query. Check /usage in Cursor's terminal interface."
                : "No structured allowance query. Check the active model provider's usage dashboard.",
        };
      if (stateOf(spaceId, entry, personId).state === "signed_out")
        return { ...base, status: "signed_out", note: "Sign in to see your account limits." };
      const account = deps.accounts.get(personId, entry.id, spaceKeyOf(entry, spaceId));
      // One reading per account: a sign-in kept for the person serves every space, so a space switch asks nothing.
      const scope = accountScopeOf(entry) === "person" ? "" : spaceId;
      const key = `${scope}/${personId}/${entry.id}/${account?.signedInAt ?? "unknown"}`;
      const snapshotKey = snapshotKeyOf(entry, personId, spaceId, account?.signedInAt, list);
      const now = (deps.clock?.() ?? new Date()).getTime();
      // A job's reading is newer than a cached probe, and the only one a Claude setup-token gets when the usage
      // endpoint and the CLI's `get_usage` (every window null) give it nothing. One from before the current sign-in is someone else's account.
      const withJobs = (row: harnessTools.HarnessUsage): harnessTools.HarnessUsage => {
        const report = deps.usageReports?.get(
          deps.linuxUser(personId),
          entry.id,
          account?.signedInAt ?? "unknown",
        );
        if (!report || report.at < (account?.signedInAt ? Date.parse(account.signedInAt) : 0)) return row;
        // A refused sign-in is the news, not readings from before it.
        if (row.status === "expired") return row;
        if (row.windows.length && row.checkedAt && !row.stale && Date.parse(row.checkedAt) >= report.at)
          return row;
        return {
          ...base,
          status: "reported",
          windows: resetPassed(report.windows, now),
          checkedAt: new Date(report.at).toISOString(),
          note: `As of your last ${entry.label} job.`,
        };
      };
      let cached = usageCache.get(key);
      // After a restart, the last snapshot kept for the account stands in for the reading this server never made.
      if (!cached) {
        const kept = snapshots?.get(snapshotKey);
        if (kept?.checkedAt) {
          cached = {
            at: Date.parse(kept.checkedAt),
            row: { ...kept, windows: resetPassed(kept.windows, now) },
          };
          usageCache.set(key, cached);
        }
      }
      // Claude's usage endpoint keeps its own pace (once a minute per account, pausing on a 429), so its readings
      // are only reused a minute and a refresh asks it straight away; it decides whether anything is sent.
      const paced = entry.id === "claude-code" && Boolean(deps.claudeUsage);
      const fresh = paced
        ? input.refresh
          ? 0
          : 60_000
        : input.refresh
          ? USAGE_REFRESH_MIN_MS
          : USAGE_FRESH_MS;
      if (cached && now - cached.at < fresh) return withJobs(cached.row);
      // Stale-while-revalidate: the last reading now, a newer one in the background.
      const early = input.stale && cached ? cached.row : undefined;
      const pending = usagePending.get(key);
      if (pending) return early ? withJobs({ ...early, refreshing: true }) : pending.then(withJobs);
      const request = (async (): Promise<harnessTools.HarnessUsage> => {
        let row: harnessTools.HarnessUsage;
        try {
          const direct =
            (await claudeUsageRow(entry, personId, base, cached?.row)) ??
            (await antigravityUsageRow(entry, personId, base, cached?.row));
          if (direct) row = direct;
          else {
            const who = asPerson(spaceId, entry, personId);
            const windows = await probeHarnessUsage({
              entry,
              launcher: who.launcher,
              command: binPath(spaceId, entry),
              user: who.user,
              home: who.home,
              timeoutMs: deps.modelProbeTimeoutMs ?? 20_000,
            });
            row = {
              ...base,
              status: windows.length ? "reported" : "unavailable",
              windows,
              checkedAt: (deps.clock?.() ?? new Date()).toISOString(),
              note: windows.length
                ? null
                : entry.id === "claude-code"
                  ? "Claude Code reports your limits with each reply. They show here after your next job."
                  : "This account or CLI version reported no allowance windows.",
            };
          }
        } catch (err) {
          // Only the message: never the CLI's stderr, which may carry account details.
          const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
          deps.log?.(`${entry.id} usage read failed in space ${spaceId}: ${reason}`);
          row = cached?.row.windows.length
            ? {
                ...cached.row,
                stale: true,
                untilNextJob: false,
                // The reason, as when nothing was kept: what the hover and the details say went wrong.
                note: `${reason.replace(/[.\s]*$/, "") || "Refresh failed"}. Showing the last reported limits.`,
              }
            : {
                ...base,
                status: "unavailable",
                note: `Could not read account limits: ${reason}`,
              };
        } finally {
          usagePending.delete(key);
        }
        usageCache.set(key, { at: now, row });
        // Kept only while the account is still the one it was read for.
        const after = deps.accounts.get(personId, entry.id, spaceKeyOf(entry, spaceId));
        if (after?.signedInAt === account?.signedInAt && after?.version === account?.version) {
          if (row.status === "reported") snapshots?.put(snapshotKey, row);
          if (differs(cached?.row, row)) deps.usageFetched?.(personId, entry.id);
        }
        return row;
      })();
      usagePending.set(key, request);
      return early ? withJobs({ ...early, refreshing: true }) : request.then(withJobs);
    };
    // Whose usage it is, so each reading is tied to an account (harnesses.md §6, "Account email"). Read afresh each
    // time rather than cached with the reading: a switch of accounts shows at once.
    const accountOf = async (entry: HarnessCatalogueEntry): Promise<string | null> => {
      const known = stateOf(spaceId, entry, personId);
      if (known.state !== "signed_in") return null;
      return (await claudeEmail(entry, personId)) ?? known.accountLabel;
    };
    const jobId = ctx.principal.jobId;
    const jobHarness = jobId
      ? deps.db(spaceId).get<{ harness: string }>("select harness from jobs where id = ?", [jobId])?.harness
      : undefined;
    const items = await Promise.all(
      catalogue
        .filter((entry) => !jobId || entry.id === jobHarness)
        .map(async (entry): Promise<harnessTools.HarnessUsage> => {
          const before = deps.accounts.get(personId, entry.id, spaceKeyOf(entry, spaceId));
          const list = savedListOf(entry, personId);
          const [row, account] = await Promise.all([usageOf(entry, list), accountOf(entry)]);
          const kept = deps.accounts.get(personId, entry.id, spaceKeyOf(entry, spaceId));
          if (
            before?.signedInAt !== kept?.signedInAt ||
            before?.state !== kept?.state ||
            before?.version !== kept?.version
          ) {
            // A provider may have answered for the account that was active before this await. Never relabel it.
            return {
              ...row,
              status: "unavailable" as const,
              windows: [],
              checkedAt: null,
              stale: false,
              refreshing: false,
              account: null,
              accountName: null,
              note: "Your account changed while checking usage. Check again for its limits.",
              ...(jobId ? { runningSubagents: deps.runningSubagents?.(spaceId, jobId) ?? 0 } : {}),
            };
          }
          // A job's report (Claude Code's `rate_limit_event`) is kept too, so a restart still has it.
          if (row.status === "reported" && !row.stale && !row.refreshing)
            snapshots?.put(snapshotKeyOf(entry, personId, spaceId, kept?.signedInAt, list), row);
          // Counted whenever the person is signed in, so several accounts are told apart by name even when the
          // harness doesn't say whose the sign-in is.
          const signedIn = account !== null || stateOf(spaceId, entry, personId).state === "signed_in";
          const accounts =
            signedIn && list
              ? { accounts: list.length, accountName: list.find((a) => a.active)?.name ?? null }
              : undefined;
          const scope = accountScopeOf(entry) === "person" ? "" : spaceId;
          const key = `${scope}/${personId}/${entry.id}/${kept?.signedInAt ?? "unknown"}`;
          const now = (deps.clock?.() ?? new Date()).getTime();
          const windows = usageBurn.read(
            key,
            row.windows,
            row.checkedAt ? Date.parse(row.checkedAt) : now,
            now,
          );
          const age = row.checkedAt ? now - Date.parse(row.checkedAt) : Infinity;
          if (
            !row.stale &&
            !row.refreshing &&
            row.status === "reported" &&
            age >= 0 &&
            age <= harnessTools.USAGE_BURN_FRESH_MS
          ) {
            const accountKey = `${scope}/${personId}/${entry.id}/${snapshotKeyOf(entry, personId, spaceId, kept?.signedInAt, list).account}`;
            if (
              windows.some(
                (w) => (w.usedPercent ?? 0) >= 90 || (w.minutesToLimit != null && w.minutesToLimit <= 10),
              )
            )
              deps.log?.(
                `Usage warning candidate ${JSON.stringify({ accountKey, checkedAt: row.checkedAt, threshold: 90, windows })}`,
              );
            deps.usageChanged?.(spaceId, personId, entry.id, accountKey, windows);
          }
          const result: harnessTools.HarnessUsage = {
            ...row,
            windows,
            account,
            ...(accounts ?? {}),
            ...(jobId ? { runningSubagents: deps.runningSubagents?.(spaceId, jobId) ?? 0 } : {}),
          };
          if (input.allAccounts && !jobId && signedIn && list && list.length > 1) {
            snapshots?.prune(
              personId,
              entry.id,
              list.map((a) => a.id),
            );
            result.allAccounts = await Promise.all(
              list.map((a) =>
                a.active
                  ? Promise.resolve(activeAccountUsage(a, result))
                  : otherAccountUsage(entry, personId, a, input),
              ),
            );
            // The one in use first, the others in the order automatic switching follows.
            result.allAccounts.sort((a, b) => Number(b.active) - Number(a.active));
          }
          return result;
        }),
    );
    return { items };
  });

  /** Whether one of the harness's provider keys reaches this person's jobs in the space (theirs or the space's). */
  const hasKey = (spaceId: string, entry: HarnessCatalogueEntry, personId: string): boolean => {
    const keys = entry.login.apiKeys ?? [];
    if (keys.length === 0 || !deps.keyEnv) return false;
    const env = deps.keyEnv(spaceId, personId);
    return keys.some((k) => k.env in env);
  };

  /**
   * Who the person is signed in to the harness as (harnesses.md §6, "Account email"): the email their kept sign-in
   * file names, else what the harness said (its status command, or Claude's profile for a Claude Code token).
   */
  function labelOf(
    entry: HarnessCatalogueEntry,
    personId: string,
    row: { accountLabel: string | null; hasCredential: boolean; spaceId: string },
  ): string | null {
    const fromFile =
      entry.login.credential?.kind === "file" && row.hasCredential && row.spaceId === EVERY_SPACE
        ? deps.accounts.accountEmail(personId, entry.id)
        : null;
    return fromFile ?? row.accountLabel;
  }

  /**
   * Labels a kept Claude Code token with its account's email from Claude's profile, once per token. The token is
   * only sent to that endpoint. Null when there is no token or Claude doesn't say (a setup-token may not be allowed
   * to read the profile).
   */
  async function claudeEmail(entry: HarnessCatalogueEntry, personId: string): Promise<string | null> {
    if (entry.id !== "claude-code" || entry.login.credential?.kind !== "env" || !deps.claudeUsage)
      return null;
    const row = deps.accounts.get(personId, entry.id);
    if (!row?.hasCredential || row.state !== "signed_in") return null;
    const known = emailOf(row.accountLabel);
    if (known) return known;
    const email = await deps.claudeUsage
      .email(personId, () => {
        const kept = deps.accounts.credential(personId, entry.id);
        return kept ? Buffer.from(kept.bytes).toString("utf8").trim() || undefined : undefined;
      })
      .catch(() => null);
    if (email) deps.accounts.setAccountLabel(personId, entry.id, email, row.version);
    return email;
  }

  /** What the person's state with the harness is in this space, from what is kept: nothing is started. */
  function stateOf(
    spaceId: string,
    entry: HarnessCatalogueEntry,
    personId: string,
  ): { state: LoginState; accountLabel: string | null; checkedAt: string | null } {
    if (entry.login.flow === "none") return { state: "signed_in", accountLabel: null, checkedAt: null };
    if (entry.login.flow === "api_key") {
      return {
        state: hasKey(spaceId, entry, personId) ? "signed_in" : "signed_out",
        accountLabel: null,
        checkedAt: null,
      };
    }
    const row = deps.accounts.get(personId, entry.id, spaceKeyOf(entry, spaceId));
    if (row?.state === "signed_in") {
      return { state: "signed_in", accountLabel: labelOf(entry, personId, row), checkedAt: row.checkedAt };
    }
    // A provider's API key instead of a sign-in (Codex's CODEX_API_KEY).
    if (hasKey(spaceId, entry, personId)) return { state: "signed_in", accountLabel: null, checkedAt: null };
    return { state: row?.state ?? "unknown", accountLabel: null, checkedAt: row?.checkedAt ?? null };
  }

  function record(
    spaceId: string,
    personId: string,
    entry: HarnessCatalogueEntry,
    state: LoginState,
    account: string | null,
    /** When what is recorded was learned: a check records the moment it began. */
    at: string = now(),
  ): void {
    deps.accounts.recordState({
      personId,
      harness: entry.id,
      spaceId: spaceKeyOf(entry, spaceId),
      state,
      accountLabel: account,
      at,
    });
    // A model probe started before the sign-in would answer "sign in to see its models": the next ask starts afresh.
    if (state === "signed_in") {
      for (const key of [...probes.keys()]) {
        if (key.startsWith(`${entry.id}/`) && key.endsWith(`/${personId}`)) probes.delete(key);
      }
    }
  }

  type AuditFn = Parameters<Parameters<ToolRegistry["implement"]>[1]>[1]["audit"];
  const auditSignIn = (audit: AuditFn, entry: HarnessCatalogueEntry, spaceId: string, method: string) =>
    audit({
      action: "harness.signed_in",
      outcome: "success",
      target: { type: "harness", id: entry.id, name: entry.label },
      details: { harness: entry.id, method, space: spaceId, scope: accountScopeOf(entry) },
    });

  /**
   * Asks the harness whether the person is signed in, as their own user, and records the answer (status only).
   * `raw` runs it without the kept credential: a sign-in still in progress checks what the login itself wrote.
   */
  async function checkLogin(
    spaceId: string,
    entry: HarnessCatalogueEntry,
    personId: string,
    opts: { raw?: boolean } = {},
  ): Promise<{ state: LoginState; account: string | null; checkedAt: string; message: string | null }> {
    const row = installRow(deps.db(spaceId), entry.id);
    if (entry.install.kind !== "builtin" && !row) {
      throw new ApiError(
        "conflict",
        `${entry.label} isn't installed in this space. Ask a space admin to install it from the Tools page.`,
      );
    }
    const began = now();
    const credential = entry.login.credential;
    // A token TurnPanel keeps (Claude Code's) is the sign-in: there is nothing on disk to ask about.
    const kept = credential ? deps.accounts.get(personId, entry.id) : undefined;
    if (credential?.kind === "env" || (credential?.kind === "file" && !opts.raw && !kept?.hasCredential)) {
      const known = stateOf(spaceId, entry, personId);
      const state: LoginState = known.state === "signed_in" ? "signed_in" : "signed_out";
      return { state, account: known.accountLabel, checkedAt: began, message: null };
    }
    if (entry.login.statusArgv.length === 0) {
      // With no status command, the kept sign-in file is the answer, labelled by what it names (Antigravity's).
      if (credential?.kind === "file" && kept?.hasCredential && !opts.raw) {
        const account = deps.accounts.accountEmail(personId, entry.id);
        record(spaceId, personId, entry, "signed_in", account, began);
        return { state: "signed_in", account, checkedAt: began, message: null };
      }
      const state: LoginState = entry.login.flow === "none" ? "signed_in" : "unknown";
      if (entry.login.flow !== "none") record(spaceId, personId, entry, state, null);
      return { state, account: null, checkedAt: now(), message: null };
    }
    const who = asPerson(spaceId, entry, personId);
    const result = await run(
      opts.raw ? who.raw : who.launcher,
      {
        user: who.user,
        argv: [binPath(spaceId, entry), ...entry.login.statusArgv],
        cwd: who.home,
        env:
          entry.login.flow === "api_key"
            ? { ...(deps.keyEnv?.(spaceId, personId) ?? {}), ...loginEnv(entry, who.home) }
            : loginEnv(entry, who.home),
        label: `${entry.id} status`,
      },
      30_000,
    ).catch((err: unknown) => ({
      code: null,
      output: err instanceof Error ? err.message : "",
      timedOut: false,
    }));
    const signedIn =
      result.code === 0 &&
      (!entry.login.signedInPattern || new RegExp(entry.login.signedInPattern, "i").test(result.output));
    const said =
      signedIn && entry.login.accountPattern
        ? (new RegExp(entry.login.accountPattern, "i").exec(result.output)?.[1]?.trim() ?? null)
        : null;
    // The email the kept sign-in names wins over what the status command says (Codex says only "ChatGPT").
    const account =
      signedIn && !opts.raw && kept?.hasCredential && credential?.kind === "file"
        ? (deps.accounts.accountEmail(personId, entry.id) ?? said)
        : said;
    const state: LoginState = result.timedOut ? "unknown" : signedIn ? "signed_in" : "signed_out";
    // An API-key harness's state comes from the keys themselves, so there is nothing to keep.
    if (entry.login.flow !== "api_key" && !opts.raw) record(spaceId, personId, entry, state, account, began);
    // A saved key counts even though the status command only knows the sign-in (OpenCode's). It isn't recorded, so
    // removing the key ends it.
    const byKey = state === "signed_out" && !opts.raw && hasKey(spaceId, entry, personId);
    return {
      state: byKey ? "signed_in" : state,
      account,
      checkedAt: began,
      message: result.timedOut ? `${entry.label} didn't answer in time. Try again.` : null,
    };
  }

  /** What a login has printed, as plain text: its screen on a pty, else its output with the escapes taken out. */
  const shown = (login: ActiveLogin): string => (login.screen ? login.screen.text() : plain(login.out.text));

  function endLogin(login: ActiveLogin, opts: { keep?: boolean } = {}): void {
    clearTimeout(login.timer);
    login.screen?.dispose();
    void login.callback?.close().catch(() => {});
    logins.delete(login.loginId);
    void login.proc.closeStdin().catch(() => {});
    void login.proc.signal("SIGTERM").catch(() => {});
    if (!opts.keep) void login.discard?.();
  }

  /** Waits for a condition on a login's output, the process ending, or the timeout, whichever is first. */
  async function waitFor(
    login: ActiveLogin,
    done: (text: string) => boolean,
    timeoutMs: number,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !login.exited && !done(shown(login))) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * After a file-credential login ended: keeps the file it wrote as the person's sign-in for every space and asks the
   * harness, through the kept copy, who it is. When nothing was kept, what the broker found instead.
   */
  async function keepFileSignIn(
    spaceId: string,
    entry: HarnessCatalogueEntry,
    personId: string,
    audit: AuditFn,
    loginHome: string,
    newAccount = false,
  ): Promise<
    | { kept: true; state: LoginState; account: string | null; checkedAt: string }
    | (CaptureResult & { kept: false })
  > {
    const who = asPerson(spaceId, entry, personId);
    // An added account moves the one in use aside only once there is a new sign-in to take its place.
    const stash = newAccount
      ? () => {
          deps.savedAccounts?.stashActive(personId, entry.id);
        }
      : undefined;
    const captured = await deps.broker.capture(who.raw, who.target, null, loginHome, stash).catch(
      (err: unknown): CaptureResult => ({
        kept: false,
        path: "",
        problem: "unreadable",
        detail: err instanceof Error ? err.message : String(err),
      }),
    );
    if (!captured.kept) return captured;
    auditSignIn(audit, entry, spaceId, "sign_in");
    const checked = await checkLogin(spaceId, entry, personId);
    if (checked.state !== "signed_in") {
      // The kept copy is the one jobs get, so what it says is the answer; the sign-in still counts as made.
      record(spaceId, personId, entry, "signed_in", null);
      return { kept: true, state: "signed_in", account: null, checkedAt: checked.checkedAt };
    }
    return { kept: true, ...checked };
  }

  registry.implement(harnessTools.harnessesLogin, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const personId = personOf(ctx.principal.personId);
    const entry = find(input.harness);
    const credential = entry.login.credential;

    if (input.loginId) {
      // Finishing a copy-code flow: the person pastes the code the harness showed them.
      const login = logins.get(input.loginId);
      if (!login || login.personId !== personId || login.harness !== entry.id) {
        throw new ApiError("not_found", "That sign-in has ended. Start again to get a new link.");
      }
      if (!input.code) throw new ApiError("invalid_input", "Paste the code the sign-in page showed you.");
      const before = login.out.text.length;
      // A screen is redrawn in place, so there is no "after" to slice off: the token and any refusal are new on it.
      if (entry.login.terminal) {
        // A terminal program reads a burst of input as a paste and takes an Enter inside it as part of the text,
        // so the Enter (a carriage return there) follows on its own a moment later.
        await login.proc.write(input.code.trim());
        await new Promise((r) => setTimeout(r, deps.terminalEnterDelayMs ?? 500));
        await login.proc.write("\r");
      } else {
        await login.proc.write(`${input.code.trim()}\n`);
      }
      const after = () => (login.screen ? login.screen.text() : plain(login.out.text.slice(before)));
      let checked: { state: LoginState; account: string | null };
      if (credential?.kind === "env") {
        // The harness prints the token it made; that is the sign-in (Claude Code's setup-token).
        await waitFor(
          login,
          () => tokenOf(after(), credential.tokenPattern) !== undefined,
          deps.loginFinishTimeoutMs ?? 20_000,
        );
        // Its last words may still be on their way when it exits.
        if (login.exited) await new Promise((r) => setTimeout(r, 30));
        await login.screen?.settled();
        const token = tokenOf(after(), credential.tokenPattern, Boolean(login.exited));
        if (token) {
          const stashed = login.newAccount ? deps.savedAccounts?.stashActive(personId, entry.id) : undefined;
          try {
            deps.accounts.saveSignIn({
              personId,
              harness: entry.id,
              credential: new TextEncoder().encode(token),
            });
          } catch (err) {
            if (stashed) deps.savedAccounts?.unstash(stashed);
            throw err;
          }
          auditSignIn(ctx.audit, entry, spaceId, "sign_in");
          deps.signedIn?.(spaceId, personId, entry.id);
          // Who the new token belongs to is learned in the background; the sign-in doesn't wait for it.
          void claudeEmail(entry, personId);
          checked = { state: "signed_in", account: null };
        } else {
          checked = { state: login.exited ? "signed_out" : "pending", account: null };
        }
      } else if (credential?.kind === "file" && login.loginHome) {
        // The login writes its file and ends (Antigravity's); that file, kept, is the sign-in.
        await waitFor(login, () => false, deps.loginFinishTimeoutMs ?? 20_000);
        if (login.exited?.code === 0) {
          endLogin(login, { keep: true });
          const kept = await keepFileSignIn(
            spaceId,
            entry,
            personId,
            ctx.audit,
            login.loginHome,
            login.newAccount,
          );
          if (!kept.kept) {
            await login.discard?.();
            record(spaceId, personId, entry, "signed_out", null);
            return {
              loginId: login.loginId,
              flow: entry.login.flow,
              url: null,
              userCode: null,
              instructions: notKeptMessage(entry, kept),
              expiresAt: login.expiresAt,
              state: "signed_out" as const,
            };
          }
          checked = { state: "signed_in", account: kept.account };
        } else {
          checked = { state: login.exited ? "signed_out" : "pending", account: null };
        }
      } else {
        await waitFor(login, () => false, deps.loginFinishTimeoutMs ?? 20_000);
        checked = await checkLogin(spaceId, entry, personId);
      }
      // A harness that refuses a code may end its login; then a new one is the only way on.
      const ended = checked.state !== "signed_in" && Boolean(login.exited);
      // What the harness printed after the code, for a sign-in that went wrong. Never the token.
      const said = checked.state === "signed_in" ? "" : tail(after());
      if (checked.state === "signed_in" || ended) endLogin(login);
      if (ended) record(spaceId, personId, entry, "signed_out", null);
      return {
        loginId: login.loginId,
        flow: entry.login.flow,
        url: null,
        userCode: null,
        instructions:
          checked.state === "signed_in"
            ? `You're signed in to ${entry.label}, in every space.`
            : ended
              ? login.exited?.code === 0
                ? `${entry.label} finished signing in, but its sign-in can't be found afterwards${said ? ` (it said: ${said})` : ""}. Start again, and if this repeats, check where ${entry.label} keeps its sign-in on this machine.`
                : `${entry.label} didn't accept that code and ended the sign-in${said ? ` (it said: ${said})` : ""}. Start again for a new link.`
              : `${entry.label} didn't accept that code. Check it and paste it again.`,
        expiresAt: login.expiresAt,
        state:
          checked.state === "signed_in"
            ? ("signed_in" as const)
            : ended
              ? ("signed_out" as const)
              : ("pending" as const),
      };
    }

    const flow = entry.login.flow;
    if (flow === "none") throw new ApiError("conflict", `${entry.label} needs no sign-in.`);
    if (flow === "api_key") {
      const keys = entry.login.apiKeys?.map((k) => k.env).join(", ");
      throw new ApiError(
        "conflict",
        `${entry.label} signs in with an API key, not a browser. Add the key as one of your own secrets for every space${keys ? ` (${keys})` : ""}, then check your sign-in again.`,
      );
    }
    const row = installRow(deps.db(spaceId), entry.id);
    if (entry.install.kind !== "builtin" && !row) {
      throw new ApiError(
        "conflict",
        `${entry.label} isn't installed in this space. Ask a space admin to install it from the Tools page.`,
      );
    }
    // One attempt at a time per person and harness: a second start ends the first.
    for (const l of [...logins.values()]) if (l.personId === personId && l.harness === entry.id) endLogin(l);

    // The login itself runs without the kept sign-in: it makes a new one. One whose sign-in is a file writes it into
    // a home of its own, since the person's other processes here get the kept copy written into theirs and removed
    // when they end, which would overwrite or remove the new one before it is kept.
    const who = asPerson(spaceId, entry, personId);
    const loginHome = credential?.kind === "file" ? `${who.home}/.turnpanel-login/${entry.id}` : undefined;
    const discard = loginHome
      ? () => deps.broker.discardLogin(who.raw, who.target, loginHome).catch(() => {})
      : undefined;
    await discard?.();
    const proc = await who.raw.start({
      user: who.user,
      argv: [binPath(spaceId, entry), ...entry.login.argv],
      cwd: who.home,
      env: loginEnv(entry, loginHome ?? who.home),
      label: `${entry.id} login`,
      // Wide enough that the link and the token are never wrapped across lines.
      ...(entry.login.terminal ? { pty: TERMINAL_SIZE } : {}),
    });
    const ttl = deps.loginTtlMs ?? 15 * 60_000;
    const login: ActiveLogin = {
      loginId: newId("request"),
      personId,
      harness: entry.id,
      proc,
      out: { text: "" },
      screen: entry.login.terminal ? new TerminalScreen(TERMINAL_SIZE) : undefined,
      exited: undefined,
      loginHome,
      discard,
      newAccount: input.newAccount === true,
      timer: setTimeout(() => endLogin(login), ttl),
      expiresAt: new Date(Date.now() + ttl).toISOString(),
    };
    login.timer.unref?.();
    logins.set(login.loginId, login);
    void readAll(proc.stdout, login.out, (piece) => login.screen?.write(piece));
    void readAll(proc.stderr, login.out);
    void proc.exited.then((e) => {
      login.exited = { code: e.code };
    });

    const url = () =>
      entry.login.urlPattern ? new RegExp(entry.login.urlPattern).exec(shown(login))?.[0] : undefined;
    const code = () =>
      entry.login.codePattern
        ? new RegExp(entry.login.codePattern).exec(afterUrl(shown(login)))?.[1]
        : undefined;
    const afterUrl = (text: string) => text.replace(/https?:\/\/\S+/g, "");
    // Some device flows (Cursor) put everything in the link and print no code; those don't wait for one.
    const wantsCode = flow === "device_code" && Boolean(entry.login.codePattern);
    await waitFor(
      login,
      (t) => Boolean(url() && (!wantsCode || code())) && t.length > 0,
      deps.loginStartTimeoutMs ?? 20_000,
    );

    const link = url();
    const userCode = wantsCode ? code() : undefined;
    if (!link) {
      const said = tail(shown(login));
      endLogin(login);
      throw new ApiError(
        "unavailable",
        `${entry.label} didn't give a sign-in link${said ? `: ${said}` : ""}. Check the space's network and try again.`,
      );
    }
    record(spaceId, personId, entry, "pending", null);
    // A local-callback flow redirects the browser to the harness's own loopback port. That only reaches the harness
    // when the person's browser is on this node, so the port is forwarded then (vm-networking.md section 6).
    let callbackPort: number | null = null;
    let callbackNote: string | null = null;
    if (flow === "local_callback") {
      callbackPort = callbackPortOf(link, shown(login));
      if (callbackPort !== null && ctx.principal.origin === "local" && deps.loginCallbacks) {
        try {
          login.callback = await deps.loginCallbacks.forward(spaceId, callbackPort);
        } catch (err) {
          callbackNote = `The sign-in page's redirect couldn't be forwarded: ${(err as Error).message}`;
        }
      } else if (callbackPort !== null) {
        callbackNote = `${entry.label}'s sign-in redirects to a page on the machine running this node, so it can only finish from a browser on that machine. Open TurnPanel there and sign in again, or sign in to ${entry.label} with an API key instead.`;
      }
    }
    return {
      loginId: login.loginId,
      flow,
      url: link,
      userCode: userCode ?? null,
      instructions:
        flow === "device_code"
          ? userCode
            ? `Open the link and enter the code ${userCode}. This page updates when you're signed in.`
            : "Open the link and sign in. This page updates when you're signed in."
          : flow === "copy_code"
            ? "Open the link, sign in, then copy the code it shows and paste it here."
            : (callbackNote ?? "Open the link and sign in on a browser on the machine running this node."),
      expiresAt: login.expiresAt,
      ...(flow === "local_callback"
        ? {
            callbackPort,
            ...(callbackPort !== null ? { callbackReachable: login.callback !== undefined } : {}),
          }
        : {}),
    };
  });

  registry.implement(harnessTools.harnessesLoginStatus, async (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const personId = personOf(ctx.principal.personId);
    const entry = find(input.harness);
    const login = input.loginId ? logins.get(input.loginId) : undefined;
    if (login && (login.personId !== personId || login.harness !== entry.id)) {
      throw new ApiError("not_found", "That sign-in has ended. Start again to get a new link.");
    }
    const fileCredential = entry.login.credential?.kind === "file";
    if (login && !login.exited) {
      // A login whose sign-in TurnPanel keeps finishes when the code is pasted (a token) or it ends (a file); looking
      // before then would find the sign-in kept from before.
      if (entry.login.credential) {
        record(spaceId, personId, entry, "pending", null);
        return { state: "pending" as const, accountLabel: null, checkedAt: now(), message: null };
      }
      // Still waiting for the person: some harnesses finish on their own once the page is done, so look.
      const checked = await checkLogin(spaceId, entry, personId);
      if (checked.state !== "signed_in") {
        record(spaceId, personId, entry, "pending", null, checked.checkedAt);
        return { state: "pending" as const, accountLabel: null, checkedAt: checked.checkedAt, message: null };
      }
      endLogin(login);
      auditSignIn(ctx.audit, entry, spaceId, "sign_in");
      return {
        state: checked.state,
        accountLabel: checked.account,
        checkedAt: checked.checkedAt,
        message: null,
      };
    }
    if (login && fileCredential) {
      const said = tail(shown(login));
      // A login that ended well leaves its file for capture, which removes it once kept.
      endLogin(login, { keep: login.exited?.code === 0 });
      const kept =
        login.exited?.code === 0 && login.loginHome
          ? await keepFileSignIn(spaceId, entry, personId, ctx.audit, login.loginHome, login.newAccount)
          : undefined;
      if (kept?.kept)
        return { state: kept.state, accountLabel: kept.account, checkedAt: kept.checkedAt, message: null };
      await login.discard?.();
      record(spaceId, personId, entry, "signed_out", null);
      return {
        state: "signed_out" as const,
        accountLabel: null,
        checkedAt: now(),
        message:
          login.exited?.code === 0
            ? notKeptMessage(entry, kept && !kept.kept ? kept : undefined)
            : `The sign-in ended without signing you in${said ? `: ${said}` : "."} Start again.`,
      };
    }
    const checked = await checkLogin(spaceId, entry, personId);
    if (login) {
      const said = tail(shown(login));
      endLogin(login);
      if (checked.state !== "signed_in") {
        return {
          state: "signed_out" as const,
          accountLabel: null,
          checkedAt: checked.checkedAt,
          message: `The sign-in ended without signing you in${said ? `: ${said}` : "."} Start again.`,
        };
      }
      auditSignIn(ctx.audit, entry, spaceId, "sign_in");
    } else if (input.loginId && checked.state !== "signed_in") {
      return {
        state: "signed_out" as const,
        accountLabel: null,
        checkedAt: checked.checkedAt,
        message: "That sign-in has ended. Start again to get a new link.",
      };
    }
    return {
      state: checked.state,
      accountLabel: checked.account,
      checkedAt: checked.checkedAt,
      message: checked.message,
    };
  });

  registry.implement(harnessTools.harnessesLogout, async (input, ctx) => {
    const me = personOf(ctx.principal.personId);
    // The broker has already required a workspace admin for someone else's (harnessesLogout.accessFor).
    const personId = input.personId ?? me;
    const entry = find(input.harness);
    if (entry.login.flow === "none") throw new ApiError("conflict", `${entry.label} needs no sign-in.`);
    let removed = false;
    if (accountScopeOf(entry) === "person") {
      removed = deps.accounts.remove(personId, entry.id);
      // Signing out forgets every account with the harness, not only the one in use.
      if ((deps.savedAccounts?.forget(personId, entry.id) ?? 0) > 0) removed = true;
      await deps.broker.signedOut(personId, entry);
      // A provider's API key the person saved for every space is part of their account with the harness.
      const names = new Set((entry.login.apiKeys ?? []).map((k) => k.env));
      for (const secret of deps.personSecrets?.list(personId) ?? []) {
        if (!names.has(secret.name)) continue;
        deps.personSecrets?.delete(secret.id);
        removed = true;
      }
    } else {
      const spaceId = input.spaceId;
      if (!spaceId) {
        throw new ApiError(
          "invalid_input",
          `${entry.label} is signed in per space. Choose the space to sign out of.`,
        );
      }
      removed = deps.accounts.remove(personId, entry.id, spaceId);
      // Its sign-in is in the person's home there: ask the harness to forget it.
      if (entry.login.logoutArgv && installRow(deps.db(spaceId), entry.id)) {
        const user = deps.linuxUser(personId);
        const home = deps.home(spaceId, user);
        const result = await run(
          deps.launcher(spaceId),
          {
            user,
            argv: [binPath(spaceId, entry), ...entry.login.logoutArgv],
            cwd: home,
            env: loginEnv(entry, home),
            label: `${entry.id} logout`,
          },
          30_000,
        ).catch(() => undefined);
        if (result?.code === 0) removed = true;
      }
    }
    if (!removed) throw new ApiError("not_found", `There is no ${entry.label} sign-in to sign out of.`);
    for (const l of [...logins.values()]) if (l.personId === personId && l.harness === entry.id) endLogin(l);
    ctx.audit({
      action: "harness.signed_out",
      outcome: "success",
      target: { type: "harness", id: entry.id, name: entry.label },
      details: {
        harness: entry.id,
        ...(personId !== me ? { personId } : {}),
        ...(input.spaceId ? { space: input.spaceId } : {}),
      },
    });
    return { signedOut: true as const };
  });

  registry.implement(harnessTools.harnessesAccounts, (input, ctx) => {
    const me = personOf(ctx.principal.personId);
    const personId = input.personId ?? me;
    const own = personId === me;
    const keyNames = new Set((deps.personSecrets?.list(personId) ?? []).map((s) => s.name));
    const items = catalogue
      .filter((entry) => entry.login.flow !== "none")
      .map((entry) => {
        const scope = accountScopeOf(entry);
        const row = scope === "person" ? deps.accounts.get(personId, entry.id) : undefined;
        const keyed = (entry.login.apiKeys ?? []).some((k) => keyNames.has(k.env));
        const signedIn = row?.state === "signed_in";
        const state: LoginState =
          signedIn || keyed ? "signed_in" : scope === "space" ? "unknown" : (row?.state ?? "signed_out");
        const spaces = own ? (deps.signInSpaces?.(personId) ?? []) : [];
        const where = spaces.find(
          (s) => entry.install.kind === "builtin" || Boolean(installRow(deps.db(s.id), entry.id)),
        );
        return {
          harness: entry.id,
          label: entry.label,
          loginFlow: entry.login.flow,
          accountScope: scope,
          state,
          // An account label is the person's own business: an admin sees that there is a sign-in, not as whom.
          accountLabel: own && signedIn && row ? labelOf(entry, personId, row) : null,
          method: signedIn ? ("sign_in" as const) : keyed ? ("api_key" as const) : null,
          checkedAt: row?.checkedAt ?? null,
          signedInAt: signedIn ? (row?.signedInAt ?? null) : null,
          signInSpace: where ? { id: where.id, name: where.name } : null,
        };
      });
    return { items };
  });

  // Permission modes

  // A harness's own models (harnesses.md section 3, Models)

  /** A Codex list asked for less than this long ago is reused rather than starting Codex again. */
  const PROBE_REUSE_MS = 10 * 60_000;
  /**
   * Shares a probe with callers while it runs, then forgets it. The forgetting is chained on after the probe is kept:
   * a probe that ends before its first await (asPerson throwing while the VM starts) would otherwise be forgotten
   * before it was kept, and stay kept for good. That kept "The space's VM is starting" in the model picker long after
   * the VM was up (found 2026-12-06).
   */
  const keepProbe = (key: string, probe: Promise<ModelsOutput>) => {
    probes.set(key, probe);
    const forget = () => {
      if (probes.get(key) === probe) probes.delete(key);
    };
    probe.then(forget, forget);
  };

  async function codexModels(
    spaceId: string,
    entry: HarnessCatalogueEntry,
    personId: string | undefined,
  ): Promise<ModelsOutput> {
    const fallback = (note: string): ModelsOutput => ({
      harness: entry.id,
      items: [...CODEX_FALLBACK_MODELS],
      defaultModel: HARNESS_DEFAULT_MODEL,
      source: "catalogue",
      note,
    });
    const reported = deps.modelReports?.get(spaceId, entry.id, PROBE_REUSE_MS);
    if (reported) {
      return { harness: entry.id, ...reported, source: "reported", note: null };
    }
    if (!installRow(deps.db(spaceId), entry.id)) {
      return fallback(
        `${entry.label} isn't installed in this space, so these are the models it usually offers.`,
      );
    }
    if (!personId) return fallback(`These are the models ${entry.label} usually offers.`);
    const key = `${entry.id}/${spaceId}/${personId}`;
    const running = probes.get(key);
    if (running) return running;
    const generation = generationOf(spaceId, entry.id);
    // asPerson throws while the space's VM isn't running, so it stays inside the try: that gives the usual fallback.
    const probe = (async (): Promise<ModelsOutput> => {
      try {
        const who = asPerson(spaceId, entry, personId);
        const items = await probeCodexModels({
          launcher: who.launcher,
          command: binPath(spaceId, entry),
          user: who.user,
          home: who.home,
          timeoutMs: deps.modelProbeTimeoutMs ?? 20_000,
        });
        if (items.length === 0)
          return fallback(`${entry.label} listed no models, so these are the ones it usually offers.`);
        const defaultModel = items.find((m) => m.isDefault)?.id ?? null;
        if (generationOf(spaceId, entry.id) === generation)
          deps.modelReports?.report(spaceId, entry.id, { items, defaultModel });
        return { harness: entry.id, items, defaultModel, source: "harness", note: null };
      } catch {
        return fallback(
          `${entry.label} couldn't be asked for its models just now, so these are the ones it usually offers.`,
        );
      }
    })();
    keepProbe(key, probe);
    return probe;
  }

  /**
   * An ACP harness names its models only when a session opens. Until a job has done that in the space, it is started
   * once as the caller to ask, so a new person sees the list the first time they open the picker.
   */
  async function acpModels(
    spaceId: string,
    entry: HarnessCatalogueEntry,
    personId: string | undefined,
  ): Promise<ModelsOutput> {
    const none = (note: string): ModelsOutput => ({
      harness: entry.id,
      items: [],
      defaultModel: null,
      source: "none",
      note,
    });
    const reported = deps.modelReports?.get(spaceId, entry.id);
    if (reported) return { harness: entry.id, ...reported, source: "reported", note: null };
    if (!installRow(deps.db(spaceId), entry.id)) {
      return none(`${entry.label} isn't installed in this space.`);
    }
    if (!personId) return none(`${entry.label} lists its models when a job starts.`);
    const key = `${entry.id}/${spaceId}/${personId}`;
    const running = probes.get(key);
    if (running) return running;
    const generation = generationOf(spaceId, entry.id);
    const probe = (async (): Promise<ModelsOutput> => {
      try {
        // Inside the try, as in codexModels: a VM that isn't running gives the usual answer, not an error.
        const who = asPerson(spaceId, entry, personId);
        const found = await probeAcpModels({
          entry,
          launcher: who.launcher,
          command: binPath(spaceId, entry),
          user: who.user,
          home: who.home,
          timeoutMs: deps.modelProbeTimeoutMs ?? 30_000,
        });
        if (found.items.length === 0) return none(`${entry.label} listed no models.`);
        if (generationOf(spaceId, entry.id) === generation)
          deps.modelReports?.report(spaceId, entry.id, found);
        return { harness: entry.id, ...found, source: "harness", note: null };
      } catch (err) {
        return none(
          err instanceof AcpSignedOut
            ? `Sign in to ${entry.label} to see its models.`
            : `${entry.label} couldn't be asked for its models just now.`,
        );
      }
    })();
    keepProbe(key, probe);
    return probe;
  }

  registry.implement(harnessTools.harnessesModels, async (input, ctx): Promise<ModelsOutput> => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    const reported = () => deps.modelReports?.get(spaceId, entry.id);
    if (entry.capabilities.anyModel) {
      return {
        harness: entry.id,
        items: [],
        defaultModel: null,
        source: "none",
        note: `${entry.label} uses TurnPanel's models. List them with models.list.`,
      };
    }
    switch (entry.adapter) {
      case "claude-code": {
        const r = reported();
        const live = await claudeLiveModels(entry, ctx.principal.personId);
        if (live) {
          return {
            harness: entry.id,
            items: claudeModelsFromApi(live, r?.items),
            defaultModel: r?.defaultModel ?? HARNESS_DEFAULT_MODEL,
            source: "harness",
            note: null,
          };
        }
        if (r) return { harness: entry.id, ...r, source: "reported", note: null };
        return {
          harness: entry.id,
          items: claudeModelsFor(undefined),
          defaultModel: HARNESS_DEFAULT_MODEL,
          source: "catalogue",
          note: null,
        };
      }
      case "codex":
        return codexModels(spaceId, entry, ctx.principal.personId);
      case "acp":
        return acpModels(spaceId, entry, ctx.principal.personId);
      default: {
        const r = reported();
        if (r) return { harness: entry.id, ...r, source: "reported", note: null };
        return {
          harness: entry.id,
          items: [],
          defaultModel: null,
          source: "none",
          note: `${entry.label} lists its models when a job starts. Start one on its default model to see them here.`,
        };
      }
    }
  });

  registry.implement(harnessTools.harnessesSetPermissionMode, (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    const entry = find(input.harness);
    if (!entry.permissionModes.some((m) => m.id === input.mode)) {
      throw new ApiError(
        "invalid_input",
        `${entry.label} has the permission modes ${entry.permissionModes.map((m) => m.id).join(", ")}, not "${input.mode}".`,
      );
    }
    if (isAlwaysAllow(entry.id, input.mode) && deps.alwaysAllowed?.(spaceId) === false)
      throw new ApiError(
        "forbidden",
        "Always allow is turned off in this space by an admin. Choose a mode that asks first.",
      );
    const db = deps.db(spaceId);
    const modes = settings(db);
    const previous = modes[entry.id] ?? entry.defaultPermissionMode;
    modes[entry.id] = input.mode;
    db.run(
      "insert into space_settings (key, value) values ('permission_modes', ?) on conflict (key) do update set value = excluded.value",
      [JSON.stringify(modes)],
    );
    ctx.audit({
      action: "job.harness_permission_changed",
      outcome: "success",
      target: { type: "harness", id: entry.id, name: entry.label, space: spaceId },
      details: { harness: entry.id, from: previous, to: input.mode },
    });
    return { harness: entry.id, mode: input.mode, previous };
  });

  return {
    bringCurrent: async (spaceId, harness) => {
      const ids = harness ? [harness] : [...installedHarnesses(deps.db(spaceId)).keys()];
      const entries = ids
        .map((id) => catalogue.find((h) => h.id === id) ?? findHarness(id))
        .filter((e): e is HarnessCatalogueEntry => e !== undefined);
      await Promise.all(entries.map((e) => bringOneCurrent(spaceId, e)));
    },
  };
}
