import {
  type AccessClass,
  type AnyTool,
  ApiError,
  type ErrorCode,
  isPersonalCaller,
  isWorkspaceAdmin,
  type KeyScope,
  type Principal,
  reachableByDirector,
  runsOnHost,
  type SpaceKind,
  type SpaceRole,
} from "@turnpanel/api";
import { has } from "@turnpanel/edition";
import type { AccessFacts } from "./access.js";

export type Decision =
  | { allowed: true; access: AccessClass }
  | { allowed: false; code: ErrorCode; reason: string; message: string };

const SCOPE_RANK: Record<KeyScope, number> = { read: 1, act: 2, manage: 3 };

/** The key scope a call needs for each access class (api.md §3). */
const SCOPE_NEEDED: Record<AccessClass, number> = {
  read: 1,
  auditor: 1,
  act: 2,
  manage: 3,
  space_admin: 3,
  workspace_admin: 3,
  self: 1,
};

/** What each space role may do (data-schemas.md §2, "Space roles"). */
const SPACE_ROLE_ALLOWS: Record<SpaceRole, ReadonlySet<AccessClass>> = {
  viewer: new Set(["read"]),
  member: new Set(["read", "act", "manage"]),
  admin: new Set(["read", "act", "manage", "space_admin"]),
};

export type AppNarrowing = (
  principal: Principal,
  spaceId: string | undefined,
  tool: AnyTool,
  input: unknown,
) => { allowed: true } | { allowed: false; message: string };

function deny(code: ErrorCode, reason: string, message: string): Decision {
  return { allowed: false, code, reason, message };
}

/**
 * The one component that decides whether a caller may do something
 * (docs/specs/README.md, "Broker"). It looks only at the principal, the tool
 * and the target space, never at the network address.
 */
export class Broker {
  publicRead?: (person: string, space: string, job: string, url: string) => unknown;
  private appNarrowing: AppNarrowing | undefined;

  constructor(
    private readonly facts: AccessFacts,
    private readonly confirmsDeletedSpace?: (personId: string, spaceId: string, input: unknown) => boolean,
  ) {}

  /**
   * Lets the apps module narrow the rights of the app's caller to the installed app's grants, whether
   * the call comes through the bridge or from a tool program.
   */
  narrowApps(narrowing: AppNarrowing): void {
    this.appNarrowing = narrowing;
  }

  /** Whether a person administers the organization. */
  isWorkspaceAdmin(personId: string): boolean {
    return isWorkspaceAdmin(this.facts.workspaceRole(personId));
  }

  /** Metadata visibility for usage, shared by the UI, API and export. No cross-member access by default. */
  usageVisibility(principal: Principal, spaceId?: string): { person?: string } {
    if (!principal.personId) throw new ApiError("forbidden", "Usage observability needs a member identity.");
    if (!this.facts.workspaceRole(principal.personId))
      throw new ApiError("forbidden", "This member no longer belongs to the organization.");
    if (spaceId && !this.effectiveSpaceRole(principal.personId, spaceId))
      throw new ApiError("not_found", "That space is not available to you.");
    return this.isWorkspaceAdmin(principal.personId) ? {} : { person: principal.personId };
  }

  /**
   * A space's kind as callers may know it: a Computer or local space is no one's, as if it didn't exist, where the
   * deployment closes the host (`host_access`, space-runtime.md section 8).
   */
  private reachableKind(spaceId: string): SpaceKind | undefined {
    const kind = this.facts.spaceKind(spaceId);
    if (kind && runsOnHost({ kind }) && this.facts.hostAccess?.() === false) return undefined;
    return kind;
  }

  /** Staging exposes the migration controls only. If the starter lost admin,
   * another admin can find it to cancel it, without inheriting file access. */
  spaceViewRole(principal: Principal, spaceId: string): SpaceRole | undefined {
    const person = principal.personId;
    if (!person) return undefined;
    const starter = this.facts.migrationStarter?.(spaceId);
    if (!starter) return this.publishedRole(person, spaceId);
    if (!this.reachableKind(spaceId)) return undefined;
    return !principal.service &&
      isPersonalCaller(principal) &&
      this.isWorkspaceAdmin(person) &&
      (person === starter || !this.isWorkspaceAdmin(starter))
      ? "admin"
      : undefined;
  }

  /** The role a person effectively holds in a space: workspace admins administer every space. */
  effectiveSpaceRole(personId: string, spaceId: string): SpaceRole | undefined {
    if (this.facts.migrationStarter?.(spaceId)) return undefined;
    return this.publishedRole(personId, spaceId);
  }

  private publishedRole(personId: string, spaceId: string): SpaceRole | undefined {
    const kind = this.reachableKind(spaceId);
    if (!kind) return undefined;
    const wsRole = this.facts.workspaceRole(personId);
    if (!wsRole) return undefined;
    // A Director space is its person's alone (director.md §3), other organization admins included, and only while they
    // administer the organization: their Director runs on the host.
    if (kind === "director")
      return isWorkspaceAdmin(wsRole) && this.facts.spaceOwner?.(spaceId) === personId ? "admin" : undefined;

    if (isWorkspaceAdmin(wsRole)) return "admin";
    // Computer and local spaces have no VM boundary: their jobs run as the computer's user account, so only
    // workspace admins reach them, whatever membership rows say (architecture.md §4, identity.md).
    if (runsOnHost({ kind })) return undefined;
    return this.facts.membershipRole(personId, spaceId);
  }

  /**
   * Jobs, runs and app tool programs acting as the space carry no person. They have member-level
   * access within that space. The app grant check runs before this decision.
   */
  private decideForSpace(
    principal: Principal,
    tool: AnyTool,
    spaceId: string | undefined,
    input: unknown,
  ): Decision {
    const access = tool.accessFor ? tool.accessFor(input) : tool.access;
    const appRun =
      principal.caller === "app" && principal.origin === "internal" && principal.appId && principal.runId;
    const spaceCaller =
      principal.caller === "job" || principal.caller === "run" || (appRun && this.appNarrowing);
    if (!spaceCaller || tool.scope !== "space" || !spaceId) {
      return deny("unauthenticated", "no_person", "Sign in first.");
    }
    if (principal.spaces === "all" || !principal.spaces.includes(spaceId) || !this.reachableKind(spaceId)) {
      return deny("forbidden", "credential_spaces", "This credential doesn't cover that space.");
    }
    if (access !== "read" && access !== "act" && access !== "manage") {
      return deny("forbidden", "space_identity", `${tool.name} needs a person with permission to use it.`);
    }
    return { allowed: true, access };
  }

  decide(principal: Principal, tool: AnyTool, spaceId: string | undefined, input: unknown): Decision {
    if (principal.caller === "node" || principal.caller === "system") {
      return deny(
        "forbidden",
        "caller_kind",
        "Registry tools are called by people, keys, jobs, runs and apps.",
      );
    }
    if (
      principal.spaceGrant &&
      (principal.origin !== "internal" ||
        principal.personId ||
        principal.caller !== "run" ||
        !tool.name.startsWith("apps.") ||
        (principal.spaceGrant.tool !== undefined && principal.spaceGrant.tool !== tool.name))
    ) {
      return deny("forbidden", "space_grant", "This space grant does not cover that tool.");
    }
    const exposed =
      principal.caller === "director" ? reachableByDirector(tool) : tool.exposure[principal.caller];
    if (!exposed) {
      return deny(
        "forbidden",
        "not_exposed",
        `${tool.name} isn't available to ${callerLabel(principal.caller)}. Use the TurnPanel app or a credential that offers it.`,
      );
    }
    if (principal.caller === "app" && principal.appId && this.appNarrowing) {
      const narrowed = this.appNarrowing(principal, spaceId, tool, input);
      if (!narrowed.allowed) return deny("forbidden", "not_declared", narrowed.message);
    }
    if (tool.name === "web.fetch" && (input as { delegated?: boolean } | undefined)?.delegated) {
      if (
        principal.caller !== "job" ||
        !principal.personId ||
        !principal.jobId ||
        !spaceId ||
        principal.spaces === "all" ||
        !principal.spaces.includes(spaceId) ||
        !this.publicRead?.(principal.personId, spaceId, principal.jobId, (input as { url: string }).url)
      )
        return deny(
          "forbidden",
          "director_public_read",
          "No active Director rule covers this job, space and public URL. Leave this request for the person.",
        );
    }
    if (tool.needsOutside && this.facts.airGapped()) {
      return deny(
        "unavailable_in_air_gap",
        "air_gap",
        `${tool.name} needs to reach outside the organization, and this organization is air-gapped.`,
      );
    }

    const target = tool.scope === "space" ? spaceId : tool.spaceFrom?.(input);
    const staging = target ? this.facts.migrationStarter?.(target) : undefined;
    if (staging && target) {
      const metadata = tool.name === "spaces.get" && this.spaceViewRole(principal, target);
      const installer =
        principal.caller === "session" &&
        principal.origin === "internal" &&
        !principal.service &&
        principal.personId === staging &&
        this.isWorkspaceAdmin(staging) &&
        ["extensions.install", "apps.install", "harnesses.install"].includes(tool.name);
      if (!metadata && !installer)
        return deny("not_found", "not_member", "That space doesn't exist, or you aren't a member of it.");
    }
    const personId = principal.personId;
    if (!personId) return this.decideForSpace(principal, tool, spaceId, input);
    const wsRole = this.facts.workspaceRole(personId);
    if (!wsRole)
      return deny("forbidden", "person_removed", "This account is no longer part of the organization.");
    if (principal.caller === "director" && !isWorkspaceAdmin(wsRole))
      return deny("forbidden", "director_unavailable", "Director is for organization admins only.");

    const access = tool.accessFor ? tool.accessFor(input) : tool.access;

    if (principal.caller === "key" && principal.scope && SCOPE_RANK[principal.scope] < SCOPE_NEEDED[access]) {
      return deny(
        "forbidden",
        "key_scope",
        `This API key has ${principal.scope} scope, and ${tool.name} needs more. Create a key with a wider scope.`,
      );
    }

    // A workspace tool may name one space in its input (`spaceFrom`); then that space is decided like a space tool's.
    if (principal.service && !target) {
      return deny("forbidden", "credential_spaces", "This service credential only covers its own space.");
    }
    if (tool.scope === "space" && !spaceId) {
      return deny("invalid_input", "no_space", `${tool.name} works on a space. Say which one.`);
    }
    if (target && principal.spaces !== "all" && !principal.spaces.includes(target)) {
      return deny("forbidden", "credential_spaces", "This credential doesn't cover that space.");
    }

    switch (access) {
      case "self":
        // Your own things inside a space (personal secrets) still need you to be in that space.
        if (tool.scope === "space" && !this.effectiveSpaceRole(personId, spaceId as string)) {
          return deny("not_found", "not_member", "That space doesn't exist, or you aren't a member of it.");
        }
        return { allowed: true, access };
      case "workspace_admin":
        return isWorkspaceAdmin(wsRole)
          ? { allowed: true, access }
          : deny("forbidden", "role", `Only organization admins can use ${tool.name}.`);
      case "auditor":
        if (isWorkspaceAdmin(wsRole) || (wsRole === "auditor" && has("auditor_role")))
          return { allowed: true, access };
        return deny("forbidden", "role", "Only organization admins and auditors can read the audit log.");
      default:
        break;
    }

    // Space-level access: read, act, manage, space_admin.
    if (tool.scope === "workspace" && !target) {
      // Workspace tools with space-level classes (spaces.list) are open to every person; handlers filter by membership.
      return wsRole === "auditor" && !has("auditor_role")
        ? deny("forbidden", "role", "Auditors can only read the audit log.")
        : { allowed: true, access };
    }
    const role = staging ? "admin" : this.publishedRole(personId, target as string);
    if (!role) {
      // A recent signed confirmation only permits replaying a delete after its record is gone.
      if (
        tool.name === "spaces.delete" &&
        isPersonalCaller(principal) &&
        target &&
        !this.facts.spaceKind(target) &&
        this.confirmsDeletedSpace?.(personId, target, input)
      )
        return { allowed: true, access };
      return deny("not_found", "not_member", "That space doesn't exist, or you aren't a member of it.");
    }
    if (!SPACE_ROLE_ALLOWS[role].has(access)) {
      return deny(
        "forbidden",
        "role",
        `${tool.name} needs a space ${neededRole(access)}; you are a ${role} here.`,
      );
    }
    return { allowed: true, access };
  }
}

function neededRole(access: AccessClass): string {
  return access === "space_admin" ? "admin" : access === "read" ? "viewer" : "member";
}

function callerLabel(caller: Principal["caller"]): string {
  switch (caller) {
    case "session":
      return "the web app";
    case "key":
      return "API keys";
    case "job":
      return "jobs";
    case "run":
      return "programs and automation runs";
    case "app":
      return "apps";
    case "director":
      return "a Director";
    default:
      return caller;
  }
}
