import { execFile } from "node:child_process";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ServerConfig } from "@turnpanel/config";
import { backoffMs, CertificateHolder, loadCertificate, realSchedule, type Schedule } from "./certificate.js";
import type { TlsMode, TlsProvider, TlsStatus } from "./tls.js";

const exec = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;

export type CommandRunner = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: CommandRunner = async (command, args) => {
  const { stdout, stderr } = await exec(command, args, { timeout: 120_000, windowsHide: true });
  return { stdout, stderr };
};

export interface TailscaleProviderOptions {
  /** Kept for parity with the other providers; Tailscale needs no outside call from TurnPanel itself. */
  config: ServerConfig;
  dataDir: string;
  /** The CLI to run. Default `tailscale`; on macOS the app bundle's binary may be needed. */
  binary?: string;
  run?: CommandRunner;
  onFailure?: (error: Error, mode: TlsMode) => void;
  now?: () => Date;
  schedule?: Schedule;
  /** Default weekly: `tailscale cert` renews only when the certificate is close to expiry. */
  renewEveryMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

interface TailscaleStatusJson {
  BackendState?: string;
  CertDomains?: string[];
  Self?: { DNSName?: string };
}

/** Serves the certificate `tailscale cert` makes for this machine's `*.ts.net` name. */
export function createTailscaleProvider(opts: TailscaleProviderOptions): TlsProvider {
  const holder = new CertificateHolder();
  const run = opts.run ?? defaultRunner;
  const binary = opts.binary ?? "tailscale";
  const now = opts.now ?? (() => new Date());
  const schedule = opts.schedule ?? realSchedule;
  const every = opts.renewEveryMs ?? 7 * DAY_MS;
  const retryBase = opts.retryBaseMs ?? 60 * 60_000;
  const retryMax = opts.retryMaxMs ?? DAY_MS;
  const tlsDir = join(opts.dataDir, "node", "tls");
  let domain: string | undefined;
  let lastError: string | undefined;
  let renewsAt: Date | undefined;
  let failures = 0;
  let cancel: (() => void) | undefined;
  let stopped = false;

  async function machineName(): Promise<string> {
    try {
      await run(binary, ["version"]);
    } catch {
      throw new Error(
        "The tailscale command was not found. Install Tailscale and sign in, or choose another HTTPS mode.",
      );
    }
    let status: TailscaleStatusJson;
    try {
      status = JSON.parse((await run(binary, ["status", "--json"])).stdout) as TailscaleStatusJson;
    } catch {
      throw new Error("Couldn't read Tailscale's status. Check that Tailscale is running and signed in.");
    }
    if (status.BackendState && status.BackendState !== "Running") {
      throw new Error(
        `Tailscale is ${status.BackendState}, not running. Sign in to Tailscale and try again.`,
      );
    }
    const name = (status.CertDomains?.[0] ?? status.Self?.DNSName ?? "").replace(/\.$/, "");
    if (!name.endsWith(".ts.net")) {
      throw new Error(
        "This machine has no .ts.net name. Turn on MagicDNS and HTTPS certificates for your tailnet in the Tailscale admin console.",
      );
    }
    return name;
  }

  async function fetchCertificate(): Promise<void> {
    domain = await machineName();
    await mkdir(tlsDir, { recursive: true });
    const certFile = join(tlsDir, `${domain}.crt`);
    const keyFile = join(tlsDir, `${domain}.key`);
    try {
      await run(binary, ["cert", "--cert-file", certFile, "--key-file", keyFile, domain]);
    } catch (err) {
      throw new Error(
        `tailscale cert failed (${(err as Error).message}). Check that HTTPS certificates are enabled for your tailnet.`,
      );
    }
    await chmod(keyFile, 0o600).catch(() => {});
    const loaded = loadCertificate(await readFile(certFile, "utf8"), await readFile(keyFile, "utf8"), now());
    holder.set(loaded);
  }

  function plan(): void {
    cancel?.();
    if (stopped) return;
    const delay = failures > 0 ? backoffMs(failures, retryBase, retryMax) : every;
    renewsAt = new Date(now().getTime() + delay);
    cancel = schedule(() => void refresh(), delay);
  }

  async function refresh(): Promise<void> {
    try {
      await fetchCertificate();
      failures = 0;
      lastError = undefined;
    } catch (err) {
      failures += 1;
      lastError = (err as Error).message;
      opts.onFailure?.(err as Error, "tailscale");
    }
    plan();
  }

  return {
    mode: "tailscale",
    async start() {
      stopped = false;
      // The first attempt throws so the setup screen can show what to fix; later ones are retried quietly.
      await fetchCertificate();
      plan();
    },
    secureContext: () => holder.current?.context,
    status(): TlsStatus {
      const c = holder.current;
      return { mode: "tailscale", domain: c?.domain ?? domain, notAfter: c?.notAfter, lastError, renewsAt };
    },
    onChange: (cb) => holder.onChange(cb),
    stop() {
      stopped = true;
      cancel?.();
      cancel = undefined;
    },
  };
}
