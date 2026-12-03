import type { Feature, LicenceAuthority } from "@turnpanel/edition";
import type { AuditEvent, AuditRecordInput } from "./audit.js";
import type { Principal } from "./principal.js";
import type { AccessClass, AnyTool } from "./tool.js";

/**
 * The public, versioned interfaces Enterprise packages implement (editions.md §3). Server Edition defines
 * them and exercises every one with a fake module in its own tests; it holds no Enterprise code.
 */

// -- identity providers -----------------------------------------------------------------------

export interface SignInStart {
  /** Where the provider sends the person back to, decided by the core. */
  redirectUri: string;
  /** Opaque value the core checks again in `finish`. */
  state: string;
  /** The address the person typed, when the sign-in page asked for one first. */
  email?: string;
}

export interface Redirect {
  url: string;
}

export interface Callback {
  redirectUri: string;
  state: string;
  /** The query or form fields the provider sent back. */
  params: Record<string, string>;
}

/** What a provider proves about a person; the core turns it into a person with `resolveSignIn`. */
export interface ProvenIdentity {
  provider: string;
  subject: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  groups?: string[];
}

export interface IdentityProvider {
  /** "oidc:<issuer>" or "saml:<entity>". `local` is the core's own and can't be registered. */
  id: string;
  /** Shown on the sign-in page. */
  label: string;
  start(req: SignInStart): Promise<Redirect>;
  finish(req: Callback): Promise<ProvenIdentity>;
}

// -- audit sinks and policies -----------------------------------------------------------------

/** Receives batches of events after they are sealed. Delivery is at-least-once; a failing sink never blocks the log. */
export interface AuditSink {
  deliver(batch: readonly AuditEvent[]): Promise<void>;
  close?(): Promise<void>;
}

export interface AuditSinkFactory {
  /** "https", "syslog_tls", "s3". */
  type: string;
  label: string;
  /** Creates a sink from saved settings, or throws a message that says what to fix. */
  create(settings: Readonly<Record<string, unknown>>): AuditSink;
}

/** Retention and legal hold. The core's deletion job asks every policy before it deletes anything. */
export interface AuditPolicy {
  id: string;
  /** Whether events recorded in `[from, to)` (ISO times) may be deleted now, and why not. */
  mayDelete(range: { from: string; to: string }): { allowed: true } | { allowed: false; reason: string };
}

// -- roles ------------------------------------------------------------------------------------

/** A workspace role with a fixed set of access classes, such as the auditor. */
export interface RoleDefinition {
  id: string;
  label: string;
  access: readonly AccessClass[];
}

// -- tools and settings pages -----------------------------------------------------------------

/** The part of a call context a module's handler may use; the server's context has the same shape. */
export interface EnterpriseToolContext {
  principal: Principal;
  spaceId: string | undefined;
  requestId: string;
  audit(input: Omit<AuditRecordInput, "actor"> & { actor?: AuditRecordInput["actor"] }): void;
  call(name: string, input: unknown, spaceId?: string): Promise<unknown>;
}

/** A registry tool and what runs it. The broker classifies it per caller like any core tool. */
export interface EnterpriseTool {
  definition: AnyTool;
  handler(input: unknown, ctx: EnterpriseToolContext): Promise<unknown> | unknown;
}

/** A page in the web app's settings, loaded from the module's own web bundle. */
export interface SettingsPageRef {
  id: string;
  title: string;
  /** Route under /settings, e.g. "sso". */
  route: string;
  /** Where the module's web bundle serves the page's script, relative to the server. */
  bundle: string;
}

// -- migrations -------------------------------------------------------------------------------

export interface ModuleMigration {
  version: number;
  name: string;
  sql: string;
}

/** The module's own tables in the cluster directory. Every table is named `ee_*`. */
export interface MigrationSet {
  files: readonly ModuleMigration[];
}

// -- the module -------------------------------------------------------------------------------

export interface EnterpriseModule {
  name: string;
  /** Must equal the server's version exactly. */
  version: string;
  /** Features this module provides, and the licence that covers them (`has()` asks it). */
  features?: readonly Feature[];
  licence?: LicenceAuthority;
  identityProviders?: readonly IdentityProvider[];
  auditSinks?: readonly AuditSinkFactory[];
  auditPolicies?: readonly AuditPolicy[];
  roles?: readonly RoleDefinition[];
  tools?: readonly EnterpriseTool[];
  settingsPages?: readonly SettingsPageRef[];
  migrations?: MigrationSet;
}
