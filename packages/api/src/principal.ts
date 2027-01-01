import type { KeyScope, WorkspaceRole } from "./roles.js";

export const CALLER_KINDS = ["session", "key", "job", "run", "app"] as const;
export type CallerKind = (typeof CALLER_KINDS)[number];

/**
 * What every credential resolves to (api.md §3). The broker decides every call
 * from this and the tool's access class, never from the network address.
 */
export interface Principal {
  /**
   * `director` is an organization admin's Director (director.md): its person, with `spaces: "all"`. It has no
   * exposure entry of its own; `reachableByDirector` and the tool's `director` rule decide what it may call.
   */
  caller: CallerKind | "director" | "node" | "system";
  /** The person behind the credential. Absent only for node and system callers. */
  personId?: string;
  workspaceRole?: WorkspaceRole;
  /** Spaces the credential is limited to; `"all"` means whatever the person may reach. */
  spaces: string[] | "all";
  /** For API keys; job, run and app tokens carry their own limits. */
  scope?: KeyScope;
  keyId?: string;
  jobId?: string;
  /** A Director principal's own Director space: the space its calls imply when they name none (director.md §3). */
  directorSpaceId?: string;
  runId?: string;
  /** Internal space-to-space delegation, restricted to one approved tool. */
  spaceGrant?: { id: string; tool?: string };
  appId?: string;
  /** The running service through which a member delegated this call. */
  service?: { id: string; launchId: string };
  /** For a session: the session's id, so ending the session can end what it opened, such as the stream. */
  sessionId?: string;
  /** Where the request arrived, decided by the listener (reaching.md §1). */
  origin: "local" | "lan" | "outside" | "internal";
  ip?: string;
  userAgent?: string;
  via?: "cli";
}

/** Role checks for operations the person can also delegate to their current Director. */
export function isPersonalCaller(p: Principal): boolean {
  return Boolean(p.personId && !p.service && (p.caller === "session" || p.caller === "director"));
}
