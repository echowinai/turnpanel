import { posix } from "node:path";
import { LINK_SKILLS_SCRIPT, type SkillsLink } from "../harnesses/skills-link.js";
import type { HarnessProcess, ProcessLauncher } from "../harnesses/types.js";
import type { AsGuestUser } from "./guest-users.js";
import type { GuestAgentClient, GuestProcess, HarnessInstallRecipe } from "./types.js";

async function* nothing(): AsyncIterable<Uint8Array> {}

/** Starts harness processes inside a space VM through its guest agent (guest-agent.md §3). */
export class GuestLauncher implements ProcessLauncher {
  constructor(
    private readonly agent: () => GuestAgentClient,
    /** Runs a call as a Linux user once it exists in the VM (`GuestUsers`, shared with terminals and files). */
    private readonly as: AsGuestUser,
  ) {}

  private wrap(agent: GuestAgentClient, proc: GuestProcess): HarnessProcess {
    return {
      write: (data) => agent.input(proc.procId, data),
      closeStdin: () => agent.input(proc.procId, "", { eof: true }),
      stdout: proc.output,
      stderr: proc.errors ?? nothing(),
      signal: (sig) => agent.signal(proc.procId, sig),
      // A process lost with its connection (the VM restarted, or the agent never came back) is reported as an
      // exit without a code, so the job service treats it like a crash. A brief drop is reattached underneath.
      exited: proc.exited.then((e) => e ?? { code: null, signal: "connection_lost" }),
      pid: proc.pid,
      procId: proc.procId,
    };
  }

  /** Processes still running in the VM with this label prefix, a previous server's included (guest-agent.md §5). */
  async running(
    labelPrefix: string,
  ): Promise<{ procId: string; label: string; pid: number; startedAt: string }[]> {
    return (await this.agent().listProcesses())
      .filter((p) => !p.exited && (p.label ?? "").startsWith(labelPrefix))
      .map((p) => ({ procId: p.procId, label: p.label ?? "", pid: p.pid, startedAt: p.startedAt }));
  }

  /** Takes a running process's output over from where it was last taken (`proc.attach`). */
  async attach(procId: string): Promise<HarnessProcess> {
    const agent = this.agent();
    return this.wrap(agent, await agent.attach(procId, 0, 0));
  }

  async endJobProcesses(jobId: string): Promise<void> {
    const agent = this.agent();
    let procs = (await agent.listProcesses()).filter((p) => p.jobId === jobId && !p.exited);
    // Only what was running when this began: a harness the job starts meanwhile is not a leftover.
    const ids = new Set(procs.map((p) => p.procId));
    const left = async () => (await agent.listProcesses()).filter((p) => ids.has(p.procId) && !p.exited);
    for (const p of procs) await agent.signal(p.procId, "SIGTERM").catch(() => {});
    // A harness gets the same few seconds a stop gives it, then is killed.
    for (let i = 0; i < 25 && procs.length > 0; i++) {
      await new Promise((r) => setTimeout(r, 200));
      procs = await left();
    }
    for (const p of procs) await agent.signal(p.procId, "SIGKILL").catch(() => {});
  }

  /** The agent runs only its own install recipes as root; nothing here can name a command. */
  async installHarness(recipe: HarnessInstallRecipe): Promise<HarnessProcess> {
    const agent = this.agent();
    return this.wrap(agent, await agent.installHarness(recipe));
  }

  async start(opts: {
    user: string;
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    label: string;
    jobId?: string;
    pty?: { cols: number; rows: number };
    killGroupOnExit?: boolean;
  }): Promise<HarnessProcess> {
    const agent = this.agent();
    const proc = await this.as(agent, opts.user, () =>
      agent.startProcess({
        user: opts.user,
        argv: opts.argv,
        cwd: opts.cwd,
        env: opts.pty ? { TERM: "xterm-256color", ...opts.env } : opts.env,
        label: opts.label,
        ...(opts.jobId ? { jobId: opts.jobId } : {}),
        ...(opts.pty ? { pty: opts.pty } : {}),
        // Agents without the capability ignore it; their services' signals still reach the whole group.
        ...(opts.killGroupOnExit ? { killGroupOnExit: true } : {}),
      }),
    );
    return this.wrap(agent, proc);
  }

  async readFile(opts: { user: string; path: string }): Promise<Uint8Array | undefined> {
    const agent = this.agent();
    try {
      return await this.as(agent, opts.user, () =>
        agent.fs.readFile(opts.user, opts.path, { maxBytes: 1024 * 1024 }),
      );
    } catch (err) {
      if ((err as { code?: string }).code === "not_found") return undefined;
      throw err;
    }
  }

  async removeFile(opts: { user: string; path: string }): Promise<void> {
    const agent = this.agent();
    await this.as(agent, opts.user, () => agent.fs.delete(opts.user, opts.path)).catch(
      (err: { code?: string }) => {
        if (err.code !== "not_found") throw err;
      },
    );
  }

  /** The guest agent has no call for links, so a short shell script makes it, as the user. */
  async linkSkills(opts: SkillsLink): Promise<string[]> {
    const agent = this.agent();
    const proc = this.wrap(
      agent,
      await this.as(agent, opts.user, () =>
        agent.startProcess({
          user: opts.user,
          argv: ["/bin/sh", "-c", LINK_SKILLS_SCRIPT, "sh", opts.target, opts.link],
          cwd: "/",
          env: {},
          label: "link skills",
        }),
      ),
    );
    const decoder = new TextDecoder();
    let out = "";
    let err = "";
    await Promise.all([
      (async () => {
        for await (const chunk of proc.stdout) out += decoder.decode(chunk, { stream: true });
      })(),
      (async () => {
        for await (const chunk of proc.stderr) err += decoder.decode(chunk, { stream: true });
      })(),
    ]);
    const exit = await proc.exited;
    if (exit.code !== 0)
      throw new Error(`Couldn't link the space's skills: ${err.trim() || `exit ${exit.code}`}`);
    return out.split("\n").filter(Boolean);
  }

  async writeFile(opts: {
    user: string;
    path: string;
    bytes: Uint8Array;
    mode: number;
    removeWithJob?: string;
  }): Promise<void> {
    const agent = this.agent();
    const { removeWithJob } = opts;
    if (!removeWithJob) {
      await this.as(agent, opts.user, () =>
        agent.fs.write(opts.user, opts.path, opts.bytes, { mode: opts.mode, makeDirs: true }),
      );
      return;
    }
    const writeSecret = () =>
      agent.fs.writeSecret({
        user: opts.user,
        path: opts.path,
        bytes: opts.bytes,
        mode: opts.mode,
        removeWith: { jobId: removeWithJob },
      });
    // `fs.writeSecret` makes no folders, so create missing parent folders as the job user.
    await this.as(agent, opts.user, async () => {
      try {
        await writeSecret();
      } catch (err) {
        if ((err as { code?: string }).code !== "not_found") throw err;
        await this.makeFolders(agent, opts.user, posix.dirname(opts.path));
        await writeSecret();
      }
    });
  }

  /** Makes a folder and any missing above it, as the user; ones that exist already are left alone. */
  private async makeFolders(agent: GuestAgentClient, user: string, folder: string): Promise<void> {
    const parts = folder.split("/").filter(Boolean);
    // Guests can address a user's home, but the host mapper does not expose /home itself.
    const first = parts[0] === "home" ? 2 : 1;
    for (let i = first; i <= parts.length; i++) {
      await agent.fs.mkdir(user, `/${parts.slice(0, i).join("/")}`).catch((err: { code?: string }) => {
        if (err.code !== "invalid_input") throw err;
      });
    }
  }
}
