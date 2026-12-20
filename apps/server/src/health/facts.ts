import { X509Certificate } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, statfsSync, statSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { SpaceVmStatus } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { VerificationStatus } from "../audit/verification.js";
import { CHAIN_CACHE_MS, type HealthFacts } from "./checks.js";

/** What the server tells the health module about itself. Each part is a function so tests can stand in for the real thing. */
export interface HealthSources {
  config: ServerConfig;
  dataDir: string;
  platform?: NodeJS.Platform;
  clock?(): Date;
  /** Where the node secret key came from, as `loadNodeSecretKey` reported. */
  secretKeySource(): "key-file" | "credentials-directory" | "keychain" | undefined;
  audit: {
    /** The audit log's folder for this node. */
    dir: string;
    /** Verifies every chain and seal on disk (audit.md §5). */
    verify(): Promise<unknown>;
    refresh(): Promise<unknown>;
    status(): VerificationStatus;
  };
  /** This node's clock minus the primary's, in milliseconds; undefined on a single node. */
  clockOffsetMs?(): Promise<number | undefined> | number | undefined;
  /** The expiry of the certificate the direct listener serves, when it isn't a plain file the module can read. */
  certificateExpiry?(): Promise<Date | undefined> | Date | undefined;
  vmCapability(): { available: boolean; reason: string };
  spaces(): { id: string; name: string; status: SpaceVmStatus; stoppedOnPurpose?: boolean }[];
  modelEngine?():
    | Promise<{ expected: boolean; running: boolean; detail?: string }>
    | { expected: boolean; running: boolean; detail?: string };
  /** The TurnPanel add-on's state on this node (addon.md). */
  addon?(): NonNullable<HealthFacts["addon"]>;
  /** TurnPanel's mail bridge, when `mail_transport` is turnpanel; null otherwise (notifications/mail.ts). */
  mailBridge?(): HealthFacts["mailBridge"];
  /** What the organization's `sign_in_methods` come to right now (identity.md section 3). */
  signIn?(): HealthFacts["signIn"];
  /** Backups (backups.md section 6). */
  backups?(): HealthFacts["backups"];
  /** Opens a connection to check a mail server answers. Defaults to a plain TCP connect. */
  probeTcp?(host: string, port: number, timeoutMs: number): Promise<{ ok: boolean; error?: string }>;
}

export function tcpProbe(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (result: { ok: boolean; error?: string }) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done({ ok: false, error: "timed out" }));
    socket.once("connect", () => done({ ok: true }));
    socket.once("error", (err) =>
      done({ ok: false, error: (err as NodeJS.ErrnoException).code ?? err.message }),
    );
  });
}

/** Gathers the facts the checks need. Cheap parts run every time; verifying the audit chain is cached. */
export class FactCollector {
  private attempted: number | undefined;

  constructor(private readonly src: HealthSources) {}

  private now(): Date {
    return this.src.clock?.() ?? new Date();
  }

  private async chainResult(force: boolean): Promise<HealthFacts["audit"]["chain"]> {
    const audit = this.src.audit;
    const now = this.now().getTime();
    const prior = audit.status();
    const age = now - Math.max(this.attempted ?? 0, prior.completedAt ?? 0);
    if (force) {
      this.attempted = now;
      await audit.verify().catch(() => undefined);
    } else if (
      !prior.running &&
      ((!this.attempted && !prior.completedAt) || age >= CHAIN_CACHE_MS || age < 0)
    ) {
      this.attempted = now;
      void audit.refresh().catch(() => undefined);
    }
    return audit.status();
  }

  private canAccess(path: string, mode: number): boolean {
    try {
      accessSync(path, mode);
      return true;
    } catch {
      return false;
    }
  }

  private certificate():
    | { expiresAt: Date | null; problem: string | undefined }
    | Promise<{ expiresAt: Date | null; problem: string | undefined }> {
    const v = this.src.config.values;
    if (v.httpsMode === "files" && v.httpsCertFile) {
      try {
        const cert = new X509Certificate(readFileSync(v.httpsCertFile));
        return { expiresAt: new Date(cert.validTo), problem: undefined };
      } catch (err) {
        return {
          expiresAt: null,
          problem: `The certificate file ${v.httpsCertFile} couldn't be read (${(err as Error).message}).`,
        };
      }
    }
    return Promise.resolve(this.src.certificateExpiry?.()).then((d) => ({
      expiresAt: d ?? null,
      problem: d ? undefined : "The listener hasn't reported a certificate yet.",
    }));
  }

  async collect(opts: { verifyAudit?: boolean } = {}): Promise<HealthFacts> {
    const v = this.src.config.values;
    const platform = this.src.platform ?? process.platform;
    const dir = this.src.dataDir;

    let disk: HealthFacts["disk"] = null;
    try {
      const s = statfsSync(dir);
      disk = {
        freeBytes: Number(s.bavail) * Number(s.bsize),
        totalBytes: Number(s.blocks) * Number(s.bsize),
      };
    } catch {
      // Reported as unknown by the check.
    }

    const exists = existsSync(dir);
    const dataFolder: HealthFacts["dataFolder"] = {
      exists,
      readable: exists && this.canAccess(dir, constants.R_OK),
      writable: exists && this.canAccess(dir, constants.W_OK),
      mode: exists && platform !== "win32" ? statSync(dir).mode : undefined,
    };

    const source = this.src.secretKeySource();
    let fileTooOpen: string | undefined;
    if (source === "key-file" && v.secretKeyFile && platform !== "win32") {
      try {
        if ((statSync(v.secretKeyFile).mode & 0o077) !== 0) fileTooOpen = v.secretKeyFile;
      } catch {
        // The loader already refused an unreadable key file.
      }
    }

    let offset: number | null = null;
    try {
      offset = (await this.src.clockOffsetMs?.()) ?? null;
    } catch {
      offset = null;
    }

    const cert = await this.certificate();

    const smtpHost = v.smtpHost;
    const smtpPort = v.smtpPort ?? 587;
    let smtp: HealthFacts["smtp"] = {
      configured: false,
      host: undefined,
      port: undefined,
      reachable: null,
      error: undefined,
    };
    // With TurnPanel's mail bridge the SMTP server isn't used, so it isn't probed.
    const mailBridge = this.src.mailBridge?.() ?? null;
    if (smtpHost && !mailBridge) {
      const probe = await (this.src.probeTcp ?? tcpProbe)(smtpHost, smtpPort, 5000).catch((e: Error) => ({
        ok: false,
        error: e.message,
      }));
      smtp = { configured: true, host: smtpHost, port: smtpPort, reachable: probe.ok, error: probe.error };
    }

    let engine: HealthFacts["modelEngine"] = null;
    try {
      const e = await this.src.modelEngine?.();
      engine = e ? { expected: e.expected, running: e.running, detail: e.detail } : null;
    } catch (err) {
      engine = { expected: true, running: false, detail: (err as Error).message };
    }

    const chain = await this.chainResult(opts.verifyAudit === true);
    return {
      now: this.now(),
      platform,
      dataDir: dir,
      disk,
      dataFolder,
      secretKey: { source, fileTooOpen },
      audit: {
        writable: existsSync(this.src.audit.dir)
          ? this.canAccess(this.src.audit.dir, constants.W_OK)
          : this.canAccess(join(dir), constants.W_OK),
        chain,
      },
      clock: { offsetMs: offset },
      certificate: { mode: v.httpsMode ?? "off", expiresAt: cert.expiresAt, problem: cert.problem },
      vm: this.src.vmCapability(),
      spaces: this.src.spaces().map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        stoppedOnPurpose: s.stoppedOnPurpose ?? false,
      })),
      modelEngine: engine,
      smtp,
      mailBridge,
      signIn: this.src.signIn?.() ?? null,
      backups: this.src.backups?.() ?? null,
      addon: this.src.addon?.() ?? null,
      airGap: v.airGap === true,
    };
  }
}
