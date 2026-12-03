import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { endpoint, githubCliEnvironment, type ServerConfig } from "@turnpanel/config";
import type { PersonSecrets } from "../secrets/person-secrets.js";

export interface GithubCliCredential {
  hosts: string;
  config: string;
}
/** Retains the refresh path for accounts connected through gh before native device sign-in. */
export class GithubCli {
  private readonly refreshing = new Map<string, Promise<string>>();
  private readonly children = new Set<ChildProcessWithoutNullStreams>();
  constructor(
    private readonly config: ServerConfig,
    private readonly secrets: PersonSecrets,
  ) {}

  private availability: { key: string; at: number; result: Promise<boolean> } | undefined;
  available(): Promise<boolean> {
    if (!this.enabled()) return Promise.resolve(false);
    const key = `${this.config.values.githubBinary ?? "gh"}/${this.host()}`;
    if (this.availability?.key === key && Date.now() - this.availability.at < 30_000)
      return this.availability.result;
    const result = new Promise<boolean>((resolve) => {
      try {
        const child = this.launch(["--version"], tmpdir());
        child.stdin.end();
        child.stdout.resume();
        child.stderr.resume();
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(false);
        }, 3000);
        child.once("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
      } catch {
        resolve(false);
      }
    });
    this.availability = { key, at: Date.now(), result };
    return result;
  }
  enabled(): boolean {
    return !("off" in endpoint("githubOAuth", this.config));
  }
  private allowed(): void {
    if ("off" in endpoint("githubOAuth", this.config))
      throw new ApiError("unavailable_in_air_gap", "GitHub sign-in is switched off.");
  }
  host(): string {
    this.allowed();
    const address = endpoint("githubOAuth", this.config);
    if ("off" in address) throw new ApiError("unavailable", "GitHub is unavailable.");
    return new URL(address.url).host;
  }
  async directory(credential?: GithubCliCredential): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "turnpanel-github-"));
    try {
      await chmod(directory, 0o700);
      if (credential) {
        await writeFile(join(directory, "hosts.yml"), credential.hosts, { mode: 0o600 });
        await writeFile(join(directory, "config.yml"), credential.config, { mode: 0o600 });
      }
      return directory;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  async read(directory: string): Promise<GithubCliCredential> {
    const hosts = await readFile(join(directory, "hosts.yml"), "utf8");
    const config = await readFile(join(directory, "config.yml"), "utf8").catch(() => "");
    if (hosts.length > 1_000_000 || config.length > 1_000_000)
      throw new ApiError("unavailable", "GitHub CLI returned an invalid credential file.");
    return { hosts, config };
  }
  launch(args: string[], directory: string) {
    this.allowed();
    const child = spawn(this.config.values.githubBinary ?? "gh", args, {
      cwd: directory,
      env: githubCliEnvironment(directory),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.children.add(child);
    child.once("close", () => this.children.delete(child));
    return child;
  }
  async token(directory: string): Promise<string> {
    const child = this.launch(["auth", "token", "--hostname", this.host()], directory);
    child.stdin.end();
    let output = "";
    child.stdout.on("data", (bytes) => {
      if (output.length < 8192) output += String(bytes);
    });
    child.stderr.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", () =>
          reject(new ApiError("unavailable", "GitHub CLI could not start. Install gh on this server.")),
        );
        child.once("close", resolve);
      });
      const token = output.trim();
      if (code !== 0 || !token || token.length > 4096 || /\s/.test(token))
        throw new ApiError(
          "unauthenticated",
          "GitHub CLI could not refresh this account. Reconnect it in Integrations.",
        );
      return token;
    } finally {
      clearTimeout(timer);
    }
  }
  store(personId: string, githubId: number, credential: GithubCliCredential): string {
    return this.secrets.put({
      personId,
      name: `github.cli.${this.host()}.${githubId}`,
      value: JSON.stringify(credential),
      binding: { mode: "broker" },
    }).row.id;
  }
  /** Reads a fresh token from gh each time, keeping its complete refresh state encrypted between invocations. */
  refresh(personId: string, secretId: string): Promise<string> {
    const key = `${personId}/${secretId}`;
    const existing = this.refreshing.get(key);
    if (existing) return existing;
    const promise = this.refreshOnce(personId, secretId).finally(() => {
      this.refreshing.delete(key);
    });
    this.refreshing.set(key, promise);
    return promise;
  }
  private async refreshOnce(personId: string, secretId: string): Promise<string> {
    this.allowed();
    const row = this.secrets.get(secretId);
    if (
      !row ||
      row.personId !== personId ||
      !row.name.startsWith("github.cli.") ||
      row.binding.mode !== "broker"
    )
      throw new ApiError("unauthenticated", "Reconnect this GitHub account in Integrations.");
    const original = this.secrets.reveal(secretId);
    const credential = JSON.parse(original) as GithubCliCredential;
    const directory = await this.directory(credential);
    try {
      const token = await this.token(directory);
      const updated = JSON.stringify(await this.read(directory));
      this.allowed();
      const after = this.secrets.get(secretId);
      // Removing or reconnecting an account during a refresh must never resurrect old credentials.
      if (!after || this.secrets.reveal(secretId) !== original)
        throw new ApiError("conflict", "The GitHub connection changed. Retry the command.");
      this.secrets.put({
        personId,
        name: row.name,
        value: updated,
        binding: { mode: "broker" },
      });
      this.secrets.touch(secretId);
      return token;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  async close(): Promise<void> {
    for (const child of this.children) child.kill("SIGKILL");
    await Promise.allSettled(this.refreshing.values());
  }
  remove(personId: string, secretId: string): void {
    const row = this.secrets.get(secretId);
    if (row?.personId === personId && row.name.startsWith("github.cli.")) this.secrets.delete(secretId);
  }
}
