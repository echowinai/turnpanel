import type { CliEnvironment } from "@turnpanel/config";
import type { FetchLike } from "./client.js";
import type { CommandRunner } from "./credentials.js";
import type { HostAdmin } from "./host.js";
import type { ServiceDeps } from "./service.js";

/** Everything outside the process that the CLI touches, so tests can replace each piece. */
export interface Deps {
  /** Leave out to read the process environment (only @turnpanel/config does that). */
  env?: Record<string, string | undefined>;
  fetch: FetchLike;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  isTTY: boolean;
  run: CommandRunner;
  platform: NodeJS.Platform;
  sleep: (ms: number) => Promise<void>;
  /** Asks a question on the terminal and resolves with the answer; `secret` doesn't echo it. Leave out off a terminal. */
  ask?: (question: string, opts?: { secret?: boolean }) => Promise<string>;
  /** What `turnpanel service` drives: this machine's service manager. Leave out where there is none to drive. */
  service?: ServiceDeps;
  /** Resolves when the person asks a long-running command to stop (Ctrl+C). Leave out to run until killed. */
  interrupted?: () => Promise<void>;
  /** The local admin socket client for host commands; the default says "not available yet". */
  admin?: HostAdmin;
  /**
   * Runs `turnpanel-server <args>` on this machine and resolves with its exit code, for what happens before the
   * server starts (`backup restore --target`, backups.md section 7.4). Leave out where the server isn't installed.
   */
  localServer?: (args: string[]) => Promise<number>;
}

export interface Ctx {
  deps: Deps;
  env: CliEnvironment;
  version: string;
  /** Colour only on a terminal, and never when NO_COLOR is set. */
  color: boolean;
}
