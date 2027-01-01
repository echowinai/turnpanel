# Editions and extension points

How Server Edition, Cloud and Enterprise relate in code, and the extension points the public repository defines so Enterprise can be built on it without forking. Decided in the proposal, 4.1, 4.3, 5.2, 5.8, 5.9 and 14.4.

## 0. Server Edition

Server Edition is free for one person or a team on Linux x86-64/arm64 and macOS Apple silicon. Standard setup creates an owner; clients sign in normally.

**Personal** is the desktop distribution for one person on Apple-silicon macOS, Windows x64 and Linux x86-64/ARM64. Its shell starts the same server with `TURNPANEL_VARIANT=personal`. The loopback-only `POST /api/v1/personal/session` creates or resumes the local owner without sign-in. The proxy listener, LAN and external requests cannot use it. Personal has no invitations, passwords or passkeys; remote access uses the connected TurnPanel account. Public profile tools hide the internal placeholder email. The setup journey installs agents, creates the first space, signs in to agents and connects model providers. The server variant remains the default, with the existing managed developer override supported.

Personal builds ship only through an explicit dispatch of `personal-release.yml`. Server Edition tags never trigger Personal packaging or move desktop feeds. Existing Personal data and keys stay in place, and desktop updates follow the separate signed desktop channel.

Local chat inference is removed. Director uses local speech on supported Mac and Linux hosts after [worker setup](local-voice-setup.md). The bundled llama.cpp runtime is retained only for memory embeddings. External providers and user-managed inference endpoints remain supported.

## 1. Editions

| Edition | Built from | Differs by |
|---|---|---|
| **Server Edition** | This repository | Nothing: it's the product |
| **Personal** | This repository, Tauri desktop shell | Single-person setup and local owner session; on-demand distribution |
| **Cloud** | The Server Edition Docker image | Configuration only (config-and-air-gap.md): endpoints, support upload, ingress through the proxy listener. No separate code |
| **Enterprise** (later) | An image built `FROM` the Server Edition image of the same version, adding the Enterprise packages from a separate private repository | The packages it registers at the extension points (§3), enabled by a signed licence (§4) |

**Official builds** bundle the signed TurnPanel add-on as a separate executable. They configure its manifest address and verification keys so it can update at runtime. A build from source runs without the add-on unless one is supplied explicitly. See [the add-on contract](addon.md#2-getting-the-add-on).

- **The Server Edition image holds no paid code**, not even disabled. Enterprise is additive.
- **The private repository** depends on this repository's published packages at the exact same version. Its CI runs against every Server Edition commit on `main`, so an extension point can't break silently.

## 2. The edition module

`packages/edition` is the only place that knows the edition. Everything else asks it about **features**, never about edition names:

```ts
type Feature = "sso" | "scim" | "audit_streams" | "audit_retention" | "legal_hold" | "auditor_role";

edition(): "community" | "enterprise";   // "enterprise" only when an Enterprise package registered (§3)
has(feature: Feature): boolean;          // registered AND covered by a valid licence (§4)
why(feature: Feature): "not_in_edition" | "no_licence" | "licence_expired" | "seat_limit" | null;
```

- A lint rule fails on comparing `edition()` outside this package, and a test fails on a feature name typed anywhere but the `Feature` union.
- In Server Edition, `has()` is always `false` and costs nothing. UI for Enterprise features doesn't appear at all in Server Edition (no greyed-out upsell inside the product); the docs describe Enterprise.

## 3. Extension points

Enterprise packages register at server startup, through one call:

```ts
// the interfaces: packages/api/src/enterprise.ts (import from "@turnpanel/api/enterprise")
// the registry:   apps/server/src/enterprise/registry.ts
interface EnterpriseModule {
  name: string; version: string;
  features?: Feature[];                 // what the module provides; registered with @turnpanel/edition
  licence?: LicenceAuthority;           // says which of them a licence covers (§4)
  identityProviders?: IdentityProvider[];
  auditSinks?: AuditSinkFactory[];
  auditPolicies?: AuditPolicy[];        // retention and legal hold
  roles?: RoleDefinition[];             // e.g. auditor
  tools?: EnterpriseTool[];             // { definition, handler }: registry tools (api.md §5), classified per caller like any other
  settingsPages?: SettingsPageRef[];    // UI routes, loaded from the module's own web bundle
  migrations?: MigrationSet;            // its own tables in the directory, namespaced ee_*
}
registerEnterpriseModule(m: EnterpriseModule): void;
```

The server loads modules listed in `TURNPANEL_MODULES` (the `modules` setting, set by the Enterprise image) by dynamic import before it builds the tool registry, and refuses any whose version doesn't match its own. A module registers by calling `registerEnterpriseModule` while it is imported, or by exporting a module (or a function returning one) as its default. Names must be package names, never paths or URLs. A module is checked in full before any of it is registered, so a refused one leaves nothing behind, and a problem stops startup. Checks: identity provider ids look like `oidc:<issuer>` or `saml:<entity>` (`local` is the core's); roles can't redefine `owner`, `admin` or `member` and can't hold `workspace_admin` or `space_admin`; tool names can't repeat a core tool's; migrations are numbered without gaps and may create or change only `ee_*` tables, indexes and triggers (no `pragma`, `attach` or `vacuum`). The registry applies migrations to the cluster directory with its own record in `ee_migrations`, never `schema_migrations`. A module that lists features without a licence has them reported as `no_licence`. Each point is a public, versioned interface in `packages/api`, covered by Server Edition's own tests with a fake module that uses every one, so Server Edition exercises every seam it ships.

### Identity providers

The seam that exists from day one (identity.md §2: linked identities):

```ts
interface IdentityProvider {
  id: string;                                  // "oidc:<issuer>", "saml:<entity>"
  label: string;                               // shown on the sign-in page
  start(req: SignInStart): Promise<Redirect>;  // send the person to the provider
  finish(req: Callback): Promise<ProvenIdentity>;   // { provider, subject, email, emailVerified, name?, groups? }
}
```

- The core turns a `ProvenIdentity` into a person through one function, `resolveSignIn(identity)`: an existing linked identity, else a verified email matching an existing person (linked after that person confirms), else a join rule (§3, domain join) or refusal. Sessions, roles and the broker don't change.
- Server Edition registers only `local`. Enterprise SSO is `@better-auth/sso` wrapped as providers; SCIM provisioning is a module tool set writing through the same people functions as invites.
- **Join rules** ("a verified @acme.com email joins as member") live in the core as data, evaluated only for providers that report `emailVerified`.
- **Enforcement:** when an admin requires SSO, local password and emailed-code sign-in are refused for people with an SSO identity, except the owner's recovery path (identity.md).

### Audit sinks and policies

- `AuditSinkFactory` creates a sink from saved settings and receives batches of events after they're sealed (audit.md §5): HTTPS (Splunk HEC, Datadog), syslog over TLS, S3-compatible buckets. Delivery is at-least-once with a cursor per sink; a failing sink never blocks writing the log.
- `AuditPolicy` adds retention rules and legal hold; the core's deletion job asks every policy before deleting.

### Roles

`RoleDefinition` adds an organization role with a fixed set of access classes (the auditor role: `audit.query`, `audit.export`, `audit.verify`, nothing else). Roles never grant beyond what an admin has.

### What is not an extension point

The broker, the sandbox and VM boundary, secrets handling and the audit log's writing path. Enterprise can add to what is recorded and where it goes, never change who may do what outside its registered roles, or skip a record.

## 4. Licence

- An Enterprise licence is a file, Ed25519-signed by TurnPanel: `{ licensee, features: Feature[], seats, notBefore, expiresAt }`. The public key is in the Enterprise image, not in Server Edition.
- Verified offline at startup and daily. A renewed licence is installed as a new file, also on an air-gapped install. Core makes no call to TurnPanel's services, so fetching renewals automatically, if it is added, belongs to the TurnPanel add-on (addon.md).
- **Seats** count people with an organization role, excluding removed people.
- **Expiry is gentle:** 30 days' warning to admins, then Enterprise features stop accepting changes for 14 days of grace, then turn off. SSO falls back to local sign-in for people who have a password or passkey, and admins are told who doesn't. Data is never deleted and audit streams stop without losing their cursor.
- Server Edition and Cloud check nothing (no licence code in Server Edition).

## 5. Licensing of the code

- This repository is open source under the Apache License 2.0 (`LICENSE`, `NOTICE`; decided 2026-10-28). The TurnPanel add-on is a separate, closed program (addon.md). The packages others build on (`app-sdk`, `ui-schema`, `extension-contract`, `integration-registry`, `tokens`, `api`) are permissively licensed so apps and extensions can use them freely.
- If Server Edition is AGPL-3.0, combining it with closed Enterprise packages needs the right to relicense contributions, so contributors sign a **CLA**; under Apache-2.0 or MIT a DCO is enough. CONTRIBUTING.md follows that decision.

## 6. Audit

`licence.installed`, `licence.expiring`, `licence.expired`, `module.loaded` (name, version), and the Enterprise features' own events (audit.md §3).
