import { posix } from "node:path";

const join = posix.join;

/**
 * `turnpanel service install|uninstall|start|stop` (cli.md §3): the background service that runs the server on
 * Linux, which is systemd (the units install.sh writes). The desktop app has none (distribution.md §3).
 * Everything outside this file is injected, so tests never run a real command.
 */
export type ServiceAction = "install" | "uninstall" | "start" | "stop";

export interface ServiceDeps {
  platform: NodeJS.Platform;
  isRoot: boolean;
  run(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  exists(path: string): boolean;
  stdout(text: string): void;
  stderr(text: string): void;
  home: string;
}

const SYSTEM_UNIT = "/etc/systemd/system/turnpanel.service";
const SYSTEM_WEB_UNIT = "/etc/systemd/system/turnpanel-web.service";

const DONE: Record<ServiceAction, string> = {
  install: "Installed TurnPanel's background service.",
  uninstall: "Removed TurnPanel's background service.",
  start: "Started TurnPanel's background service.",
  stop: "Stopped TurnPanel's background service.",
};

export async function runService(action: ServiceAction, deps: ServiceDeps): Promise<number> {
  if (deps.platform === "linux") return linux(action, deps);
  return fail(
    deps,
    "TurnPanel's background service is for Linux servers. The desktop app runs its server only while it is open.",
  );
}

function fail(deps: ServiceDeps, message: string): number {
  deps.stderr(`${message}\n`);
  return 1;
}

function done(deps: ServiceDeps, message: string): number {
  deps.stdout(`${message}\n`);
  return 0;
}

/** Runs the steps in order and stops at the first one that fails, reporting what it said. */
async function steps(deps: ServiceDeps, list: [string, string[]][]): Promise<string | undefined> {
  for (const [command, args] of list) {
    const r = await deps.run(command, args);
    if (r.code !== 0) {
      const said = (r.stderr || r.stdout).trim();
      return `\`${[command, ...args].join(" ")}\` failed (exit ${r.code})${said ? `: ${said}` : "."}`;
    }
  }
  return undefined;
}

async function linux(action: ServiceAction, deps: ServiceDeps): Promise<number> {
  const userUnit = join(deps.home, ".config", "systemd", "user", "turnpanel.service");
  const system = deps.exists(SYSTEM_UNIT);
  const user = !system && deps.exists(userUnit);
  if (!system && !user) {
    return fail(
      deps,
      action === "install"
        ? "There is no TurnPanel service unit on this machine. Run install.sh from the TurnPanel download (--system for the whole machine, --user for one person); see docs/self-hosting.md."
        : "No TurnPanel background service is installed on this machine.",
    );
  }
  if (system && !deps.isRoot) {
    return fail(
      deps,
      `Changing the system service needs root. Run it with sudo: sudo turnpanel service ${action}`,
    );
  }
  const ctl = (...args: string[]): [string, string[]] => ["systemctl", user ? ["--user", ...args] : args];
  const units = ["turnpanel.service"];
  if (system && deps.exists(SYSTEM_WEB_UNIT)) units.push("turnpanel-web.service");
  const files = system ? [SYSTEM_UNIT, SYSTEM_WEB_UNIT] : [userUnit];

  let problem: string | undefined;
  switch (action) {
    case "start":
    case "stop":
      problem = await steps(deps, [ctl(action, ...units)]);
      break;
    case "install":
      problem = await steps(deps, [ctl("enable", "--now", ...units)]);
      break;
    case "uninstall": {
      problem = await steps(deps, [ctl("disable", "--now", ...units)]);
      if (problem) break;
      // The only file access injected is exists(), so the unit files go through rm.
      problem = await steps(deps, [["rm", ["-f", ...files]], ctl("daemon-reload")]);
      break;
    }
  }
  if (problem) return fail(deps, problem);
  if (action === "uninstall") {
    deps.stdout(`${DONE.uninstall}\n`);
    deps.stdout(
      system
        ? "The program in /opt/turnpanel and the data in /var/lib/turnpanel and /etc/turnpanel are kept. `install.sh --uninstall --system` removes the program.\n"
        : "The program and your data are kept. `install.sh --uninstall --user` removes the program.\n",
    );
    return 0;
  }
  if (action === "stop" || action === "start") {
    deps.stdout(`${DONE[action]}\n`);
    if (action === "stop")
      deps.stdout("Spaces that are running keep running; they start again with the server.\n");
    return 0;
  }
  return done(deps, DONE[action]);
}
