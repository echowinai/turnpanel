import { readFileSync } from "node:fs";
import { request } from "node:http";
import { ApiError } from "@turnpanel/api";
import {
  ADMIN_COMMANDS,
  ADMIN_KEY_HEADER,
  type AdminLine,
  adminKeyPath,
  adminSocketPath,
} from "@turnpanel/api/admin";
import type { ApiClient } from "./client.js";

/**
 * Commands that run on a node's machine (cli.md §3) and harness setup (§4). The host commands talk to the
 * server's local admin socket through a HostAdmin; nothing else in the CLI knows about the socket.
 */
export interface HostCommand {
  words: string[];
  summary: string;
  group: "host" | "harness";
}

export interface HostIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface HostAdmin {
  /** Runs the command and resolves with its exit code (nothing means 0). */
  run(command: HostCommand, args: string[], io: HostIo): Promise<number | undefined>;
}

export const NOT_AVAILABLE_YET = "Run this on the node as the service account; not available yet.";

/** For commands the admin socket doesn't serve (the service and harness commands), and when no client is wired in. */
export const adminSocketNotAvailable: HostAdmin = {
  async run() {
    throw new ApiError("unavailable", NOT_AVAILABLE_YET);
  },
};

export interface SocketAdminOptions {
  /** The node's data folder, found the way the server finds it (the config module). */
  dataDir: () => string;
  platform?: NodeJS.Platform;
  readKey?: (path: string) => string;
}

/** Talks to the running server over `<data>/node/admin.sock` (or the named pipe on Windows). */
export class SocketAdmin implements HostAdmin {
  constructor(private readonly opts: SocketAdminOptions) {}

  async run(command: HostCommand, args: string[], io: HostIo): Promise<number> {
    const name = command.words.join(" ");
    if (!(ADMIN_COMMANDS as readonly string[]).includes(name)) {
      throw new ApiError(
        "unavailable",
        `This version of TurnPanel's server doesn't have \`turnpanel ${name}\`. Update TurnPanel, then try again.`,
      );
    }
    const dataDir = this.opts.dataDir();
    const platform = this.opts.platform ?? process.platform;
    const socketPath = adminSocketPath(dataDir, platform);
    const keyPath = adminKeyPath(dataDir);
    let key: string;
    try {
      key = (this.opts.readKey ?? ((p) => readFileSync(p, "utf8")))(keyPath).trim();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ApiError(
          "unavailable",
          `TurnPanel doesn't seem to be running on this machine: there is no admin key at ${keyPath}. Start it, or set TURNPANEL_DATA_DIR to the data folder it uses.`,
        );
      }
      throw new ApiError(
        "forbidden",
        `This account can't read ${keyPath}. Host commands run as the account that runs TurnPanel, for example: sudo -u turnpanel turnpanel ${name}`,
      );
    }
    return new Promise<number>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: "/admin/run",
          method: "POST",
          headers: { "content-type": "application/json", [ADMIN_KEY_HEADER]: key },
        },
        (res) => {
          if (res.statusCode !== 200) {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              let message = `The server refused the command (${res.statusCode}).`;
              try {
                message =
                  (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { message?: string }).message ??
                  message;
              } catch {
                // Keep the generic message.
              }
              reject(
                new ApiError(
                  res.statusCode === 401 || res.statusCode === 403 ? "forbidden" : "internal",
                  message,
                ),
              );
            });
            return;
          }
          let code = 1;
          let buffered = "";
          const handle = (line: string): void => {
            if (!line) return;
            const parsed = JSON.parse(line) as AdminLine;
            if (parsed.type === "out") io.stdout(parsed.text);
            else if (parsed.type === "err") io.stderr(parsed.text);
            else code = parsed.code;
          };
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buffered += chunk;
            let at = buffered.indexOf("\n");
            while (at >= 0) {
              handle(buffered.slice(0, at));
              buffered = buffered.slice(at + 1);
              at = buffered.indexOf("\n");
            }
          });
          res.on("end", () => {
            handle(buffered);
            resolve(code);
          });
          res.on("error", reject);
        },
      );
      req.on("error", (e: NodeJS.ErrnoException) => {
        reject(
          e.code === "ENOENT" || e.code === "ECONNREFUSED"
            ? new ApiError(
                "unavailable",
                `TurnPanel isn't answering on ${socketPath}. Check it is running, as the account that owns the data folder.`,
              )
            : new ApiError("unavailable", `Couldn't reach the admin socket ${socketPath}: ${e.message}`),
        );
      });
      req.end(JSON.stringify({ command: name, args }));
    });
  }
}

const host = (words: string, summary: string): HostCommand => ({
  words: words.split(" "),
  summary,
  group: "host",
});
const harness = (words: string, summary: string): HostCommand => ({
  words: words.split(" "),
  summary,
  group: "harness",
});

export const HOST_COMMANDS: HostCommand[] = [
  host("status", "Show the server's version and address, and whether it answers."),
  host("doctor", "Run the health checks and print them."),
  host("setup", "Create the organization owner here and print a link to sign in from any computer."),
  host("setup-link", "Print a fresh one-time setup link while no owner exists."),
  host("signin-link", "Print a one-time link that signs a person in from any computer: signin-link <email>."),
  host("users list", "List the people on this node, for recovery."),
  host("users reset", "Print a password reset link for a person: users reset <email>."),
  host(
    "sessions revoke",
    "End every session of the person linked to a TurnPanel account: sessions revoke --turnpanel-user <userId>.",
  ),
  host(
    "identities unlink",
    "Remove a TurnPanel account's link to its person: identities unlink --turnpanel-user <userId>.",
  ),
  host("secrets rotate-key", "Re-encrypt secrets under a new node key."),
  host("cluster join", "Join this node to a cluster: cluster join <invite>."),
  host("cluster approve", "Approve a node that asked to join: cluster approve <node>."),
  host("cluster leave", "Take this node out of its cluster."),
  host("audit verify", "Check that the audit log has not been changed."),
  host(
    "audit export",
    "Export the audit log: audit export --from <date> --to <date> --format jsonl|ocsf|csv.",
  ),
  host("backup create", "Make an encrypted backup of /data or one space."),
  host(
    "backup restore",
    "Restore a backup: backup restore <file>, or everything from a backup target into an empty data folder: backup restore --target <file.json> --snapshot <id|latest>.",
  ),
  host("backup paths", "Print what a restore point holds and where: backup paths [--json]."),
  host("backups run", "Back up now to a target: backups run --target <id> [--wait] [--json]."),
  host(
    "move start",
    "Start moving this organization to another machine: move start [--transport direct|s3|file] [--target <id>] [--undo-hours <n>] [--json]. Prints the move code.",
  ),
  host(
    "move confirm",
    "Confirm the other machine of a move: move confirm <moveId> <the six words it shows> [--json].",
  ),
  host(
    "move status",
    "A move's state and progress, or every move: move status [<moveId>] [--json] [--follow].",
  ),
  host(
    "move switch",
    "Switch to the other machine now or at a time: move switch <moveId> [--at <ISO time>] [--json].",
  ),
  host("move cancel", "Cancel a move before the switch: move cancel <moveId> [--json]."),
  host("move undo", "Undo a move after the switch: move undo <moveId> [--target-off] [--json]."),
  host("move finish", "End a move's undo window now: move finish <moveId> [--json]."),
  host(
    "move cleanup",
    "Delete what a finished move left on this machine: move cleanup <moveId> --confirm-name <organization name>.",
  ),
  host(
    "move address-done",
    "Say the address of a switching move now points at the other machine: move address-done <moveId>.",
  ),
  host("move export", "Write a file move's file: move export <moveId> --out <path>."),
  host(
    "move receive",
    "On a fresh machine, receive a move: move receive --code <code> [--file <path>] [--follow] [--json].",
  ),
  host(
    "move plan",
    "What would move and its size, and anything that stops a move: move plan [--transport <t>] [--json].",
  ),
  host("move target-status", "This machine as a move's target: move target-status [--json]."),
  host(
    "move owner-link",
    "After a move arrives here: a one-time sign-in link for the organization's owner: move owner-link [--json].",
  ),
  host("logs", "Show the node's local logs: logs [--space <id>] [--follow]."),
  host("report", 'Build a "Report a problem" bundle.'),
  host("account connect", "Connect this node to a TurnPanel account."),
  host("account disconnect", "Disconnect this node from its TurnPanel account."),
  host("service install", "Install the background service."),
  host("service uninstall", "Remove the background service."),
  host("service start", "Start the background service."),
  host("service stop", "Stop the background service."),
  harness("connect", "Add TurnPanel's MCP server to a harness: connect <harness>."),
  harness("disconnect", "Remove TurnPanel's MCP server from a harness: disconnect <harness>."),
];

/** `turnpanel status`: asks the server's health route and prints its version and address. */
export async function runStatus(client: ApiClient): Promise<{ url: string; ok: boolean; version?: string }> {
  const body = (await client.request("GET", "/api/v1/health")) as { ok?: boolean; version?: unknown } | null;
  const version = typeof body?.version === "string" ? body.version : undefined;
  return { url: client.url, ok: body?.ok !== false, ...(version ? { version } : {}) };
}
