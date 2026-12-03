import { createHash } from "node:crypto";
import { join } from "node:path";

/**
 * The local admin socket's contract (docs/specs/cli.md section 3): how to find it, what a request
 * and the streamed answer look like. The server serves it and the `turnpanel` CLI calls it, so both
 * import this one file. It is a Node-only entry (`@turnpanel/api/admin`), not part of the browser bundle.
 *
 * Transport: HTTP over a Unix socket in `<data>/node/admin.sock` (a named pipe on Windows). A request is
 * `POST /admin/run` with `{ command, args }` and the node's admin key in `x-turnpanel-admin-key`; the
 * answer is newline-delimited JSON lines (`AdminLine`), so a long command can print as it goes.
 */

export const ADMIN_KEY_HEADER = "x-turnpanel-admin-key";

/** The host commands the socket serves; the words are the CLI's. */
export const ADMIN_COMMANDS = [
  "status",
  "doctor",
  "setup",
  "setup-link",
  "signin-link",
  "users list",
  "users reset",
  "secrets rotate-key",
  "cluster join",
  "cluster approve",
  "cluster leave",
  "audit verify",
  "audit export",
  "backup create",
  "backup restore",
  "backup paths",
  "backups run",
  "logs",
  "report",
  "account connect",
  "account disconnect",
  "sessions revoke",
  "identities unlink",
  // Moving to another machine (migration.md section 10). Missing until 2026-11-13, so the machine's admin socket
  // answered every `turnpanel move ...` as "this server doesn't have it".
  "move start",
  "move confirm",
  "move status",
  "move switch",
  "move cancel",
  "move undo",
  "move finish",
  "move cleanup",
  "move address-done",
  "move export",
  "move receive",
  "move plan",
  "move target-status",
  "move owner-link",
] as const;
export type AdminCommand = (typeof ADMIN_COMMANDS)[number];

export interface AdminRequest {
  /** The command's words joined by one space, e.g. `cluster join`. */
  command: string;
  args: string[];
}

export type AdminLine =
  | { type: "out"; text: string }
  | { type: "err"; text: string }
  | { type: "exit"; code: number };

/** Where a node's admin socket is. A pipe's name carries a hash of the data folder so two nodes on one machine don't clash. */
export function adminSocketPath(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const id = createHash("sha256").update(dataDir.toLowerCase()).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\turnpanel-admin-${id}`;
  }
  return join(dataDir, "node", "admin.sock");
}

/** The file beside the socket that holds the admin key (readable only by the service account). */
export function adminKeyPath(dataDir: string): string {
  return join(dataDir, "node", "admin.key");
}
