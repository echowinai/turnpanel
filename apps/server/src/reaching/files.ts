import { type FSWatcher, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { watchPath } from "../storage/watch-path.js";
import { CertificateError, CertificateHolder, loadCertificate } from "./certificate.js";
import type { TlsMode, TlsProvider, TlsStatus } from "./tls.js";

export interface FilesProviderOptions {
  certFile: string | undefined;
  keyFile: string | undefined;
  onFailure?: (error: Error, mode: TlsMode) => void;
  /** How long to wait after the last file event before reloading; renewal tools write the two files one after the other. */
  debounceMs?: number;
  now?: () => Date;
}

/** Serves a certificate chain and key the admin provides, and picks up replacements without a restart. */
export function createFilesProvider(opts: FilesProviderOptions): TlsProvider {
  const holder = new CertificateHolder();
  const now = opts.now ?? (() => new Date());
  const debounceMs = opts.debounceMs ?? 500;
  let lastError: string | undefined;
  let watchers: FSWatcher[] = [];
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  async function load(): Promise<void> {
    const { certFile, keyFile } = opts;
    if (!certFile || !keyFile) {
      throw new CertificateError(
        "HTTPS mode is files but the certificate or key path is not set. Set https_cert_file and https_key_file.",
      );
    }
    let certPem: string;
    let keyPem: string;
    try {
      [certPem, keyPem] = await Promise.all([readFile(certFile, "utf8"), readFile(keyFile, "utf8")]);
    } catch (err) {
      throw new CertificateError(
        `Couldn't read the certificate files (${(err as Error).message}). Check the paths and that TurnPanel may read them.`,
      );
    }
    holder.set(loadCertificate(certPem, keyPem, now()));
    lastError = undefined;
  }

  async function reload(): Promise<void> {
    try {
      await load();
    } catch (err) {
      // Keep serving the previous certificate: a half-written pair must not take HTTPS down.
      lastError = (err as Error).message;
      opts.onFailure?.(err as Error, "files");
    }
  }

  function changed(): void {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void reload(), debounceMs);
    timer.unref();
  }

  return {
    mode: "files",
    async start() {
      await load();
      // Watch the folders, not the files: tools replace certificates by renaming, which a file watch loses.
      const names = new Set([basename(opts.certFile as string), basename(opts.keyFile as string)]);
      const dirs = new Set([dirname(opts.certFile as string), dirname(opts.keyFile as string)]);
      for (const dir of dirs) {
        const w = watch(watchPath(dir), (_event, name) => {
          if (name === null || names.has(String(name))) changed();
        });
        w.on("error", () => {});
        watchers.push(w);
      }
    },
    secureContext: () => holder.current?.context,
    status(): TlsStatus {
      const c = holder.current;
      return { mode: "files", domain: c?.domain, notAfter: c?.notAfter, lastError };
    },
    onChange: (cb) => holder.onChange(cb),
    stop() {
      stopped = true;
      clearTimeout(timer);
      for (const w of watchers) w.close();
      watchers = [];
    },
  };
}
