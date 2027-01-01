import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statfsSync } from "node:fs";
import { cpus, homedir, networkInterfaces, totalmem } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix } from "node:path";
import type { AuditAction } from "@turnpanel/api";
import {
  ApiError,
  accountScopeOf,
  findHarness,
  HARNESS_CATALOGUE,
  harnessTools,
  isWorkspaceAdmin,
  jobTools,
  normalizeToolName,
  permissionModeOf,
  portTools,
  requestTools,
  runsOnHost,
  settingsTools,
  spaceTools,
  TOOLS,
  terminalTools,
} from "@turnpanel/api";
import {
  BASE_IMAGE_VERSION,
  endpoint,
  isOfficialAddonBuild,
  loadV1Locations,
  type ServerConfig,
  type V1Locations,
} from "@turnpanel/config";
import { edition } from "@turnpanel/edition";
import { registerActionTools } from "./actions/tools.js";
import { agentGuidance } from "./agent/guidance.js";
import { registerAgentTools } from "./agent/tools.js";
import { AuditLog } from "./audit/log.js";
import { registerAuditTools } from "./audit/tools.js";
import type { ResticSpawner } from "./backups/restic.js";
import type { RestoreService } from "./backups/restore.js";
import { mountBackupDownload, mountSetupRestore } from "./backups/routes.js";
import type { BackupService } from "./backups/service.js";
import { setupResticFactory } from "./backups/store-impl.js";
import { Broker } from "./broker/broker.js";
import type { ClusterService, ClusterServiceOptions } from "./cluster/index.js";
import { composeAccount } from "./compose/account.js";
import { composeAddon } from "./compose/addon.js";
import { composeAdmin, composeRotation } from "./compose/admin.js";
import { composeApps } from "./compose/apps.js";
import { composeAutomations } from "./compose/automations.js";
import { composeBackupRestore, composeBackups, resticSpawner } from "./compose/backups.js";
import { createHostChromium } from "./compose/browser.js";
import { type ClusterParts, composeCluster, createReplication, routedRegistry } from "./compose/cluster.js";
import { composeDirector, type DirectorParts } from "./compose/director.js";
import { composeEgress, type EgressParts } from "./compose/egress.js";
import { composeEnterprise } from "./compose/enterprise.js";
import { composeExtensions } from "./compose/extensions.js";
import { composeHarnesses } from "./compose/harnesses.js";
import { composeHealth } from "./compose/health.js";
import { composeImporter } from "./compose/importer.js";
import { composeIntegrations } from "./compose/integrations.js";
import { derive } from "./compose/keys.js";
import { composeKnowledge } from "./compose/knowledge.js";
import { createLayout } from "./compose/layout.js";
import { composeModels } from "./compose/models.js";
import { composeMove } from "./compose/move.js";
import { composeNotifications } from "./compose/notifications.js";
import { packageRuntime } from "./compose/packages.js";
import { composeRail } from "./compose/rail.js";
import { applyEnvironment, imageVersion, selectRuntime } from "./compose/runtime.js";
import { composeSecrets } from "./compose/secrets.js";
import { composeServices } from "./compose/services.js";
import { composeSettings, defaultProxySocket } from "./compose/settings.js";
import { TlsController } from "./compose/tls.js";
import { composeVoice } from "./compose/voice.js";
import { composeWeb } from "./compose/web.js";
import { remoteWake } from "./director/waker.js";
import { GvproxyForwarder } from "./egress/index.js";
import { GithubAccounts, gitEnvFor, githubIdentity } from "./github/accounts.js";
import { GithubCli } from "./github/cli.js";
import { GithubClient } from "./github/client.js";
import { mountGithubCredential } from "./github/credential-route.js";
import { GithubDeviceFlow } from "./github/device.js";
import { requestGithubSignIn } from "./github/job-sign-in.js";
import { GithubOAuth } from "./github/oauth.js";
import { githubRuntimeDirectory, installGithubRuntime } from "./github/runtime.js";
import { GithubSelections } from "./github/selection.js";
import { prepareGithubTerminal } from "./github/terminal.js";
import { registerGithubTools } from "./github/tools.js";
import { CredentialBroker } from "./harnesses/accounts/broker.js";
import { EVERY_SPACE, HarnessAccounts } from "./harnesses/accounts/store.js";
import { readAntigravityUsage } from "./harnesses/antigravity-usage.js";
import { completeWithAgent } from "./harnesses/background-completion.js";
import { listProjectCommands } from "./harnesses/claude-code/project-commands.js";
import { ClaudeUsageApi } from "./harnesses/claude-usage-api.js";
import { HostLauncher } from "./harnesses/host-launcher.js";
import { LatestReleases, npmLatestLookup } from "./harnesses/latest-releases.js";
import { installedHarnesses } from "./harnesses/tools.js";
import type { HarnessAdapter, ProcessLauncher } from "./harnesses/types.js";
import { UsageSnapshots } from "./harnesses/usage-snapshots.js";
import { createLogger } from "./health/logger.js";
import { createApp } from "./http/app.js";
import { type Listening, listen, listenInternal } from "./http/listen.js";
import { ownOrigins } from "./http/origin.js";
import { mountUi } from "./http/static.js";
import { createAuth } from "./identity/auth.js";
import { CredentialResolver } from "./identity/credentials.js";
import { DirectoryFacts } from "./identity/directory-facts.js";
import { personDisplayName } from "./identity/display-name.js";
import { EmailSecondFactor } from "./identity/email-second-factor.js";
import { passkeyHosts } from "./identity/passkey-hosts.js";
import { mountPasswordLink } from "./identity/password-link.js";
import { mountPasswordReset, passwordResetAvailable } from "./identity/password-reset.js";
import { createSetupLink, hashToken, type IdentityContext, organizationName } from "./identity/people.js";
import { mountAuth } from "./identity/routes.js";
import { mountSecondFactor } from "./identity/second-factor-routes.js";
import { mountSetup } from "./identity/setup-route.js";
import { listedMethods, turnpanelOnly } from "./identity/sign-in-methods.js";
import { TokenIssuer } from "./identity/tokens.js";
import { registerPeopleTools } from "./identity/tools.js";
import { linkConnectingAdmin } from "./identity/turnpanel-link.js";
import { mountTurnpanelSignIn, turnpanelUnavailable } from "./identity/turnpanel-signin.js";
import type { V1Importer } from "./import-v1/index.js";
import { JobBlobs } from "./jobs/blobs.js";
import { registerJobMoves } from "./jobs/move.js";
import { JobMoveFolders } from "./jobs/move-folders.js";
import { SPACE_OWNER, SPACE_RUNNER_USER } from "./jobs/space-owner.js";
import { registerJobTools } from "./jobs/tools.js";
import { TurnCleanup } from "./jobs/turn-cleanup.js";
import { withHostCpuCount } from "./machine/vitals.js";
import { mountMcp } from "./mcp/mcp.js";
import { readMemorySettings } from "./memory/tools.js";
import type { BackgroundUsage } from "./models/background.js";
import { chooseJobModel, mountModelEndpoint } from "./models/index.js";
import { receiveEligibility } from "./move/eligibility.js";
import { mountMoveRoutes } from "./move/routes.js";
import { diskBytes } from "./move/source.js";
import { type BoundListener, moveSourceUrls } from "./move/source-urls.js";
import type { MoveTargetDeps } from "./move/target.js";
import { registerMoveTools } from "./move/tools.js";
import { bootstrapNode } from "./nodes/bootstrap.js";
import { loadOrCreateNodeIdentity } from "./nodes/node-identity.js";
import { invitationEmail } from "./notifications/email-templates.js";
import { Mail } from "./notifications/mail.js";
import { registerOnboardingTools } from "./people/onboarding.js";
import { registerPreferencesTools } from "./people/preferences.js";
import { PortForwarding, registerPortTools } from "./ports/forwards.js";
import { ServerForwards } from "./ports/server-forwards.js";
import { PortTunnels } from "./ports/tunnel.js";
import { PublicAddress } from "./reaching/public-address.js";
import { ToolRegistry } from "./registry/registry.js";
import { RequestService, registerCleanupTool, registerRequestTools } from "./requests/index.js";
import { GuestLauncher } from "./runtime/guest-launcher.js";
import { GuestUsers } from "./runtime/guest-users.js";
import type { RuntimeCapabilities, SpaceRuntime } from "./runtime/types.js";
import { jobAccounts } from "./saved-accounts/jobs.js";
import { accountPorts } from "./saved-accounts/ports.js";
import { SavedAccounts } from "./saved-accounts/store.js";
import { registerSavedAccountTools } from "./saved-accounts/tools.js";
import { type KeySource, loadNodeSecretKey, type Run } from "./secrets/node-key.js";
import { type NodeKeyStore, nodeKeyStoreFor } from "./secrets/node-key-store.js";
import { createRedactor } from "./secrets/redact.js";
import { runProgram } from "./secrets/run-program.js";
import { registerSecretTools } from "./secrets/tools.js";
import { registerDesktopControl } from "./services/desktop-control.js";
import { registerFolderTools, SpaceFolders } from "./spaces/folders.js";
import { linuxUserFor } from "./spaces/linux-users.js";
import { MigrationService } from "./spaces/migration/service.js";
import { registerMigrationTools } from "./spaces/migration/tools.js";
import { registerRailLayoutTools } from "./spaces/rail-layout.js";
import { presets } from "./spaces/resources.js";
import {
  confirmsSpaceDeletion,
  readDefaultHarnessModel,
  readSubAgentHarnesses,
  registerSpaceSettingsTools,
} from "./spaces/settings-tools.js";
import { SpaceContexts } from "./spaces/space-contexts.js";
import { SpaceManager } from "./spaces/space-manager.js";
import { defaultResources, SpaceStore } from "./spaces/space-store.js";
import { registerSpaceTools } from "./spaces/tools.js";
import { runStopSteps } from "./stop-steps.js";
import { Database } from "./storage/database.js";
import { Hub } from "./stream/hub.js";
import { StreamServer } from "./stream/server.js";
import { installedHarnessKinds } from "./telemetry/harness-kinds.js";
import { TelemetryService } from "./telemetry/service.js";
import { registerTerminalTools, TerminalService } from "./terminal/service.js";
import { fetchManifest as fetchServerManifest, readStatus } from "./updates/apply.js";
import { CombinedUpdate } from "./updates/combined-update.js";
import { ServerUpdates } from "./updates/server-updates.js";
import { applySpaceImage } from "./updates/space-update.js";
import { registerServerUpdateTools } from "./updates/tools.js";
import { cataloguePrices, UsagePrices } from "./usage/prices.js";
import { registerUsageTools } from "./usage/tools.js";
import { serverVersion } from "./version.js";
import type { CreateVoiceOptions } from "./voice/index.js";
import { titleBarColour } from "./workspace-settings/appearance.js";
import { mountLogoRoute } from "./workspace-settings/logo.js";
import { mountPwaRoutes } from "./workspace-settings/pwa.js";
import { WorkspaceSettingsService } from "./workspace-settings/service.js";
import { previewTelemetry } from "./workspace-settings/telemetry-preview.js";

/** The release version the build stamped into package.json (scripts/stamp-version.mjs); 0.0.0 from source. */
export const SERVER_VERSION = serverVersion();

/** Below the members' uids, which start at 2000 (spaces/linux-users.ts). */
const SPACE_RUNNER_UID = 1500;
export interface ServerOptions {
  config: ServerConfig;
  /** The environment harnesses on the host inherit (PATH, HOME), read by the caller through config. */
  hostEnv?: Record<string, string>;
  /** Tests pass a key; otherwise it comes from a key file, systemd credentials or the OS keychain. */
  secretKey?: Buffer;
  /** Replaces the runtime the settings would choose (tests). Without one and without VMs, only the Super Space runs. */
  runtime?: SpaceRuntime;
  /** Replaces the harness adapters of every space (tests). Normally pi and the installed harnesses. */
  adapters?: (spaceId: string) => ReadonlyMap<string, HarnessAdapter>;
  uiDir?: string;
  /** Test override for the background evidence batching window. */
  learningDebounceMs?: number;
  /** Replaces the speech engines and the job layer of voice (tests). */
  voice?: Pick<CreateVoiceOptions, "jobs" | "socket">;
  /** Overrides the configured listener, e.g. 127.0.0.1:0 in tests. */
  listen?: string;
  /** Replaces where the node secret key is kept, for rotating it (tests). Normally found from where the key was loaded. */
  keyStore?: NodeKeyStore;
  /** Overrides how the cluster behaves (tests: a free port, no discovery, short timers). */
  cluster?: Partial<ClusterServiceOptions>;
  /** Where startup messages go besides the node log. */
  log?: (line: string) => void;
  /** Where a v1 install may be, for the first-start importer. Normally read from the environment through packages/config. */
  v1?: V1Locations;
  /** Replaces the network and signing keys the base image uses, and how the add-on is found and started (tests). */
  /**
   * Replaces how restic is started and how S3 is reached (tests: fakes that answer from fixtures), and what a staged
   * setup restore does to restart (normally the process stops itself and exits with 75, backups.md section 7.4).
   */
  /** How a move's target reaches its source (tests: in-process fetch), and its health gate's result (tests). */
  move?: { fetch?: typeof fetch; health?: MoveTargetDeps["health"]; gateSettleMs?: number };
  backups?: {
    restic?: ResticSpawner;
    fetch?: (
      url: string,
      init: {
        method?: string;
        headers: Record<string, string>;
        body?: string;
      },
    ) => Promise<Response>;
    restart?: () => void;
  };
  outside?: Pick<NonNullable<Parameters<typeof composeSettings>[0]["overrides"]>, "fetch" | "imageKeys"> & {
    addon?: NonNullable<Parameters<typeof composeAddon>[0]["overrides"]>;
  };
}
export interface RunningServer {
  url: string;
  nodeId: string;
  workspaceId: string;
  superSpaceId: string;
  registry: ToolRegistry;
  cluster: Database;
  /** The cluster: nodes, joining, routing and the directory's primary. */
  clusterService: ClusterService;
  spaces: SpaceContexts;
  audit: AuditLog;
  /** The backup engine (backups.md): targets, runs, restore points and restic for each target. */
  backups: BackupService;
  /** Restores from restore points (backups.md section 7), so tests can wait for one. */
  restores: RestoreService;
  /** Moving the organization to another machine (migration.md), so tests can drive and watch a move. */
  move: {
    source: import("./move/source.js").MoveSource;
    target: import("./move/target.js").MoveTarget;
    mode(): import("./move/source.js").ServerMode;
  };
  /** Writes to the node log (and the console when not in Docker). */
  log(line: string): void;
  /**
   * A fresh one-time setup link while no owner exists, else null. Also null without a direct listener while the
   * only address is the machine's own, which answers nothing then.
   */
  setupLink(): string | null;
  /** No owner exists yet. */
  needsOwner(): boolean;
  /** The v1 importer, so tests can wait for it. */
  importer: V1Importer;
  /** Space migrations, so tests can wait for one and carry on as after a restart. */
  migrations: MigrationService;
  /** A setup restore asked for a restart (backups.md section 7.4): the process should exit so its service starts it again. */
  restartRequested(): boolean;
  stop(): Promise<void>;
}
const runCommand: Run = runProgram;

/**
 * Composes the server from its parts and starts listening. The one place the parts meet: each feature builds
 * itself in `compose/<feature>.ts`, and this file only calls them in order and passes what they share.
 */
export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const cfg = opts.config.values;
  const dataDir = cfg.dataDir as string;
  /** Set when a setup restore is staged and the process should exit for its service to start it again. */
  let restartAsked = false;
  mkdirSync(dataDir, {
    recursive: true,
    mode: 0o700,
  });

  // The node log. Secret values are removed from it once the workspace secrets exist.
  let scrub = (text: string): string => text;
  const logger = createLogger({
    dir: join(dataDir, "node", "logs"),
    level: cfg.logLevel ?? "info",
    redactText: (text) => scrub(text),
    stdout: opts.config.inDocker,
  });
  const nodeLog = logger.child("node");
  const log =
    opts.log ??
    ((line: string) => {
      nodeLog.info(line);
      if (!opts.config.inDocker) process.stdout.write(`${line}\n`);
    });
  const problem = (message: string, error?: unknown) =>
    nodeLog.error(`${message}${error instanceof Error ? `: ${error.message}` : ""}`);
  // The stack too: these are the bugs, and the caller only saw "Something went wrong on the server".
  const unexpected = (where: string, error: unknown) =>
    nodeLog.error(
      `Unexpected error in ${where}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  const node = loadOrCreateNodeIdentity(dataDir);
  let keySource: KeySource | undefined;
  let effectiveKeyFile = cfg.secretKeyFile;
  let secretKey = opts.secretKey;
  if (!secretKey) {
    const loaded = await loadNodeSecretKey({
      keyFile: cfg.secretKeyFile,
      credentialsDir: opts.config.credentialsDirectory,
      dataDir,
      platform: process.platform,
      run: runCommand,
    });
    secretKey = loaded.key;
    keySource = loaded.source;
    effectiveKeyFile = loaded.keyFile ?? effectiveKeyFile;
  }
  const key = secretKey;
  const cluster = Database.open(join(dataDir, "cluster.db"), {
    kind: "cluster",
  });
  // Records directory changes for the other nodes once there are any; nothing on a one-node cluster.
  const replication = createReplication(cluster, node, log);
  let spaces: SpaceContexts | undefined;
  const contexts = () => spaces as SpaceContexts;
  let egress: EgressParts | undefined;
  const store = new SpaceStore(cluster);
  const runtime =
    opts.runtime ??
    selectRuntime({
      config: opts.config,
      hasLegacyVMs:
        Boolean(cfg.containerNode) &&
        store
          .all({ includeArchived: true })
          .some((s) => s.homeNodeId === node.id && s.kind === "regular" && s.sandbox === "vm"),
      dataDir,
      egressPort: (id) => egress?.egress.portFor(id),
      log,
    });
  const boot = bootstrapNode(cluster, node, {
    vms: runtime?.capabilities().vms ?? false,
    containers: runtime?.capabilities().containers ?? false,
  });
  const audit = new AuditLog(join(dataDir, "audit", node.id), {
    nodeId: node.id,
    workspaceId: boot.workspaceId,
    nodeKey: node.privateKey,
    joinRecordHash: boot.joinRecordHash,
    anchors: () =>
      cluster.all<import("./audit/seal.js").Seal>(
        `SELECT segment, first_seq AS firstSeq, last_seq AS lastSeq, last_hash AS lastHash,
                event_count AS count, from_time AS "from", to_time AS "to", clock_offset_ms AS clockOffsetMs,
                signature FROM audit_seals WHERE node_id = ?`,
        [node.id],
      ),
  });
  await audit.writerReady;
  const hub = new Hub();
  let lastTitleBarColour = titleBarColour(cluster);
  cluster.observe(() => {
    const next = titleBarColour(cluster);
    if (next === lastTitleBarColour) return;
    lastTitleBarColour = next;
    hub.publish("workspace:appearance", {
      titleBarColour: next,
    });
  });
  const facts = new DirectoryFacts(
    cluster,
    () => cfg.airGap === true,
    () => cfg.hostAccess !== false,
  );
  const spaceDeleteKey = derive(key, "space-delete");
  const broker = new Broker(facts, (personId, spaceId, input) => {
    const parsed = spaceTools.spacesDelete.input.safeParse(input);
    return (
      parsed.success &&
      confirmsSpaceDeletion(
        spaceDeleteKey,
        Date.now(),
        personId,
        spaceId,
        node.id,
        parsed.data.confirmationToken,
      )
    );
  });
  const enterprise = await composeEnterprise({
    config: opts.config,
    serverVersion: SERVER_VERSION,
    audit,
    cluster,
  });
  const usagePrices = new UsagePrices(cluster);
  const priceObservedAt = new Date().toISOString();
  for (const price of cataloguePrices(priceObservedAt)) {
    usagePrices.observe(price, "catalogue");
  }
  const registry = new ToolRegistry(broker, audit, [...TOOLS, ...enterprise.toolDefinitions()]);
  registry.logUnexpected = unexpected;
  enterprise.implementTools(registry);
  // Every entry point calls this one: a call for a space homed on another node is forwarded there.
  let clusterParts: ClusterParts | undefined;
  const routed = routedRegistry(registry, () => clusterParts?.service.tools);
  const tokens = new TokenIssuer(derive(key, "job-tokens"));
  const isSuper = (spaceId: string) => store.get(spaceId)?.kind === "super";
  // No VM: Computer and local spaces run directly on this node's host (space-runtime.md).
  const onHost = (spaceId: string) => runsOnHost(store.get(spaceId));
  // Where the deployment closes the host (`host_access` off), nothing runs in Computer or a local space by itself either.
  const hostClosed = (spaceId: string) => cfg.hostAccess === false && onHost(spaceId);
  const layout = createLayout({
    dataDir,
    nodeId: node.id,
    isSuper,
    onHost,
  });
  const spaceCtx = (spaceId: string) => contexts().get(spaceId);
  const secrets = composeSecrets({
    cluster,
    nodeId: node.id,
    secretKey: key,
    audit,
    spaceDb: (id) => spaceCtx(id).db,
  });
  // People's harness accounts, kept in the directory under the workspace data key, and the one broker that hands
  // them to their own processes (harnesses.md §6).
  const harnessAccounts = new HarnessAccounts(cluster, () => secrets.dataKey.get());
  // A running process keeps the credential it started with: a new sign-in (a login, a saved account switched in)
  // reaches the person's live jobs in every open space.
  harnessAccounts.onSignIn((personId, harness) => {
    // One space failing leaves the person's jobs in the others on the old credential, so each is tried and logged.
    for (const id of spaces?.openIds() ?? []) {
      try {
        spaces?.get(id).jobs.harnessSignedIn(personId, harness);
      } catch (err) {
        nodeLog.warn(
          `Restarting ${harness} jobs after a sign-in failed in space ${id}: ${(err as Error).message}`,
        );
      }
    }
  });
  const credentialBroker = new CredentialBroker({
    accounts: harnessAccounts,
    platformOf: (spaceId) => (onHost(spaceId) ? process.platform : "linux"),
    onError: (message, err) => problem(message, err),
  });
  {
    // Node log lines lose workspace secret values; the list is re-read now and then, not on every line.
    let cached:
      | {
          at: number;
          redact: (text: string) => string;
        }
      | undefined;
    scrub = (text) => {
      // A process can report its exit after shutdown. Never reopen secrets or log unredacted text.
      if (!cluster.isOpen) return "[server stopped]";
      if (!cached || Date.now() - cached.at > 30_000) {
        const values = secrets.workspaceSecrets.list().flatMap((s) => {
          const value = secrets.workspaceSecrets.reveal(s.name);
          return value
            ? [
                {
                  name: s.name,
                  value,
                },
              ]
            : [];
        });
        const redactor = createRedactor(values);
        cached = {
          at: Date.now(),
          redact: (t) => redactor.redactText(t).text,
        };
      }
      return cached.redact(text);
    };
  }

  // Workspace settings the server's configuration doesn't manage come from the directory, so they are applied
  // before anything reads them. Its hooks that need parts built later are filled in by composeSettings.
  // Each organization admin's Director (director.md), made once the spaces and notifications exist.
  let directorParts: DirectorParts | undefined;
  // The stream server is made later; the Director reads presence from it once it exists.
  let streamRef: StreamServer | undefined;
  const settingsHooks = {
    airGapChanged: (_enabled: boolean): void | Promise<void> => undefined,
    directorChanged: (enabled: boolean): void | Promise<void> =>
      directorParts?.service.organizationChanged(enabled),
  };
  const settingsService = new WorkspaceSettingsService({
    config: opts.config,
    version: SERVER_VERSION,
    cluster,
    secrets: secrets.workspaceSecrets,
    audit,
    hooks: {
      restartTls: () => tlsController.restart(),
      tlsStatus: () => tlsController.status(),
      airGapChanged: (enabled) => settingsHooks.airGapChanged(enabled),
      // The telemetry service is made later; settings are only changed once the server is serving.
      telemetryChanged: () => telemetry.consentChanged(),
      directorChanged: (enabled) => settingsHooks.directorChanged(enabled),
    },
  });
  settingsService.init();
  // The HTTPS provider is chosen from the settings, so it is built only once the stored ones are applied: built
  // before, an HTTPS mode saved in Settings came back as "off" at every restart and Caddy lost the domain.
  const tlsController = new TlsController({
    config: opts.config,
    dataDir,
    proxySocket: defaultProxySocket(dataDir, opts.config.values.proxySocket),
    onFailure: (err, mode) => log(`TurnPanel HTTPS (${mode}) problem: ${err.message}`),
  });

  // Everything that talks to TurnPanel's own services goes through the add-on (addon.md).
  const addon = composeAddon({
    config: opts.config,
    dataDir,
    env: opts.hostEnv ?? {},
    log: (line) => log(line),
    ...(opts.outside?.addon
      ? {
          overrides: opts.outside.addon,
        }
      : {}),
  });
  const account = composeAccount({
    registry,
    cluster,
    config: opts.config,
    workspaceSecrets: secrets.workspaceSecrets,
    addon: addon.client,
  });

  // Where email goes: SMTP, or TurnPanel's mail bridge through the add-on as the connected account (notifications.md
  // section 3). Invitations, notifications and the test email all ask it for the sender in force.
  const mail = new Mail({
    config: () => opts.config,
    addon: addon.client,
    account,
  });
  // The emailed code after a password (identity.md section 3.2): on by default whenever codes can be emailed.
  const secondFactor = new EmailSecondFactor({
    db: cluster,
    audit,
    mailer: () => mail.codeSender(),
    enabled: () => opts.config.values.emailSecondFactor !== false,
  });
  settingsService.useCodeMailStatus(() => mail.codeUnavailable());
  const listenAddress = opts.listen ?? (cfg.listen as string);
  // Off, nothing listens on the network at all: only the proxy listener and the admin socket (reaching.md section 1).
  const directOn = cfg.directListener !== false;
  const directOrigins = (): string[] =>
    directOn ? ownOrigins(listenAddress, directScheme(), networkInterfaces()) : [];
  // Where the direct listener really bound (differs from the configured address when that asks for port 0).
  let boundListen: string | undefined;
  // What the direct listener serves: HTTPS when TurnPanel holds the certificate, never when Caddy in front does.
  const directScheme = (): "http" | "https" =>
    cfg.httpsMode && cfg.httpsMode !== "off" && !cfg.caddyAdmin ? "https" : "http";
  // Caddy answers on port 80 for every address of this machine (reaching.md section 2).
  const frontOrigins = (): string[] =>
    cfg.caddyAdmin ? ownOrigins("0.0.0.0:80", "http", networkInterfaces()).map((o) => new URL(o).origin) : [];
  const publicAddress = new PublicAddress({
    domain: () => cfg.publicUrl,
    tunnel: () => (cfg.airGap ? undefined : settingsParts?.tunnel.status()),
    tunnelDomains: () => settingsParts?.tunnel.activeDomains() ?? [],
    preferred: () => settingsService.primaryAddress(),
    listen: () => boundListen ?? listenAddress,
    scheme: directScheme,
    front: () => Boolean(cfg.caddyAdmin),
    direct: () => directOn,
  });
  const publicUrl = () => publicAddress.url();
  // Better Auth's base URL is fixed at start, so it takes the address as it is now; sign-in itself accepts every address.
  const authBaseUrl = cfg.publicUrl ?? `http://${listenAddress.replace(/^0\.0\.0\.0:/, "127.0.0.1:")}`;

  // Some of what sign-in accepts (the tunnel, the bound listener) is built after the auth object, and Better Auth asks
  // for the list while it starts, so what isn't there yet is left out until it is.
  let settingsParts: ReturnType<typeof composeSettings> | undefined;
  /**
   * Whether the organization moved away from this machine (migration.md section 6): its spaces and automations stay
   * stopped, also after a restart (found 2026-11-13: a moved source restarted, started its space again and ran its
   * automation every minute beside the target). Set once the move's parts exist.
   */
  let movedAway = () => false;
  let boundOrigin: string | undefined;
  let boundListener: BoundListener | undefined;
  // Ending a session ends the streams it opened (identity.md section 4); the stream server is made further down.
  let sessionsEnded = (_personId: string): void => {};
  const auth = createAuth({
    db: cluster,
    baseURL: authBaseUrl,
    // Every address the workspace answers on, and any `*.localhost` name for development: a passkey is made on the host the
    // browser is on (identity.md section 3), and routes.ts decides which of those hosts may hold one.
    hosts: () => [...signInOrigins().map((o) => new URL(o).host), "*.localhost", "*.localhost:*"],
    secret: derive(key, "sessions").toString("base64url"),
    audit,
    smtp: () => mail.codeSender(),
    secondFactor,
    variant: () => opts.config.values.variant,
    methods: () => opts.config.values,
    trustedOrigins: () => [...directOrigins(), ...signInOrigins()],
    onSessionEnded: ({ userId }) => sessionsEnded(userId),
  });
  const identity: IdentityContext = {
    db: cluster,
    auth,
    audit,
    secondFactor,
    sessionsEnded: (personId) => sessionsEnded(personId),
  };
  // The admin who connects a TurnPanel account is linked to it for Sign in with TurnPanel (identity.md section 3.1).
  account.useConnectedHook(({ by, userId, email }) => {
    if (userId)
      linkConnectingAdmin(identity, {
        personId: by,
        account: {
          userId,
          email,
          name: email,
        },
      });
  });
  const signInOrigins = (): string[] => {
    const tunnel = settingsParts?.tunnel.status().address;
    const address = publicAddress.current();
    return [
      ...(cfg.publicUrl ? [new URL(cfg.publicUrl).origin] : []),
      // Without a direct listener the local address is loopback that answers nothing, so it is no origin.
      ...(directOn || address.source !== "local" ? [new URL(address.url).origin] : []),
      ...directOrigins(),
      ...frontOrigins(),
      ...(tunnel ? [`https://${tunnel}`] : []),
      // The organization's own domains the tunnel serves (paid for and active).
      ...(settingsParts?.tunnel.activeDomains() ?? []).map((d) => `https://${d}`),
      // Where the direct listener actually bound, which differs from the configured address when that asks for port 0.
      ...(boundOrigin ? [boundOrigin] : []),
    ];
  };
  const hostLauncher = new HostLauncher(opts.hostEnv ?? {}, {
    // Programs a run left behind on this machine are stopped when the next one starts.
    registry: join(dataDir, "node", "run", "host-processes.json"),
  });
  const shortIdOf = (personId: string) =>
    cluster.get<{
      short_id: string;
    }>("select short_id from people where user_id = ?", [personId])?.short_id ?? "unknown";
  const linuxUserOf = (personId: string) =>
    personId === SPACE_OWNER ? SPACE_RUNNER_USER : `m-${shortIdOf(personId)}`;
  const personName = (id: string) =>
    personDisplayName(
      cluster.get<{
        name: string;
      }>(`select "name" from "user" where "id" = ?`, [id])?.name,
      opts.config.values.variant === "personal",
    );

  // Computer and local spaces have no VM, so their processes call the server on a loopback listener that takes job tokens.
  let superInternalPort = 0;
  const superUrl = () => `http://127.0.0.1:${superInternalPort}`;
  let appRef: ReturnType<typeof createApp> | undefined;
  const manager = new SpaceManager({
    movingFromHere: (id) => clusterParts?.service.moves.movingFromHere(id) ?? false,
    dataDir,
    store,
    contexts,
    hub,
    audit,
    hostAccess: () => cfg.hostAccess !== false,
    localNodeId: node.id,
    runtime,
    imageVersion: () => settingsParts?.images.currentSync() ?? imageVersion(opts.config),
    latestImage: async () => settingsParts?.images.current() ?? null,
    // A configured image file stands for every version; otherwise a version is there when its file is.
    hasImage: (version) =>
      !settingsParts ||
      Boolean(opts.config.values.baseImage) ||
      existsSync(settingsParts.images.pathOf(version)),
    // A space waiting for its image starts the download now instead of at the next retry (base-image.md section 5).
    needImage: () => void settingsParts?.images.ensure(),
    // A closed host shares none of its folders, including any shared before it was closed.
    folders: (spaceId) => (cfg.hostAccess === false ? [] : (spaceFolders?.spec(spaceId) ?? [])),
    dataDirOf: (space) => layout.dir(space.id),
    beforeDelete: closeSpaceParts,
    cleanupLog: (message, error) => (error ? problem(message, error) : log(message)),
    hostLauncher,
    guestLauncher: (spaceId) => guestLauncher(spaceId),
    hooks: {
      beforeEnsure: async (space) => void (await egress?.beforeEnsure(space)),
      afterEnsure: async (space) => {
        await egress?.afterEnsure(space);
      },
      afterRunning: async (space) => {
        if (space.sandbox === "container")
          await packages(space.id, "sync").catch((e) => problem("Could not apply system packages", e));
        // A space that starts (every space does when TurnPanel starts after an update) brings its harnesses to the
        // versions this TurnPanel pins (harnesses.md section 6, "Updates").
        await bringHarnessesCurrent?.(space.id);
      },
    },
    log: (space, error) =>
      nodeLog.error(`Space ${space.name} couldn't start: ${error.message}`, {
        space: space.id,
      }),
  });
  let spaceFolders: SpaceFolders | undefined;
  // Set once the harnesses are composed below; a space that starts before then is brought current by its first job.
  let bringHarnessesCurrent: ((spaceId: string, harness?: string) => Promise<void>) | undefined;

  // The one owner of making members' Linux users in VMs: jobs, terminals and files all go through it.
  const guestUsers = new GuestUsers((spaceId, user) => {
    // The VM's own setup makes `space-runner` (guest-agent.md §4); a host-mode agent needs it ensured.
    if (user === SPACE_RUNNER_USER)
      return {
        uid: SPACE_RUNNER_UID,
        displayName: "Space runner",
      };
    const personId = cluster.get<{
      user_id: string;
    }>("select user_id from people where 'm-' || short_id = ?", [user])?.user_id;
    if (!personId) throw new Error(`No person has the Linux user ${user}`);
    return {
      uid: linuxUserFor(contexts().get(spaceId).db, personId, user).uid,
      displayName: personName(personId),
    };
  });
  const guestLaunchers = new Map<string, ProcessLauncher>();
  const guestLauncher = (spaceId: string): ProcessLauncher => {
    if (!runtime) throw new Error("This node has no space runtime.");
    let launcher = guestLaunchers.get(spaceId);
    if (!launcher) {
      const guest = new GuestLauncher(() => runtime.agent(spaceId), guestUsers.forSpace(spaceId));
      launcher = egress ? egress.wrapLauncher(guest) : guest;
      guestLaunchers.set(spaceId, launcher);
    }
    return launcher;
  };
  const packages = packageRuntime({
    runtime,
    path: layout.envFilePath,
    host: onHost,
    offline: (id) => cfg.airGap === true || store.get(id)?.networkPolicy.mode !== "open",
    legacy: (id) =>
      applyEnvironment(runtime, layout, id, (e) => problem("Could not apply the legacy environment", e)),
  });
  const envChanged = (id: string) => {
    if (!onHost(id)) void packages(id, "sync").catch((e) => problem("Could not apply the environment", e));
  };

  // What a job's calls leave for a person to decide (an app install, an automation's consent), kept as job events.
  const requests = new RequestService({
    space: (id) => spaceCtx(id),
  });
  registerRequestTools(registry, {
    requests,
  });
  // A Director's call to a `confirm` tool waits as a card on its Director job (director.md §4.1).
  registry.onDirectorConfirm({
    prepare: async (call) => directorParts?.modes.prepare(call),
    confirm: ({ principal, tool, spaceId, input, inputHash, summary, permission }) => {
      if (!principal.directorSpaceId || !principal.jobId)
        throw new ApiError("unavailable", "This Director has no conversation to ask its person in.");
      // The same call again is the same card: the person isn't told twice.
      const waiting = requests
        .pending(principal.directorSpaceId, "director_confirm", inputHash)
        .some((p) => p.jobId === principal.jobId);
      const requestId = requests.open(principal.directorSpaceId, principal.jobId, {
        kind: "director_confirm",
        tool: tool.name,
        ...(spaceId ? { spaceId } : {}),
        summary,
        input,
        inputHash,
        ...(permission ? { permission } : {}),
      });
      if (principal.personId && !waiting) directorParts?.confirmOpened(principal.personId, summary);
      return requestId;
    },
  });
  // Host Chromium renders app tests.
  const hostChromium = createHostChromium({ config: opts.config, dataDir, log });
  const apps = composeApps({
    requests,
    registry: routed,
    broker,
    hub,
    config: opts.config,
    dataDir,
    layout,
    hostChromium,
    secretKey: key,
    audit,
    space: (id) => spaceCtx(id),
    displayName: personName,
    jobOfRun: (spaceId, runId) => automations.forSpace(spaceId).store.run(runId)?.job_id ?? undefined,
    tokens,
    launcher: (id) => manager.launcher(id),
    apiUrl: (id) => apiUrl(id),
    onHost,
    // A tool program runs as the space, so it gets what a run of the space gets (apps.md §6).
    prepareProgram: (spaceId, run) =>
      deliverSecrets({
        spaceId,
        ownerId: SPACE_OWNER,
        runId: run.runId,
        user: run.user,
        launcher: manager.launcher(spaceId),
      }),
    // An app is copied through this node's folders, so both spaces have to be kept here (apps.md section 3b).
    otherSpace: (spaceId) => {
      const space = store.get(spaceId);
      if (!space) return undefined;
      if (space.archivedAt)
        return {
          name: space.name,
          problem: `${space.name} is archived. Restore it before copying apps into it.`,
        };
      if (space.homeNodeId !== node.id)
        return {
          name: space.name,
          problem: `${space.name} runs on another computer in this cluster, and apps can only be copied between spaces on the same computer for now. Move one of the spaces first.`,
        };
      return {
        name: space.name,
      };
    },
    secretNames: (spaceId) => [
      ...secrets.spaceSecrets
        .secrets(spaceId)
        .list()
        .filter((r) => r.scope === "space")
        .map((r) => r.name),
      ...secrets.spaceSecrets
        .vars(spaceId)
        .list()
        .filter((r) => r.scope === "space")
        .map((r) => r.name),
    ],
  });
  const notifications = composeNotifications({
    registry,
    broker,
    cluster,
    hub,
    config: opts.config,
    workspaceSecrets: secrets.workspaceSecrets,
    publicUrl,
    mail: () => mail.sender(),
    onDirectorTaskResolved: (personId, task) => director?.service.inboxTaskResolved(personId, task),
    job: (spaceId, jobId) => {
      try {
        const job = spaceCtx(spaceId).jobs.get(jobId);
        return {
          ownerId: job.ownerId,
          title: job.title,
          subagent: job.origin?.kind === "harness_subagent",
          autoAllowing: (approvalId: string) => spaceCtx(spaceId).jobs.autoAllowing(jobId, approvalId),
          director: directorParts?.service.isDirectorJob(spaceId, jobId) ?? false,
        };
      } catch {
        return undefined;
      }
    },
  });
  const mayManageServices = (spaceId: string, personId: string) => {
    const role = broker.effectiveSpaceRole(personId, spaceId);
    return role === "member" || role === "admin";
  };
  directorParts = composeDirector({
    broker,
    mayManageServices,
    relayWake: async (home, wake) => {
      if (!clusterParts) return false;
      return (await clusterParts.service.nodeLinks.request(home, "director.wake", wake, 15000)) === true;
    },
    wakeError: (error) => unexpected("Director wake-up", error),
    cluster,
    registry,
    route: (req) => routed.call(req),
    store,
    nodeId: node.id,
    bringUp: (space) => manager.bringUp(space),
    destroySpace: (space) => manager.destroy(space),
    space: (id) => spaceCtx(id),
    requests,
    workspaceRole: (id) => facts.workspaceRole(id),
    hostAccess: () => cfg.hostAccess !== false,
    organizationOn: () => opts.config.values.director !== false,
    personName,
    installed: (id, harness) => harness === "pi" || installedHarnesses(spaceCtx(id).db).has(harness),
    notifications: notifications.service,
    audit,
    hub,
    localSpaces: () =>
      store
        .all({ includeArchived: false })
        .filter((s) => s.homeNodeId === node.id)
        .map((s) => ({
          id: s.id,
          kind: s.kind,
          ownerPersonId: s.ownerPersonId ?? null,
          db: spaceCtx(s.id).db,
        })),
    viewing: (personId, spaceId, jobId) =>
      streamRef?.presence.people(spaceId).some((p) => p.personId === personId && p.jobId === jobId) ?? false,
    spaceName: (id) => store.get(id)?.name,
  });
  const director = directorParts;
  broker.publicRead = director.launch.publicRead;
  const { models } = composeModels({
    registry,
    broker,
    cluster,
    hub,
    config: opts.config,
    dataDir,
    node,
    hostEnv: opts.hostEnv ?? {},
    store,
    runtime,
    spaceSecrets: secrets.spaceSecrets,
    workspaceSecrets: secrets.workspaceSecrets,
    account,
    addon: addon.client,
    audit,
    space: (id) => spaceCtx(id),
    jobEvent: (spaceId, jobId, draft) => {
      try {
        spaceCtx(spaceId).events.append(jobId, [draft as never]);
      } catch {
        // The job is gone or its space is closing; there is nobody to tell.
      }
    },
    log: (line) => nodeLog.child("models").info(line),
  });
  registry.implement(settingsTools.reachingAddress, () => publicAddress.current());
  registry.implement(settingsTools.reachingSetAddress, ({ url }, { principal }) => {
    if (!publicAddress.current().options.some((option) => option.url === url))
      throw new ApiError(
        "invalid_input",
        "That address is no longer available. Choose an address from the list.",
      );
    settingsService.setPrimaryAddress(url, principal);
    return publicAddress.current();
  });
  settingsParts = composeSettings({
    registry,
    node: {
      id: node.id,
      name: node.name,
    },
    config: opts.config,
    dataDir,
    cluster,
    hub,
    secrets: secrets.workspaceSecrets,
    audit,
    account,
    addon,
    mail,
    settings: settingsService,
    settingsHooks,
    runtime,
    models,
    store,
    version: SERVER_VERSION,
    harnessKinds: () => installedHarnessKinds(localSpaceDatabases()),
    // The telemetry service is made just below; this is only asked once the server is serving.
    telemetryEnvelope: () => telemetry.envelope(),
    proxyListener: defaultProxySocket(dataDir, cfg.proxySocket),
    // The cluster decides the front door (reaching.md §3); a node on its own is its own front door.
    isFrontDoor: () => clusterParts?.service.isFrontDoor() ?? true,
    closeOutsideConnections: () => egress?.egress.dropConnections(),
    ...(opts.outside
      ? {
          overrides: {
            ...(opts.outside.fetch
              ? {
                  fetch: opts.outside.fetch,
                }
              : {}),
            ...(opts.outside.imageKeys
              ? {
                  imageKeys: opts.outside.imageKeys,
                }
              : {}),
          },
        }
      : {}),
  });

  /** The databases of the spaces this node hosts. One that won't open is left out; Health reports it. */
  function* localSpaceDatabases() {
    for (const space of store.all({ includeArchived: false })) {
      if (space.homeNodeId !== node.id) continue;
      try {
        yield spaceCtx(space.id).db;
      } catch (err) {
        log(`Telemetry left out a space it couldn't open: ${(err as Error).message}`);
      }
    }
  }

  // Product events: counts only, delivered through the add-on or a deployment's own collector (addon.md §9).
  const telemetryLinked = () =>
    opts.config.values.telemetryLink === true && account.info.features.telemetryLink.available;
  const telemetry = new TelemetryService({
    config: opts.config,
    addon: addon.client,
    dataDir,
    build: {
      version: SERVER_VERSION,
      edition: edition(),
      os: process.platform,
      arch: process.arch,
    },
    accountToken: async () => (telemetryLinked() ? await account.deviceToken() : undefined),
    accountLinked: telemetryLinked,
    consent: () => settingsService.telemetryConsent(),
    log: (line) => nodeLog.child("telemetry").info(line),
    facts: () =>
      previewTelemetry(settingsParts.telemetryFacts()).events.map((e) => ({
        name: e.name,
        props: e.properties,
      })),
    ...(opts.outside?.fetch
      ? {
          fetch: opts.outside.fetch,
        }
      : {}),
  });
  settingsService.useTelemetryStatus(() => telemetry.status());
  audit.onEvent((e) => {
    if (e.outcome !== "success") return;
    if (e.action === "space.created" || e.action === "job.started") telemetry.emit(e.action);
    // The onboarding funnel: which page, and whether it was done or skipped. Nothing typed on it.
    if (e.action === "onboarding.step") {
      const { step, status } = (e.details ?? {}) as { step?: unknown; status?: unknown };
      telemetry.emit(e.action, { step: String(step), outcome: String(status) });
    }
  });
  const githubAccounts = new GithubAccounts(
    cluster,
    secrets.personSecrets,
    () => new Date(),
    (personId) => {
      for (const id of spaces?.openIds() ?? []) spaces?.get(id).jobs.githubChanged(personId);
    },
  );
  const githubCli = new GithubCli(opts.config, secrets.personSecrets);
  // A person's several accounts with a harness or GitHub: the one in use stays where it always was (the harness
  // account above, the GH_TOKEN secret), the others wait sealed beside it (harnesses.md §6, "Several accounts").
  const savedAccounts = new SavedAccounts(
    cluster,
    () => secrets.dataKey.get(),
    accountPorts({
      harnessAccounts,
      broker: credentialBroker,
      github: githubAccounts,
      forgetGithub: (personId, secretId) => githubCli.remove(personId, secretId),
    }),
  );
  registerSavedAccountTools(registry, savedAccounts);
  // A switch (the person's or automatic switching's) shows at once wherever their accounts are listed.
  savedAccounts.onChange(({ personId, service }) => {
    hub.publish("workspace:accounts", { type: "account.changed", personId, service });
    if (service === "github") githubSelections.changedOwner(personId);
  });
  /**
   * What a job or a program run gets of the space's and its person's secrets (secrets.md §1), the same for both:
   * the files written for `user` (removed with the processes keyed by `key`), the proxy bindings, and the
   * environment with git set up for a GitHub token (secrets.md §6). The values come back for redaction.
   */
  const deliverSecrets = async (o: {
    spaceId: string;
    ownerId: string;
    jobId?: string;
    runId?: string;
    terminalId?: string;
    /** A service's start (services.md): its files and bindings go with that process. */
    serviceKey?: string;
    removeWithJob?: string;
    user: string;
    launcher: {
      writeFile: ProcessLauncher["writeFile"];
    };
  }): Promise<{
    env: Record<string, string>;
    redact: {
      name: string;
      value: string;
    }[];
  }> => {
    const key = o.jobId ?? o.runId ?? o.terminalId ?? o.serviceKey ?? "";
    const delivered = secrets.delivery.deliver({
      spaceId: o.spaceId,
      ownerId: o.ownerId,
      ...(o.jobId
        ? {
            jobId: o.jobId,
          }
        : {}),
      ...(o.runId
        ? {
            runId: o.runId,
          }
        : {}),
      ...(o.terminalId
        ? {
            terminalId: o.terminalId,
          }
        : {}),
    });
    for (const file of delivered.files) {
      await o.launcher.writeFile({
        user: o.user,
        path: file.path,
        bytes: Buffer.from(file.content),
        mode: file.mode,
        removeWithJob: o.removeWithJob ?? key,
      });
    }
    const trust = egress?.prepareJob(o.spaceId, key, delivered.proxy) ?? {};
    // A GitHub token that reaches the process is git's too; commits are the person's GitHub account in a VM, where
    // the home has no git identity of its own (secrets.md §6).
    const selectedMeta =
      o.ownerId !== SPACE_OWNER ? githubSelections.metadata(o.spaceId, o.ownerId) : undefined;
    const github =
      selectedMeta && typeof selectedMeta.id === "number" && typeof selectedMeta.login === "string"
        ? {
            githubId: selectedMeta.id,
            login: selectedMeta.login,
            name: typeof selectedMeta.name === "string" ? selectedMeta.name : null,
          }
        : githubAccounts.get(o.ownerId);
    if (o.terminalId && o.ownerId !== SPACE_OWNER) {
      await prepareGithubTerminal({
        personId: o.ownerId,
        spaceId: o.spaceId,
        env: delivered.env,
        redact: delivered.redact,
        accounts: githubAccounts,
        selections: githubSelections,
        client: githubClient,
        cli: githubCli,
      });
    }
    // Use the release's private bundle on Computer without installing software into the host system.
    const hostGh = opts.config.values.githubBinary;
    if (onHost(o.spaceId) && hostGh && isAbsolute(hostGh))
      delivered.env.PATH = `${dirname(hostGh)}${delimiter}${delivered.env.PATH ?? opts.hostEnv?.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`;
    // Terminals have no TurnPanel job/run bearer credential; keep their existing environment delivery.
    if ((!o.jobId && !o.runId) || o.ownerId === SPACE_OWNER)
      return {
        env: {
          ...trust,
          ...delivered.env,
          ...gitEnvFor(
            delivered.env,
            github ? githubIdentity(github) : undefined,
            undefined,
            new GithubClient(opts.config).host(),
          ),
        },
        redact: delivered.redact,
      };
    const runtime = await installGithubRuntime({
      launcher: o.launcher,
      user: o.user,
      directory: githubRuntimeDirectory({
        key,
        user: o.user,
        hostDir: onHost(o.spaceId) ? layout.dir(o.spaceId) : undefined,
      }),
      lifetime: key,
      binary: onHost(o.spaceId) ? opts.config.values.githubBinary : undefined,
    });
    // Leave no launch-time token that can override the live credential helper after rotation/removal.
    delete delivered.env.GH_TOKEN;
    delete delivered.env.GITHUB_TOKEN;
    const git = gitEnvFor(
      delivered.env,
      github && !onHost(o.spaceId) ? githubIdentity(github) : undefined,
      runtime.helper,
      new GithubClient(opts.config).host(),
    );
    return {
      env: {
        ...trust,
        ...delivered.env,
        ...git,
        TURNPANEL_GITHUB_HOST: new GithubClient(opts.config).host(),
        GH_TOKEN: "",
        GITHUB_TOKEN: "",
        PATH: `${runtime.bin}${onHost(o.spaceId) ? delimiter : ":"}${delivered.env.PATH ?? (onHost(o.spaceId) ? opts.hostEnv?.PATH : undefined) ?? "/usr/local/bin:/usr/bin:/bin"}`,
      },
      redact: delivered.redact,
    };
  };
  const githubClient = new GithubClient(opts.config);
  const githubSelections = new GithubSelections(
    cluster,
    githubAccounts,
    savedAccounts,
    (spaceId, personId) => {
      if (spaces?.openIds().includes(spaceId)) spaces.get(spaceId).jobs.githubChanged(personId);
    },
  );
  const githubDevice = new GithubDeviceFlow(
    new GithubOAuth(opts.config),
    async (personId, result, newAccount, accountId, isCurrent) => {
      const user = await githubClient.user(result.token);
      if (!isCurrent()) throw new ApiError("conflict", "GitHub sign-in was cancelled.");
      if (accountId) {
        const meta = savedAccounts.metadata(personId, "github", accountId);
        if (meta.id !== user.id || (meta.host && meta.host !== user.host))
          throw new ApiError(
            "invalid_input",
            "Reconnect with the same GitHub account, or use Add account for another login.",
          );
      }
      cluster.transaction(() => {
        const previousAccount = accountId ? savedAccounts.metadata(personId, "github", accountId) : undefined;
        const connected = { ...user, method: "device" as const };
        if (accountId) {
          savedAccounts.replace(personId, "github", accountId, {
            bytes: Buffer.from(result.token),
            accountLabel: user.login,
            meta: { ...connected },
          });
          if (typeof previousAccount?.cliSecretId === "string")
            githubCli.remove(personId, previousAccount.cliSecretId);
        } else {
          const previousCli = !newAccount ? githubAccounts.current(personId)?.user.cliSecretId : undefined;
          const stashed = newAccount ? savedAccounts.stashActive(personId, "github") : undefined;
          try {
            githubAccounts.save({ personId, token: result.token, user: connected });
            if (previousCli) githubCli.remove(personId, previousCli);
          } catch (error) {
            if (stashed) savedAccounts.unstash(stashed);
            throw error;
          }
        }
      });
      audit.record({
        actor: { type: "person", id: personId },
        action: "github.signed_in",
        outcome: "success",
        target: { type: "github_account", id: personId },
      });
      return user.login;
    },
  );
  const beforeGithubAirGap = settingsHooks.airGapChanged;
  settingsHooks.airGapChanged = async (enabled) => {
    if (enabled) {
      await githubDevice.close();
      await githubCli.close();
    }
    await beforeGithubAirGap(enabled);
  };
  registerGithubTools(registry, {
    accounts: githubAccounts,
    client: githubClient,
    savedAccounts,
    selections: githubSelections,
    device: githubDevice,
    forgetCli: (personId, secretId) => githubCli.remove(personId, secretId),
    requestSignIn: (ctx, state) => {
      if (!ctx.spaceId || !ctx.principal.jobId || !ctx.principal.personId) return;
      const jobs = spaces?.get(ctx.spaceId).jobs;
      if (jobs)
        void requestGithubSignIn({
          personId: ctx.principal.personId,
          spaceId: ctx.spaceId,
          jobId: ctx.principal.jobId,
          state,
          flow: githubDevice,
          jobs,
        }).catch(() => {});
    },
  });
  const harnesses = composeHarnesses({
    route: (req) => routed.call(req),
    installPolicy: (id) => {
      if (onHost(id)) return "host";
      const s = store.get(id);
      const caps = runtime?.capabilities();
      if (!s || !(s.sandbox === "container" ? caps?.containers : caps?.vms)) return "unsupported";
      return s.networkPolicy.mode === "offline" ? "offline" : "open";
    },
    registry,
    log: (line) => nodeLog.error(line),
    layout,
    models,
    onHost,
    modelsUrl: (spaceId) => (onHost(spaceId) ? superUrl() : "http://models.turnpanel.internal"),
    space: (id) => spaceCtx(id),
    launcher: (id) => manager.launcher(id),
    linuxUser: linuxUserOf,
    isSpaceAdmin: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId) === "admin",
    members: (spaceId) =>
      cluster
        .all<{
          user_id: string;
        }>("select user_id from space_members where space_id = ?", [spaceId])
        .map((r) => r.user_id),
    envChanged,
    accounts: harnessAccounts,
    broker: credentialBroker,
    claudeUsage: new ClaudeUsageApi({
      config: opts.config,
    }),
    latestReleases: new LatestReleases(npmLatestLookup({ config: opts.config })),
    antigravityUsage: (file) => {
      const answer = endpoint("antigravityQuota", opts.config);
      return "off" in answer
        ? Promise.resolve({ kind: "unavailable", reason: "outside calls are off (air-gapped)" })
        : readAntigravityUsage({ url: answer.url, file, now: Date.now(), timeoutMs: 15_000 });
    },
    // One reading per account serves every tab and device: a newer one tells their widgets to read it again.
    usageSnapshots: new UsageSnapshots(cluster),
    usageFetched: (personId, harness) =>
      hub.publish("workspace:accounts", {
        type: "usage.changed",
        personId,
        harness,
      }),
    personSecrets: secrets.personSecrets,
    savedAccounts,
    // A sign-in runs where the harness is installed: a space on this node the person can start jobs in, those on
    // the host first since they need no VM running.
    signInSpaces: (personId) =>
      store
        .all({
          includeArchived: false,
        })
        .filter((s) => s.homeNodeId === node.id)
        .filter((s) => {
          const role = broker.effectiveSpaceRole(personId, s.id);
          return role !== undefined && role !== "viewer";
        })
        .sort((a, b) => Number(onHost(b.id)) - Number(onHost(a.id)))
        .map((s) => ({
          id: s.id,
          name: s.name,
        })),
    // An API-key harness's status check sees which key variables a job would get, never their values.
    keyEnv: (spaceId, personId) => secrets.delivery.keyEnv(spaceId, personId),
    // A VM's login callback is forwarded from the node's loopback; the egress parts exist once VMs do.
    loginCallbacks: {
      forward: (spaceId, port) => {
        if (!egress)
          throw new ApiError("conflict", "This node has no space VMs, so there is no callback to forward.");
        return egress.loginCallbacks.forward(spaceId, port);
      },
    },
    versionUser: SPACE_RUNNER_USER,
    ...(opts.adapters
      ? {
          override: opts.adapters,
        }
      : {}),
  });
  bringHarnessesCurrent = harnesses.bringCurrent;
  const apiUrl = (spaceId: string) => (onHost(spaceId) ? superUrl() : "http://turnpanel.internal");
  const integrations = composeIntegrations({
    registry,
    config: opts.config,
    cluster,
    store,
    nodeId: node.id,
    spaceDb: (id) => spaceCtx(id).db,
    spaceSecrets: secrets.spaceSecrets,
    launcher: (id) => manager.launcher(id),
    workdir: (id) => (onHost(id) ? layout.folder(id) : "/space"),
    linuxUser: linuxUserOf,
    audit,
    publicUrl,
    notifications: notifications.service,
    identity,
    app: () => appRef,
    spaceRole: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId),
    jobs: (id) => spaceCtx(id).jobs,
  });
  const automations = composeAutomations({
    onSpaceEvent: (spaceId, event) => director.selfWakes.event(spaceId, event),
    paused: () => movedAway(),
    closed: hostClosed,
    ...(runtime
      ? {
          runtime,
        }
      : {}),
    ensureAutomationUser: async (spaceId) => {
      if (runtime) await guestUsers.ensure(spaceId, runtime.agent(spaceId), "space-runner");
    },
    requests,
    registry,
    broker,
    cluster,
    hub,
    store,
    layout,
    tokens,
    secretKey: () => secrets.nodeKey.get(),
    nodeId: node.id,
    onHost,
    space: (id) => spaceCtx(id),
    launcher: (id) => manager.launcher(id),
    apiUrl,
    // A program run gets the same secrets a job of the same person (or of the space) would.
    prepareRun: (spaceId, run) =>
      deliverSecrets({
        spaceId,
        ownerId: run.ownerId,
        runId: run.runId,
        user: run.user,
        launcher: manager.launcher(spaceId),
      }),
    notifications: notifications.service,
    audit,
    log: (line) => nodeLog.warn(line),
  });
  // Long-lived processes the space keeps running, outside any job (services.md).
  const services = composeServices({
    isContainer: (id) => store.get(id)?.sandbox === "container",
    personForRunAs: (shortId) =>
      cluster.get<{ user_id: string }>(
        "select user_id from people where short_id = ? and removed_at is null",
        [shortId],
      )?.user_id,
    mayActAs: mayManageServices,
    director: director.service,
    registry,
    hub,
    layout,
    apiUrl,
    tokens,
    ...(runtime ? { runtime } : {}),
    onHost,
    closed: (spaceId) => {
      const space = store.get(spaceId);
      return (
        !space ||
        space.archivedAt != null ||
        space.homeNodeId !== node.id ||
        hostClosed(spaceId) ||
        movedAway()
      );
    },
    space: (id) => spaceCtx(id),
    launcher: (id) => manager.launcher(id),
    asUser: (id) => guestUsers.forSpace(id),
    shortIdOf: (personId) =>
      cluster.get<{ short_id: string }>("select short_id from people where user_id = ?", [personId])
        ?.short_id,
    personName: (personId) => personName(personId),
    jobTitle: (spaceId, jobId) =>
      spaceCtx(spaceId).db.get<{ title: string | null }>("select title from jobs where id = ?", [jobId])
        ?.title ?? null,
    // The space's variables and secrets, never a person's: a service outlives the job that made it.
    prepare: (spaceId, p) =>
      deliverSecrets({
        spaceId,
        ownerId: SPACE_OWNER,
        serviceKey: p.key,
        user: p.user,
        launcher: manager.launcher(spaceId),
      }),
    redactions: (spaceId) => secrets.delivery.redactions(spaceId, SPACE_OWNER),
    notifications: notifications.service,
    log: (line) => nodeLog.warn(line),
  });
  const backgroundModelTokens = new Map<
    string,
    { spaceId: string; personId: string; model: string; expiresAt: number }
  >();
  const canRunBackgroundAgent = (spaceId: string, agent: spaceTools.BackgroundAgent): boolean => {
    const entry = findHarness(agent.harness);
    if (!entry || broker.effectiveSpaceRole(agent.personId, spaceId) !== "admin") return false;
    if (entry.id === "pi") return true;
    if (!installedHarnesses(spaceCtx(spaceId).db).has(entry.id)) return false;
    const account = harnessAccounts.get(
      agent.personId,
      entry.id,
      accountScopeOf(entry) === "person" ? EVERY_SPACE : spaceId,
    );
    return account?.state === "signed_in" && (!entry.login.credential || account.hasCredential);
  };
  const agentModel = (spaceId: string, agent: spaceTools.BackgroundAgent, timeoutMs?: number) => ({
    complete: async (prompt: string, onUsage?: (usage: BackgroundUsage) => void) => {
      const entry = findHarness(agent.harness);
      const adapter = harnesses.adapters(spaceId).get(agent.harness);
      if (!entry || !adapter || !canRunBackgroundAgent(spaceId, agent))
        throw new ApiError(
          "unavailable",
          "The background agent needs an installed agent and an authorized space admin.",
        );
      const user = linuxUserOf(agent.personId);
      const path = onHost(spaceId) ? join : posix.join;
      const memberHome = layout.home(spaceId, user);
      const home = path(memberHome, ".turnpanel-background");
      const launcher = credentialBroker.wrap(manager.launcher(spaceId), {
        personId: agent.personId,
        spaceId,
        entry,
        user,
        home,
      });
      const workdir = path(home, "work");
      const env: Record<string, string> = { HOME: home };
      if (entry.id === "codex") env.CODEX_HOME = path(home, ".codex");
      if (entry.id === "opencode") {
        // OpenCode keeps its subscription in the space's data directory.
        env.XDG_DATA_HOME = path(memberHome, ".local", "share");
        env.XDG_CONFIG_HOME = path(home, ".config");
        env.XDG_STATE_HOME = path(home, ".local", "state");
        env.XDG_CACHE_HOME = path(home, ".cache");
      }
      let model = agent.model;
      if (entry.id === "pi" && !model) {
        const { items } = await models.service.list({ spaceId });
        model = items.find((item) => item.state === "available" || item.state === "loaded")?.id ?? null;
        if (!model) throw new ApiError("unavailable", "Pi needs an available model for background work.");
      }
      await launcher.writeFile({ user, path: path(workdir, ".keep"), bytes: new Uint8Array(), mode: 0o600 });
      const credential = entry.id === "pi" && model ? randomUUID() : undefined;
      if (credential && model) {
        backgroundModelTokens.set(credential, {
          spaceId,
          personId: agent.personId,
          model,
          expiresAt: Date.now() + (timeoutMs ?? 90_000),
        });
        env.TURNPANEL_TOKEN = credential;
      }
      try {
        const reply = await completeWithAgent(
          adapter,
          {
            spaceId,
            user,
            home,
            launcher,
            workdir,
            env,
            spaceRuntime: onHost(spaceId) ? "host" : (store.get(spaceId)?.sandbox ?? "vm"),
            permissionMode: ["claude-code", "cursor", "opencode"].includes(entry.id)
              ? "plan"
              : entry.defaultPermissionMode,
            ...(model ? { model } : {}),
            ...(agent.modelOptions ? { modelOptions: agent.modelOptions } : {}),
          },
          prompt,
          timeoutMs,
          onUsage,
        );
        return createRedactor(credentialBroker.redactions(agent.personId, entry)).redactText(reply).text;
      } finally {
        if (credential) backgroundModelTokens.delete(credential);
      }
    },
  });
  const knowledge = composeKnowledge({
    registry,
    hub,
    broker,
    layout,
    audit,
    spaceSecrets: secrets.spaceSecrets,
    models,
    agentModel,
    ...(opts.learningDebounceMs !== undefined ? { learningDebounceMs: opts.learningDebounceMs } : {}),
    space: (id) => spaceCtx(id),
    transcript: (spaceId, jobId) => spaceCtx(spaceId).events.read(jobId, 0, 100_000).events,
    director: {
      owner: (id) => director.service.ownerOf(id),
      active: (person) => director.service.active(person)?.spaceId,
      archivedDelegation: director.archivedDelegation,
      isDirector: (job) => director.service.isDirectorJob(job.spaceId, job.id),
      request: (job) => spaceCtx(job.spaceId).events.latest(job.id, "message.user")?.data.text ?? "",
    },
    learningTurn: (spaceId, jobId, seq) => spaceCtx(spaceId).events.learningTurn(jobId, seq),
    linuxUser: (principal, _spaceId) =>
      principal.personId ? linuxUserOf(principal.personId) : SPACE_RUNNER_USER,
    personUser: linuxUserOf,
    guestUsers,
    onHost,
    job: (spaceId, jobId) => {
      try {
        return spaceCtx(spaceId).jobs.get(jobId);
      } catch {
        return undefined;
      }
    },
    guest: (spaceId) =>
      !onHost(spaceId) && runtime?.status(spaceId) === "running" ? runtime.agent(spaceId) : undefined,
    appMayAccess: apps.mayAccessFiles,
    fileTransferTargetProblem: (spaceId) => {
      const target = store.get(spaceId);
      if (!target) return { code: "not_found", message: "That space doesn't exist." };
      if (target.archivedAt)
        return {
          code: "conflict",
          message: "That space is archived. Restore it before copying files into it.",
        };
      return undefined;
    },
    isRemoteSpace: (spaceId) => {
      const target = store.get(spaceId);
      return Boolean(target && target.homeNodeId !== node.id);
    },
    route: (req) => routed.call(req),
    computer: {
      work: (spaceId) => (onHost(spaceId) ? layout.workdir(spaceId, "/work") : undefined),
      closed: (spaceId) => (onHost(spaceId) ? dataDir : undefined),
    },
    onError: problem,
  });
  registerUsageTools(registry, {
    broker,
    store,
    prices: usagePrices,
    db: (id) => spaceCtx(id).db,
    name: (dimension, id, space) => {
      if (dimension === "harness") return findHarness(id)?.label ?? id;
      if (dimension === "space") return store.get(id)?.name ?? id;
      if (dimension === "user")
        return cluster.get<{ name: string }>('select name from "user" where id=?', [id])?.name ?? id;
      if (dimension === "account")
        return (
          cluster.get<{ name: string }>(
            "select coalesce(name,account_label,id) as name from saved_accounts where id=?",
            [id],
          )?.name ?? id
        );
      if (dimension === "job" || dimension === "root" || dimension === "subagent")
        return (
          spaceCtx(space).db.get<{ title: string | null }>("select title from jobs where id=?", [id])
            ?.title ?? id
        );
      if (dimension === "org") return organizationName(identity) ?? "Organization";
      return id;
    },
    call: (request) => routed.call(request),
  });
  director.waker.listen();
  spaces = new SpaceContexts({
    director: director.launch,
    usageEnvironment: {
      org: boot.workspaceId,
      account: (user, harness) =>
        cluster.get<{ id: string }>(
          "select id from saved_accounts where person_id=? and service=? and active=1",
          [user, harness],
        )?.id,
      price: (model, speed, at, historical) => {
        if (!historical) {
          for (const provider of models.store.listProviders())
            for (const m of provider.models) {
              if (model !== `${provider.name}/${m.id}` || !m.price || speed !== "standard") continue;
              const rates = { input: m.price.inputPerMillion, output: m.price.outputPerMillion };
              usagePrices.observe({ model, speed, effectiveAt: at, rates }, "custom", provider.updatedAt);
            }
        }
        return usagePrices.at(model, speed, at);
      },
    },
    dataDir,
    toolDisplay: (spaceId, jobId, raw, input) => {
      if (
        raw.startsWith("apps.") &&
        input &&
        typeof input === "object" &&
        "appId" in input &&
        typeof input.appId === "string"
      ) {
        const app = apps.service.list(spaceId).find((app) => app.id === input.appId);
        if (app) return { objectName: app.name };
      }
      const identity = normalizeToolName(raw);
      if (identity.source !== "app" && identity.source !== "mcp") return undefined;
      const job = spaceCtx(spaceId).jobs.get(jobId);
      const id = identity.id;
      return registry
        .visibleTo(
          { caller: "job", jobId, personId: job.ownerId, spaces: [spaceId], origin: "internal" },
          spaceId,
        )
        .find((t) => t.name === id)?.display;
    },
    personName,
    log: (line, level) => (level === "error" ? nodeLog.error(line) : nodeLog.info(line)),
    alwaysAllow: () => opts.config.values.alwaysAllow !== false,
    hub,
    tokens,
    adapters: harnesses.adapters,
    spaceRuntime: (spaceId) => (onHost(spaceId) ? "host" : (store.get(spaceId)?.sandbox ?? "vm")),
    spaceImage: (spaceId) => store.get(spaceId)?.imageVersion ?? undefined,
    checkUsage: async (spaceId, job) => {
      if (job.ownerId === SPACE_OWNER) return;
      await registry.call({
        principal: {
          caller: "job",
          jobId: job.id,
          personId: job.ownerId,
          spaces: [spaceId],
          origin: "internal",
        },
        tool: "harnesses.usage",
        space: spaceId,
        input: {
          refresh: true,
        },
      });
    },
    launcher: (spaceId) => manager.launcher(spaceId),
    apiUrl,
    linuxUser: linuxUserOf,
    home: layout.home,
    dir: layout.dir,
    workdir: layout.workdir,
    // The owner's processes of the job's harness get the owner's own account with it.
    launcherFor: ({ job, spaceId, user, home, launcher }) => {
      const entry = findHarness(job.harness);
      return entry
        ? credentialBroker.wrap(launcher, {
            personId: job.ownerId,
            spaceId,
            entry,
            user,
            home,
          })
        : launcher;
    },
    harnessStarted: (spaceId, harness, problem) =>
      problem === null
        ? harnesses.health.ok(spaceId, harness)
        : harnesses.health.broken(spaceId, harness, problem),
    signedOut: (spaceId, personId, harness) => {
      const entry = findHarness(harness);
      if (!entry || entry.login.flow === "none") return;
      harnessAccounts.recordState({
        personId,
        harness,
        spaceId: accountScopeOf(entry) === "person" ? EVERY_SPACE : spaceId,
        state: "signed_out",
      });
    },
    isSpaceAdmin: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId) === "admin",
    accounts: jobAccounts({
      saved: savedAccounts,
      notify: (n) =>
        notifications.service.send({
          to: [n.personId],
          kind: "job.account",
          spaceId: n.spaceId,
          title: n.title,
          body: n.body,
          link: {
            route: `/spaces/${n.spaceId}/jobs/${n.jobId}`,
          },
          source: {
            kind: "job",
            id: n.jobId,
          },
        }),
      audit: (e) =>
        audit.record({
          actor: {
            type: "system",
            id: "system",
          },
          action: "account.switched",
          outcome: "success",
          target: {
            type: "saved_account",
            id: e.accountId ?? e.service,
            name: e.service,
          },
          context: {
            space: e.spaceId,
          },
          details: {
            service: e.service,
            automatic: true,
            personId: e.personId,
            job: e.jobId,
          },
        }),
    }),
    approvalTimeoutMs: (spaceId, job) => automations.approvalTimeoutMs(spaceId, job),
    prewarm: (spaceId, model, report) => models.service.prewarm(model, spaceId, report),
    chooseModel: async (spaceId, job) => {
      // The space's default model stands in only on its own harness.
      const byDefault = readDefaultHarnessModel(spaceCtx(spaceId).db);
      const fallback = byDefault?.harness === job.harness ? byDefault.model : undefined;
      const { items } = await models.service.list({
        spaceId,
      });
      return chooseJobModel(job.model, items, fallback);
    },
    instructions: (spaceId) => knowledge.knowledge.instructions(spaceId, false),
    prepare: async ({ job, spaceId, user, launcher }) => {
      // A harness behind this TurnPanel's pins (an ACP package it never had) is updated before it starts.
      await bringHarnessesCurrent?.(spaceId, job.harness);
      const guidance = await knowledge.syncBeforeLaunch(job);
      const delivered = await deliverSecrets({
        spaceId,
        ownerId: job.ownerId,
        jobId: job.id,
        user,
        launcher,
      });
      // The owner's harness sign-in reaches the job's processes too (the broker hands it over), so it is redacted.
      const entry = findHarness(job.harness);
      const account = entry ? credentialBroker.redactions(job.ownerId, entry) : [];
      return {
        env: delivered.env,
        guidance,
        redactor: secrets.redactorFor([...delivered.redact, ...account], () =>
          githubAccounts.redactions(job.ownerId),
        ),
      };
    },
    opened: (ctx) => {
      const space = store.get(ctx.spaceId);
      if (!space || space.homeNodeId !== node.id) return;
      void knowledge
        .open(ctx.spaceId)
        .catch((e) => problem(`Couldn't open memory and skills of space ${space.name}`, e));
      try {
        // A restore swapping the space's folder starts them itself when it is done.
        if (!automations.held(ctx.spaceId) && !movedAway() && !hostClosed(ctx.spaceId))
          automations.forSpace(ctx.spaceId);
      } catch (e) {
        problem(`Couldn't start the automations of space ${space.name}`, e);
      }
      try {
        if (!space.archivedAt && !movedAway() && !hostClosed(ctx.spaceId)) services.forSpace(ctx.spaceId);
      } catch (e) {
        problem(`Couldn't start the services of space ${space.name}`, e);
      }
      if (!isSuper(ctx.spaceId) && !hostClosed(ctx.spaceId) && !space.archivedAt) {
        void integrations
          .warm(ctx.spaceId)
          .catch((e) => problem(`Couldn't connect the integrations of space ${space.name}`, e));
      }
    },
  });
  spaceFolders = new SpaceFolders({
    store,
    dataDir,
    home: opts.hostEnv?.HOME ?? homedir(),
    db: (id) => spaceCtx(id).db,
    restart: (space) => manager.restart(space, "folders"),
    isRunning: (id) => runtime?.status(id) === "running",
  });
  const jobBlobs = new JobBlobs({
    dir: layout.dir,
    db: (id) => spaceCtx(id).db,
  });
  const endDesktopControl = registerDesktopControl(registry, {
    jobs: (id) => spaceCtx(id).jobs,
    services: (id) => services.forSpace(id),
    launcher: (id) => manager.launcher(id),
    home: layout.home,
    container: (id) =>
      store.get(id)?.sandbox === "container" && !onHost(id) && runtime?.status(id) === "running",
  });
  const approveTerminal = async (spaceId: string, jobId: string, action: string) => {
    const jobs = spaceCtx(spaceId).jobs;
    const job = jobs.get(jobId);
    const mode = permissionModeOf(job.harness, job.permissionMode)?.level;
    if (mode === "always" || mode === "auto") return;
    if (mode === "plan")
      throw new ApiError("forbidden", "Switch out of Plan mode before running a terminal.");
    const answer = await jobs.ask(jobId, {
      server: "terminal",
      mode: "form",
      message: action,
      requestedSchema: {
        type: "object",
        properties: { allow: { type: "boolean", title: "Allow this terminal action" } },
        required: ["allow"],
      },
    });
    if (answer.action !== "accept" || answer.content?.allow !== true)
      throw new ApiError("forbidden", "The person did not approve this terminal action.");
  };
  const terminals = new TerminalService({
    job: (spaceId, jobId) => spaceCtx(spaceId).jobs.get(jobId),
    mayControl: (principal, spaceId) =>
      Boolean(principal.personId && broker.effectiveSpaceRole(principal.personId, spaceId) === "admin"),
    handoff: async (spaceId, jobId, terminalSessionId, reason, signal) => {
      // No form to fill in: the request panel shows Open terminal and one I'm done button (terminal.md).
      const answer = await spaceCtx(spaceId).jobs.ask(
        jobId,
        {
          server: "terminal",
          mode: "form",
          terminalSessionId,
          title: "Terminal needs you",
          message: `${reason}. Enter sensitive information only in the terminal, then press I'm done.`,
          requestedSchema: { type: "object", properties: {} },
        },
        signal,
      );
      return answer.action === "accept" ? "finished" : answer.action === "decline" ? "declined" : "cancelled";
    },
    mayRun: (principal, target) =>
      Boolean(
        principal.personId &&
          principal.jobId &&
          principal.directorSpaceId &&
          director.credentials.current(principal.personId, principal.jobId)?.spaceId ===
            principal.directorSpaceId &&
          broker.decide(principal, terminalTools.terminalRun, target, {}).allowed,
      ),
    approve: async (spaceId, jobId, action, target) => {
      const home = store.get(spaceId)?.homeNodeId;
      if (target && home && home !== node.id) {
        if (!clusterParts) throw new ApiError("unavailable", "The Director node is offline.");
        await clusterParts.service.nodeLinks.request(
          home,
          "terminal.approve",
          { spaceId, jobId, action, target },
          110000,
        );
        return;
      }
      await approveTerminal(spaceId, jobId, action);
    },
    activity: (spaceId, jobId, action, terminalId, reason) =>
      audit.record({
        actor: jobId ? { type: "job", id: jobId } : { type: "system", id: "system" },
        action,
        outcome: "success",
        target: { type: "space", id: spaceId },
        context: { space: spaceId, ...(jobId ? { job: jobId } : {}) },
        details: { terminalId, ...(reason ? { reason } : {}) },
      }),
    // Open sidebars list a job's terminals again as soon as one starts, changes or ends.
    changed: (spaceId) => hub.publish(`space:${spaceId}:jobs`, { type: "terminals.changed" }),
    agent: (id) => (!onHost(id) && runtime?.status(id) === "running" ? runtime.agent(id) : undefined),
    linuxUser: (personId) => (personId === "space" ? SPACE_RUNNER_USER : linuxUserOf(personId)),
    users: guestUsers,
    onHost,
    // A person's terminal gets what their jobs in the space get: variables, secrets and their GitHub sign-in
    // (secrets.md §2, §6), read on every open.
    env: async ({ spaceId, personId, user, terminalId, processJobId }) =>
      (
        await deliverSecrets({
          spaceId,
          ownerId: personId,
          terminalId,
          removeWithJob: processJobId,
          user,
          launcher: manager.launcher(spaceId),
        })
      ).env,
    ended: (terminalId) => egress?.egress.clearBindings(terminalId),
  });
  hub.tap((topic, raw) => {
    const e = raw as {
      kind?: string;
      jobId?: string;
      spaceId?: string;
      type?: string;
      job?: { id: string; archivedAt?: string | null };
    };
    if (topic.startsWith("job:") && e.jobId && (e.kind === "turn.ended" || e.kind === "job.archived"))
      endDesktopControl(e.jobId);
    if (topic.startsWith("job:") && e.kind === "request.pending" && e.spaceId && e.jobId) {
      const { request, requestId } = (
        raw as {
          data: { request?: { kind: string; ownerId: string; directorJobId: string }; requestId: string };
        }
      ).data;
      if (request?.kind === "worker_need") {
        const home = store
          .all({ includeArchived: false })
          .find((s) => s.kind === "director" && s.ownerPersonId === request.ownerId)?.homeNodeId;
        // A disconnected Director recovers outstanding needs through director.work.
        if (home && home !== node.id)
          void clusterParts?.service.nodeLinks
            .request(
              home,
              "director.workerWaiting",
              {
                spaceId: e.spaceId,
                jobId: e.jobId,
                requestId,
                ownerId: request.ownerId,
                directorJobId: request.directorJobId,
              },
              15000,
            )
            .catch(() => {});
      }
    }
    if (
      topic.startsWith("job:") &&
      e.jobId &&
      e.spaceId &&
      (e.kind === "job.archived" ||
        (e.kind === "turn.ended" && (raw as { data?: { outcome?: string } }).data?.outcome === "stopped"))
    )
      requests.cancelHelp(e.spaceId, e.jobId);
    if (topic.startsWith("job:") && e.kind === "job.archived" && e.spaceId && e.jobId)
      void terminals.closeJob(e.spaceId, e.jobId);
    const spaceId = /^space:([^:]+):jobs$/.exec(topic)?.[1];
    if (spaceId && e.type === "job.updated" && e.job?.archivedAt) void terminals.closeJob(spaceId, e.job.id);
    if (spaceId && e.type === "job.deleted" && e.jobId) void terminals.closeJob(spaceId, e.jobId);
  });
  // What a job left open when a turn ended (terminal.md, "When the job is done"): idle terminals stop,
  // the rest is asked about once on the job, through the request panel.
  const turnCleanup = new TurnCleanup({
    settled: (spaceId, jobId) => {
      try {
        const job = spaceCtx(spaceId).jobs.get(jobId);
        return !job.archivedAt && !["queued", "starting", "running", "waiting"].includes(job.status);
      } catch {
        return false;
      }
    },
    terminals: (spaceId, jobId) => terminals.jobTerminals(spaceId, jobId),
    stopTerminal: (spaceId, jobId, terminalId, reason) =>
      terminals.stopForJob(spaceId, jobId, terminalId, reason),
    listens: async (spaceId, jobId) =>
      runtime && !onHost(spaceId) && runtime.status(spaceId) === "running"
        ? (await runtime.agent(spaceId).listPorts()).some((p) => p.jobId === jobId)
        : false,
    ask: (spaceId, jobId, items) => requests.open(spaceId, jobId, { kind: "job_cleanup", jobId, items }),
    withdraw: (spaceId, jobId) => {
      try {
        if (requests.pending(spaceId, "job_cleanup", jobId).length)
          void requests.resolve(spaceId, "job_cleanup", jobId, "superseded", "system").catch(() => {});
      } catch {
        // A deleted job has no prompt left to withdraw.
      }
    },
    asked: (spaceId, jobId, requestId) => {
      const open = requests.find(spaceId, jobId, requestId);
      return open?.request.kind === "job_cleanup" ? open.request.items : undefined;
    },
    answered: (spaceId, jobId, closedAny, personId) =>
      requests.resolve(spaceId, "job_cleanup", jobId, closedAny ? "approved" : "dismissed", {
        type: "person",
        id: personId,
      }),
  });
  registerCleanupTool(registry, {
    mayDecide: (personId, spaceId, jobId) =>
      spaceCtx(spaceId).jobs.get(jobId).ownerId === personId ||
      broker.effectiveSpaceRole(personId, spaceId) === "admin",
    decide: (spaceId, jobId, requestId, close, personId) =>
      turnCleanup.decide(spaceId, jobId, requestId, close, personId),
  });
  hub.tap((topic, raw) => turnCleanup.tap(topic, raw));
  // Port forwarding (vm-networking.md section 5a): the list each person's devices work from, and the tunnels they open.
  const portForwarding = new PortForwarding({
    db: (id) => spaceCtx(id).db,
    onHost,
    lanSharing: () => opts.config.values.lanSharing !== false,
    listPorts: async (id) =>
      runtime && !onHost(id) && runtime.status(id) === "running" ? runtime.agent(id).listPorts() : [],
    jobTitle: (spaceId, jobId) => {
      try {
        return spaceCtx(spaceId).jobs.get(jobId).title;
      } catch {
        return undefined;
      }
    },
    spacesOf: (personId) =>
      store
        .all({
          includeArchived: false,
        })
        .filter((s) => s.homeNodeId === node.id && broker.effectiveSpaceRole(personId, s.id) !== undefined)
        .map((s) => ({
          id: s.id,
          name: s.name,
        })),
    publish: (topic, event) => hub.publish(topic, event),
  });
  const portTunnels = new PortTunnels({
    // Read when a tunnel opens: the resolver is made further down.
    auth: {
      authenticate: (headers, origin) => credentials.authenticate(headers, origin),
    },
    trustedProxies: () => cfg.trustedProxies ?? [],
    mayForward: (principal, spaceId) => broker.decide(principal, portTools.portsForward, spaceId, {}).allowed,
    hasForward: (personId, spaceId, port) => portForwarding.mayTunnel(spaceId, personId, port),
    homedHere: (spaceId) => store.get(spaceId)?.homeNodeId === node.id,
    onHost,
    running: (spaceId) => runtime?.status(spaceId) === "running",
    forwarder: new GvproxyForwarder((id) => runtime?.apiSocket?.(id)),
  });
  const forwardingSpaces = () =>
    store
      .all({
        includeArchived: false,
      })
      .filter((s) => s.homeNodeId === node.id)
      .map((s) => s.id);
  const serverForwards = new ServerForwards({
    requests: () => portForwarding.serverRequests(forwardingSpaces()),
    reach: (personId, spaceId, port) =>
      portTunnels.reach(
        {
          caller: "session",
          personId,
          spaces: "all",
          origin: "local",
        },
        spaceId,
        port,
      ),
    probe: async (spaceId, port) => {
      if (onHost(spaceId)) return true;
      const agent = runtime?.agent(spaceId);
      if (!agent?.probePort)
        throw new ApiError(
          "unavailable",
          "Update the space base image to enable server port forwarding readiness checks.",
        );
      return agent.probePort(port);
    },
    changed: (personId, spaceId) =>
      hub.publish(`space:${spaceId}:ports`, {
        type: "forwards.changed",
        personId,
      }),
  });
  portForwarding.server = serverForwards;
  portForwarding.restoreServer(forwardingSpaces());
  const forwardTimer = setInterval(() => {
    void serverForwards.sync().catch((err) => problem("Couldn't reconcile server forwards", err));
  }, 3000);
  forwardTimer.unref();
  runtime?.on("status", (e) => {
    // Local MCP servers ran in the VM: they go with it and start again once it is running.
    if (store.get(e.spaceId)?.homeNodeId === node.id)
      void integrations.service
        .vmStatus(e.spaceId, e.status)
        .catch((err) => problem(`Couldn't reconnect the integrations of space ${e.spaceId}`, err));
    if (e.status === "running") {
      void terminals
        .recoverSpace(e.spaceId)
        .catch((err) => problem(`Couldn't clean up orphaned terminals in ${e.spaceId}`, err));
      return;
    }
    // The VM went away, so what ran in it did too.
    terminals.closeSpace(e.spaceId);
    // Devices keep their forwards and show "Waiting for space"; the port is exposed again once it runs.
    void portTunnels.closeSpace(e.spaceId);
  });
  for (const space of store.all({ includeArchived: false }))
    if (space.homeNodeId === node.id && !onHost(space.id) && runtime?.status(space.id) === "running")
      void terminals
        .recoverSpace(space.id)
        .catch((err) => problem(`Couldn't clean up orphaned terminals in ${space.id}`, err));
  const importer = composeImporter({
    registry,
    dataDir,
    cluster,
    identity,
    store,
    hub,
    config: opts.config,
    nodeId: node.id,
    superSpaceId: boot.superSpaceId,
    canRunSpaces: canRunSandbox(runtime?.capabilities()),
    sandbox: runtime?.capabilities().vms === false && runtime.capabilities().containers ? "container" : "vm",
    detect: opts.v1 ?? loadV1Locations(),
    layout,
    linkKey: derive(key, "password-links"),
    publicUrl,
    space: (id) => spaceCtx(id),
    knowledge: knowledge.knowledge,
    automations: (id) => automations.forSpace(id),
    apps,
    models,
    workspaceSecrets: secrets.workspaceSecrets,
    spaceSecrets: secrets.spaceSecrets,
  });

  // Key rotation, and the finish of one that was cut short, before anything reads a secret.
  const keyStore =
    opts.keyStore ??
    nodeKeyStoreFor({
      source: keySource,
      keyFile: effectiveKeyFile,
      credentialsDir: opts.config.credentialsDirectory,
      platform: process.platform,
      run: runCommand,
    });
  const rotation = composeRotation({
    node,
    db: cluster,
    store,
    contexts,
    nodeKey: secrets.nodeKey,
    keySource,
    keyStore,
    record: (details) =>
      audit.record({
        actor: {
          type: "system",
          id: "system",
          via: "cli",
        },
        action: "node.key_rotated",
        outcome: "success",
        details,
      }),
  });
  const finishedRotation = await rotation.resume();
  if (finishedRotation) log(finishedRotation);
  const rail = composeRail({
    hub,
    broker,
    cluster,
    store,
    nodeId: node.id,
    space: spaceCtx,
    vmStatus: (id) => manager.status(id),
  });
  const reachable = () =>
    store
      .all({
        includeArchived: true,
      })
      .filter((s) => s.homeNodeId === node.id)
      .map((s) => s.id);
  const voice = composeVoice({
    registry,
    config: opts.config,
    hub,
    cluster,
    dataDir,
    audit,
    spaceSecrets: secrets.spaceSecrets,
    workspaceSecrets: secrets.workspaceSecrets,
    ...(opts.voice
      ? {
          overrides: opts.voice,
        }
      : {}),
  });
  const stream: StreamServer = new StreamServer({
    hub,
    broker,
    locateJob: (jobId) => contexts().locateJob(jobId, reachable()),
    replayJob: (spaceId, jobId, afterSeq) =>
      contexts().get(spaceId).events.read(jobId, afterSeq, 100_000).events,
    appearanceSnapshot: () => ({
      titleBarColour: titleBarColour(cluster),
    }),
    railSnapshot: (personId) => rail.snapshot(personId),
    personName,
    // Jobs and spaces homed on another node are served by that node (cluster.md section 5).
    remote: {
      railPeers(join) {
        const links = clusterParts?.service.nodeLinks;
        if (!links) return () => {};
        const detach = links.onUp((peer) => join(peer.id));
        for (const id of links.upNodes()) join(id);
        return detach;
      },
      otherHome: (spaceId) => {
        const home = store.get(spaceId)?.homeNodeId;
        return home && home !== node.id ? home : undefined;
      },
      open: (args) => {
        if (!clusterParts) throw new ApiError("unavailable", "The cluster isn't running yet.");
        return clusterParts.service.streams.open(args);
      },
    },
    voice: voice.stream,
    terminal: terminals,
    desktop: endDesktopControl.attach,
    desktopJob: endDesktopControl.watch,
  });
  streamRef = stream;
  clusterParts = composeCluster({
    config: opts.config,
    dataDir,
    cluster,
    node,
    nodeKey: secrets.nodeKey,
    dataKey: secrets.dataKey,
    audit,
    version: SERVER_VERSION,
    registry,
    replication,
    runtime,
    contexts,
    manager: () => manager,
    store,
    directListen: listenAddress,
    // A subscription another node forwards here runs as an ordinary client connection whose socket is the link.
    streams: (socket, principal) => {
      const conn = stream.connect(socket, principal, { forwarded: true });
      return {
        handle: (raw) => conn.handle(raw),
        close: () => stream.disconnect(conn),
      };
    },
    ...(opts.cluster
      ? {
          overrides: opts.cluster,
        }
      : {}),
    log: (line) => nodeLog.child("cluster").info(line),
  });
  await clusterParts.start();
  clusterParts.service.nodeLinks.handle("director.wake", async (value, peer) => {
    const wake = remoteWake.parse(value);
    const signals = wake.signals.filter(({ spaceId }) => {
      const space = store.get(spaceId);
      return (
        space &&
        space.kind !== "director" &&
        space.homeNodeId === peer.id &&
        broker.effectiveSpaceRole(wake.personId, spaceId) !== undefined
      );
    });
    if (!signals.length) return true;
    return director.waker.receive({ ...wake, signals });
  });
  clusterParts.service.nodeLinks.handle("director.workerWaiting", async (value, peer) => {
    const { spaceId, jobId, requestId, ownerId, directorJobId } = value as Record<string, string>;
    if (
      !spaceId ||
      !jobId ||
      !requestId ||
      !ownerId ||
      !directorJobId ||
      store.get(spaceId)?.homeNodeId !== peer.id
    )
      throw new ApiError("forbidden", "Only the worker node may announce a prerequisite.");
    const current = director.credentials.current(ownerId, directorJobId);
    if (!current || store.get(current.spaceId)?.homeNodeId !== node.id) return false;
    const result = requestTools.requestsDecideHelp.output.parse(
      await routed.call({
        principal: {
          caller: "director",
          origin: "internal",
          personId: ownerId,
          jobId: directorJobId,
          directorSpaceId: current.spaceId,
          spaces: "all",
        },
        space: spaceId,
        tool: "requests.decideHelp",
        input: { jobId, requestId, decision: "inspect" },
      }),
    );
    if (result.status !== "pending" || !director.credentials.current(ownerId, directorJobId)) return false;
    director.waker.workerWaiting(ownerId, spaceId, jobId, requestId);
    hub.publish(`director:${ownerId}`, { type: "director.changed" });
    return true;
  });
  clusterParts.service.nodeLinks.handle("terminal.approve", async (value, peer) => {
    const { spaceId, jobId, target, action } = value as Record<string, string>;
    const person = spaceId && director.service.ownerOf(spaceId);
    if (
      !person ||
      !spaceId ||
      !jobId ||
      !target ||
      typeof action !== "string" ||
      store.get(target)?.homeNodeId !== peer.id ||
      store.get(spaceId)?.homeNodeId !== node.id ||
      director.credentials.current(person, jobId)?.spaceId !== spaceId ||
      !broker.decide(
        {
          caller: "director",
          origin: "internal",
          personId: person,
          jobId,
          directorSpaceId: spaceId,
          spaces: "all",
        },
        terminalTools.terminalRun,
        target,
        {},
      ).allowed
    )
      throw new ApiError("forbidden", "The Director or destination is no longer available.");
    await approveTerminal(spaceId, jobId, action);
    return { allowed: true };
  });
  sessionsEnded = (personId) =>
    stream.sessionsEnded(
      personId,
      (sessionId) => cluster.get(`select 1 as x from "session" where id = ?`, [sessionId]) !== undefined,
    );
  const accessChanged = (personId: string, spaceId?: string) => {
    stream.accessChanged(personId);
    // A person who stops being an organization admin loses their Director at once (director.md section 1).
    if (!spaceId) void director.service.accessChanged(personId).catch((e) => unexpected("the Director", e));
    notifications.removeForLostSpaces(
      personId,
      spaceId
        ? [spaceId]
        : store
            .all({
              includeArchived: true,
            })
            .map((s) => s.id),
    );
  };
  const credentials = new CredentialResolver({
    auth,
    db: cluster,
    tokens,
    ownOrigins: () => [...directOrigins(), ...signInOrigins()],
    serviceIdentity: services.apiLaunchIdentity,
    director: director.credentials,
    // A job token is the job's owner's: one made for whoever owned it before a takeover is refused (jobs.md section 9).
    isLive: (jobId, personId) => {
      const spaceId = contexts().locateJob(jobId, reachable());
      if (spaceId === undefined) return false;
      return personId === undefined || contexts().get(spaceId).jobs.get(jobId).ownerId === personId;
    },
  });
  if (runtime && canRunSandbox(runtime.capabilities())) {
    egress = composeEgress({
      config: opts.config,
      dataDir,
      runtime,
      store,
      broker,
      nodeId: node.id,
      audit,
      auth: credentials,
      trustedProxies: () => cfg.trustedProxies ?? [],
      app: () => appRef as ReturnType<typeof createApp>,
      log: (line) => nodeLog.child("egress").warn(line),
    });
  }

  // Space migration (space-migration.md): copying a space into a new one, through the same tools a person would use.
  const migrations = new MigrationService({
    cluster,
    store,
    nodeId: node.id,
    call: (req) => routed.call(req),
    audit,
    layout,
    spaceDb: (id) => spaceCtx(id).db,
    jobs: (id) => spaceCtx(id).jobs,
    status: (id) => manager.status(id),
    agent: (id) => (runtime && !onHost(id) ? runtime.agent(id) : undefined),
    resetStaging: (space) => manager.cleanupStaging(space, true),
    destroy: (space) => manager.cleanupStaging(space, false),
    linuxUser: linuxUserOf,
    personName,
    workspaceRole: (id) => facts.workspaceRole(id),
    nodeName: (id) =>
      cluster.get<{
        name: string;
      }>("select name from nodes where id = ?", [id])?.name ?? "an unknown node",
    canRun: (id, sandbox) => {
      const caps = id === node.id ? runtime?.capabilities() : undefined;
      return sandbox === "container" ? caps?.containers === true : caps?.vms === true;
    },
    canUseGpu: (id) => id === node.id && Boolean(runtime?.capabilities().gpu),
    hostAccess: () => cfg.hostAccess !== false,
    nodeKey: () => secrets.nodeKey.get(),
    appDatabasePath: (spaceId, appId) => join(layout.dir(spaceId), "apps", `${appId}.sqlite`),
    folders: {
      list: (id) => (spaceFolders as SpaceFolders).list(id),
      add: (id, input, by) => (spaceFolders as SpaceFolders).add(id, input, by),
    },
    automations: (id) => automations.forSpace(id),
    integrations: {
      setEnabled: (spaceId, id, enabled) => integrations.service.setEnabled(spaceId, id, enabled),
    },
    envChanged,
    freeBytes: (path) => {
      try {
        const st = statfsSync(path);
        return Number(st.bavail) * Number(st.bsize);
      } catch {
        return null;
      }
    },
    extensionProblem: (from) => {
      const f = from as
        | {
            kind?: string;
            path?: string;
          }
        | undefined;
      if ((f?.kind === "marketplace" || f?.kind === "url") && cfg.airGap === true)
        return "this server is air-gapped, so its source can't be reached";
      if (f?.kind === "file" && f.path && !existsSync(f.path)) return `its file ${f.path} is gone`;
      return null;
    },
    repairWorktrees: async (spaceId, o) => {
      const proc = await manager.launcher(spaceId).start({
        user: o.user,
        argv: ["git", "-C", o.cwd, "worktree", "repair", ...o.paths],
        cwd: o.cwd,
        env: {},
        label: "git worktree repair",
      });
      const drain = async (s: AsyncIterable<Uint8Array>) => {
        for await (const _ of s) {
          // only waited for
        }
      };
      await Promise.all([drain(proc.stdout), drain(proc.stderr)]);
      return (await proc.exited).code ?? -1;
    },
    log: (line) => nodeLog.child("migration").info(line),
  });
  extensionsAndTools();
  function extensionsAndTools(): void {
    registerMigrationTools(registry, migrations);
    composeWeb({
      registry,
      config: opts.config,
      cluster,
      account,
      addon: addon.client,
      spaceDb: (id) => spaceCtx(id).db,
      spaceSecrets: secrets.spaceSecrets,
      workspaceSecrets: secrets.workspaceSecrets,
    });
    composeExtensions({
      registry,
      config: opts.config,
      dataDir,
      cluster,
      layout,
      space: (id) => spaceCtx(id),
      addon: addon.client,
      registryVersion: SERVER_VERSION,
    });
    registerSpaceTools(registry, {
      remoteStatuses: (id, ids) => clusterParts?.remoteStatuses(id, ids) ?? Promise.resolve(new Map()),
      store,
      broker,
      hostAccess: () => cfg.hostAccess !== false,
      lifecycle: manager,
      localNodeId: node.id,
      nodeName: (id) =>
        cluster.get<{
          name: string;
        }>("select name from nodes where id = ?", [id])?.name ?? "an unknown node",
      canRun: (id, sandbox) => {
        const caps = id === node.id ? runtime?.capabilities() : undefined;
        return sandbox === "container" ? caps?.containers === true : caps?.vms === true;
      },
      canUseGpu: (id) => id === node.id && Boolean(runtime?.capabilities().gpu),
      workspaceRole: (id) => facts.workspaceRole(id),
      latestImageVersion: () => settingsParts?.images.currentSync() ?? null,
      latestImageRelease: () => {
        const latest = settingsParts?.images.currentSync();
        return latest ? (settingsParts?.images.releaseOf(latest) ?? null) : null;
      },
      accessChanged,
      migrationOf: (id) => migrations.makingSpace(id),
      // Only this node's machine is known here; another node's spaces are checked by nothing yet.
      capacity: (id) => {
        if (id !== node.id) return null;
        const st = (() => {
          try {
            return statfsSync(dataDir);
          } catch {
            return undefined;
          }
        })();
        const gib = (blocks: bigint | number | undefined) =>
          st ? (Number(blocks) * Number(st.bsize)) / 2 ** 30 : 65536;
        return {
          cpus: cpus().length,
          memoryMiB: totalmem() / 2 ** 20,
          diskTotalGiB: gib(st?.blocks),
          diskFreeGiB: gib(st?.bavail),
        };
      },
    });
    registerFolderTools(registry, {
      folders: spaceFolders as SpaceFolders,
      hostAccess: () => cfg.hostAccess !== false,
      browse: {
        dataDir,
        home: opts.hostEnv?.HOME ?? homedir(),
      },
      isWorkspaceAdmin: (id) => {
        const role = facts.workspaceRole(id);
        return role !== undefined && isWorkspaceAdmin(role);
      },
    });
    registerActionTools(registry, {
      hasDesktop: (spaceId) => store.get(spaceId)?.kind === "regular",
      broker,
      hub,
      publicUrl,
    });
    registerPreferencesTools(registry, {
      cluster,
    });
    registerOnboardingTools(registry, {
      cluster,
      workspaceRole: (id) => facts.workspaceRole(id),
    });
    registerRailLayoutTools(registry, {
      cluster,
      canAccess: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId) !== undefined,
    });
    registerSpaceSettingsTools(registry, {
      store,
      db: (id) => spaceCtx(id).db,
      key: spaceDeleteKey,
      nodeId: node.id,
      destroy: (space) => manager.destroy(space),
      retryCleanup: (id, sandbox) => manager.retryCleanup(id, sandbox),
      updateImage: (space, version) => manager.updateImage(space, version),
      latestImage: async () => settingsParts?.images.current() ?? null,
      describeLoss: (space) =>
        space.kind === "local"
          ? `Everything in ${space.name}: its jobs, files, memory, skills, apps, automations, secrets, and its folders on this computer (/space, /work and its people's homes). Files its jobs wrote elsewhere on the computer stay. Nothing can be recovered afterwards.`
          : `Everything in ${space.name}: its jobs, files, memory, skills, apps, automations, secrets and the VM's disk. Nothing can be recovered afterwards.`,
      harnessInstalled: (id, harness) => harness === "pi" || installedHarnesses(spaceCtx(id).db).has(harness),
      canRunBackgroundAgent,
    });
    registerTerminalTools(registry, {
      terminals,
    });
    registerPortTools(registry, {
      forwarding: portForwarding,
      stopped: async (spaceId, port, personId) => {
        portTunnels.closePerson(spaceId, port, personId);
        if (!portForwarding.anyActive(spaceId, port)) await portTunnels.closePort(spaceId, port);
      },
    });
    registerPeopleTools(registry, {
      ...identity,
      publicUrl,
      accessChanged,
      turnpanelPages: () => account.pages,
      variant: () => opts.config.values.variant,
      // With email set up the invitation is emailed; without it, or when sending fails, the admin shares the link.
      sendInvitation: async (to, link, by) => {
        const smtp = settingsParts?.smtp();
        if (!smtp) return false;
        try {
          const org = organizationName(identity);
          // Replies go to the admin who invited them (cloud.md section 10).
          const replyTo = by
            ? cluster.get<{
                email: string;
              }>(`select email from "user" where id = ?`, [by])?.email
            : undefined;
          await smtp.send({
            to,
            kind: "invitation",
            ...(replyTo ? { replyTo } : {}),
            ...invitationEmail(org, link, to, turnpanelOnly(opts.config.values)),
          });
          return true;
        } catch (err) {
          log(`The invitation to ${to} couldn't be emailed: ${(err as Error).message}`);
          return false;
        }
      },
      spaceRole: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId),
    });
    const jobMoveFolders = new JobMoveFolders({
      hostPath: (id, path) => (onHost(id) ? layout.workdir(id, path) : undefined),
      agent: (id) =>
        runtime && !onHost(id) && runtime.status(id) === "running" ? runtime.agent(id) : undefined,
    });
    registerJobMoves(registry, {
      space: spaceCtx,
      folder: (id) => layout.folder(id),
      dir: (id) => layout.dir(id),
      hub,
      info: (id) => {
        const space = store.get(id);
        return space
          ? {
              name: space.name,
              ...(space.archivedAt
                ? { problem: "Restore the space before moving jobs." }
                : space.homeNodeId !== node.id
                  ? { problem: "Move both spaces to the same node before moving jobs between them." }
                  : {}),
            }
          : undefined;
      },
      mayStart: (p, id) => broker.decide(p, jobTools.jobsStart, id, {}),
      isAdmin: (person, id) => broker.effectiveSpaceRole(person, id) === "admin",
      ownerMayStart: (person, id) =>
        ["member", "admin"].includes(broker.effectiveSpaceRole(person, id) ?? ""),
      folders: async (id, jobs) => {
        const paths = new Set<string>();
        for (const job of jobs) {
          if (job.workdir?.startsWith("/work/")) paths.add(job.workdir);
          for (const event of spaceCtx(id).db.all<{ data: string }>(
            "select data from job_events where job_id = ? and kind = 'tool.started'",
            [job.id],
          )) {
            for (const match of event.data.matchAll(/\/work\/([a-zA-Z0-9_.-]+)/g)) {
              if (match[1] && match[1] !== "." && match[1] !== "..") paths.add(`/work/${match[1]}`);
            }
          }
        }
        const out: { path: string; bytes: number }[] = [];
        for (const path of [...paths].filter(
          (p) => ![...paths].some((other) => p !== other && p.startsWith(`${other}/`)),
        )) {
          const bytes = await jobMoveFolders.measure(id, path);
          if (bytes !== undefined) out.push({ path, bytes });
        }
        return out;
      },
      prepareTarget: async (id, jobs) => {
        if (onHost(id)) return;
        if (runtime?.status(id) !== "running")
          throw new ApiError("conflict", "Start the target space before copying workspace folders.");
        for (const owner of new Set(jobs.map((job) => job.ownerId)))
          await guestUsers.ensure(id, runtime.agent(id), linuxUserOf(owner));
      },
      copyFolder: (from, to, path) => jobMoveFolders.copy(from, to, path),
    });
    registerJobTools(registry, {
      space: (spaceId) => spaceCtx(spaceId),
      projectCommands: (principal, spaceId, workdir) =>
        listProjectCommands(workdir, {
          list: (path) => knowledge.files.list(principal, spaceId, path),
          read: async (path) =>
            (
              await knowledge.files.read(principal, spaceId, path, {
                offset: 0,
                length: 64 * 1024,
              })
            ).content,
        }),
      mayChangePermissionMode: (personId, spaceId) =>
        broker.effectiveSpaceRole(personId, spaceId) !== "viewer",
      isSpaceAdmin: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId) === "admin",
      // A Director answers its person's jobs' requests by the rules of director.md section 5.
      directorMayAnswer: (call) => director.answers.mayAnswer(call),
      directorAnswered: (call) => director.answers.answered(call),
      directorMode: (call) => director.modes.decide(call),
      personName,
      // Only the taker's own accounts are looked at (jobs.md section 9, "Taking over a job").
      takeOverAccounts: (personId, _spaceId, job) => {
        const missing: jobTools.TakeOverAccount[] = [];
        const entry = findHarness(job.harness);
        if (entry && entry.login.flow !== "none" && accountScopeOf(entry) === "person") {
          const keyNames = new Set(secrets.personSecrets.list(personId).map((k) => k.name));
          const keyed = (entry.login.apiKeys ?? []).some((k) => keyNames.has(k.env));
          if (harnessAccounts.get(personId, entry.id)?.state !== "signed_in" && !keyed) {
            missing.push({
              kind: "harness",
              harness: entry.id,
              label: entry.label,
              required: true,
              how: `Sign in to ${entry.label} with the Sign in button on this job, or under Harness accounts on your profile.`,
            });
          }
        }
        if (!githubAccounts.get(personId)) {
          missing.push({
            kind: "github",
            label: "GitHub",
            required: false,
            how: "Connect GitHub on your profile if the job works with GitHub; until then git and gh run without a GitHub account.",
          });
        }
        return missing;
      },
      automationOfRun: (spaceId, runId) => automations.forSpace(spaceId).store.run(runId)?.automation_id,
      blobs: jobBlobs,
      route: (req) => routed.call(req),
      subAgents: {
        canInstall: (principal, id, harness) =>
          !onHost(id) &&
          store.get(id)?.networkPolicy.mode !== "offline" &&
          broker.decide(principal, harnessTools.harnessesInstall, id, { harness }).allowed,
        allowList: (spaceId) => readSubAgentHarnesses(spaceCtx(spaceId).db),
        installed: (spaceId) => {
          const have = installedHarnesses(spaceCtx(spaceId).db);
          return HARNESS_CATALOGUE.filter((h) => h.id === "pi" || have.has(h.id)).map((h) => ({
            id: h.id,
            label: h.label,
          }));
        },
        defaultHarnessModel: (spaceId) => {
          const d = readDefaultHarnessModel(spaceCtx(spaceId).db);
          return d
            ? {
                harness: d.harness,
                model: d.model,
              }
            : {
                harness: "pi",
                model: null,
              };
        },
        models: async (spaceId, harness, principal) => {
          if (findHarness(harness)?.capabilities.anyModel) {
            const r = (await routed.call({
              principal,
              tool: "models.list",
              space: spaceId,
              input: {
                spaceId,
              },
            })) as {
              items: {
                id: string;
                name: string;
              }[];
            };
            return r.items.map((m) => ({
              id: m.id,
              name: m.name,
            }));
          }
          const r = (await routed.call({
            principal,
            tool: "harnesses.models",
            space: spaceId,
            input: {
              harness,
            },
          })) as {
            items: {
              id: string;
              label: string;
            }[];
          };
          return r.items.map((m) => ({
            id: m.id,
            name: m.label,
          }));
        },
      },
      // A person, or their Director acting as them (director.md §3), always searches what they can read.
      mayBeSearchedBy: (spaceId, principal) =>
        principal.caller === "session" ||
        principal.caller === "director" ||
        readMemorySettings(spaceCtx(spaceId).db).pastJobSearch,
    });
    registerAgentTools(registry, {
      route: (req) => routed.call(req),
      machine: async (spaceId) => {
        const space = store.get(spaceId);
        if (!space) return undefined;
        if (space.kind !== "regular") {
          const v = await settingsParts?.vitals.read();
          return v
            ? {
                specs: v.specs,
                workDisk: v.workDisk
                  ? { used: v.workDisk.usedBytes, total: v.workDisk.totalBytes }
                  : undefined,
                cpuPercent: v.cpu.usagePct,
                memoryUsedBytes: v.ram.usedBytes,
                diskUsedBytes: v.disk.usedBytes,
                cpuCores: v.cpu.cores,
                memoryBytes: v.ram.totalBytes,
                diskBytes: v.disk.totalBytes,
                type: "Computer",
                imageVersion: null,
              }
            : undefined;
        }
        if (runtime?.status(spaceId) !== "running") return undefined;
        const v = await runtime.agent(spaceId).status();
        const preset =
          Object.entries(presets(defaultResources(undefined, space.sandbox))).find(
            ([, p]) =>
              p.vcpus === space.resources.vcpus &&
              p.memoryMiB === space.resources.memoryMiB &&
              p.diskGiB === space.resources.diskGiB,
          )?.[0] ?? "custom";
        return {
          preset,
          cpuPercent: v.cpu.percent,
          memoryUsedBytes: v.memory.used,
          diskUsedBytes: space.sandbox === "container" ? runtime.metrics(spaceId).diskBytes : v.disk.used,
          workDisk: v.workDisk,
          specs: withHostCpuCount(v.specs),
          cpuCores: v.cpu.cores,
          memoryBytes: v.memory.total,
          diskBytes: space.sandbox === "container" ? space.resources.diskGiB * 2 ** 30 : v.disk.total,
          type: space.sandbox,
          imageVersion: space.imageVersion,
        };
      },
      spaceName: (id) => store.get(id)?.name ?? id,
      personName,
      jobHarness: (spaceId, jobId) =>
        spaceCtx(spaceId).db.get<{
          harness: string;
        }>("select harness from jobs where id = ?", [jobId])?.harness,
      instructions: knowledge.knowledge.instructions,
      pinnedMemories: knowledge.knowledge.pinnedMemories,
    });
    registerSecretTools(registry, {
      stores: secrets.spaceSecrets,
      person: secrets.personSecrets,
      isSpaceAdmin: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId) === "admin",
      spaceName: (spaceId) => store.get(spaceId)?.name,
      envFilePath: layout.envFilePath,
      packageRuntime: packages,
      isContainer: (id) => store.get(id)?.sandbox === "container",
      onHost,
      // Running jobs start again with the change after their turn; terminals and runs read it when they start.
      deliveryChanged: ({ spaceId, personId }) => {
        const open = spaces?.openIds() ?? [];
        for (const id of spaceId ? open.filter((o) => o === spaceId) : open)
          spaces?.get(id).jobs.deliveryChanged(personId);
      },
    });
    registerAuditTools(registry, {
      log: audit,
      publicKey: node.publicKey,
      spaceRole: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId),
      resolveName: (id) => {
        if (id.startsWith("usr_")) {
          const name = audit.identities.resolve(id)?.displayName;
          return name;
        }
        if (id.startsWith("spc_")) return store.get(id)?.name;
        if (id.startsWith("node_"))
          return cluster.get<{
            name: string;
          }>("select name from nodes where id = ?", [id])?.name;
        if (id.startsWith("job_")) {
          for (const spaceId of reachable()) {
            const title = spaceCtx(spaceId).db.get<{
              title: string | null;
            }>("select title from jobs where id = ?", [id])?.title;
            if (title) return title;
          }
        }
        return undefined;
      },
    });
  }

  // Backups to S3-compatible stores (backups.md).
  const resticRunner = opts.backups?.restic ?? resticSpawner(opts.config, logger.child("backups"));
  const backups = composeBackups({
    runner: resticRunner,
    ...(opts.backups?.fetch
      ? {
          fetch: opts.backups.fetch,
        }
      : {}),
    registry,
    config: opts.config,
    dataDir,
    node,
    version: SERVER_VERSION,
    cluster,
    secrets: secrets.workspaceSecrets,
    store,
    layout,
    runtime,
    spaceDb: (id) => spaceCtx(id).db,
    notifications: notifications.service,
    logger,
    hostEnv: opts.hostEnv ?? {},
    secretKeyFile: effectiveKeyFile,
    nodeSecretKey: () => secrets.nodeKey.get(),
    organizationName: () => organizationName(identity) ?? "Organization",
    workspaceId: boot.workspaceId,
  });

  /**
   * Closes what holds a space's database or folders open: its servers, automations, knowledge, login callbacks,
   * terminals and services. Before it is deleted, and before a restore moves its folder.
   */
  async function closeSpaceParts(spaceId: string): Promise<string[]> {
    const steps = [
      ["integration servers", () => integrations.service.closeSpace(spaceId)],
      ["automations", () => automations.forget(spaceId)],
      ["services", () => services.forget(spaceId)],
      ["knowledge indexing", () => knowledge.forget(spaceId)],
      ["terminals", () => terminals.closeSpace(spaceId)],
      ["port forwards", () => portTunnels.closeSpace(spaceId)],
      ["network listeners", () => egress?.closeSpace(spaceId)],
    ] as const;
    const warnings: string[] = [];
    for (const [name, close] of steps) {
      try {
        await close();
      } catch (error) {
        const message = `Couldn't close the space's ${name}.`;
        problem(`${message} Space ${spaceId}`, error);
        warnings.push(message);
      }
    }
    return warnings;
  }
  const backupRestore = composeBackupRestore({
    registry,
    broker,
    config: opts.config,
    service: backups,
    runner: resticRunner,
    cluster,
    dataDir,
    nodeId: node.id,
    store,
    layout,
    runtime,
    status: (id) => manager.status(id),
    bringUp: (space) => manager.bringUp(space),
    takeDown: (space) => manager.takeDown(space, "stop"),
    destroy: async (space) => void (await manager.destroy(space)),
    // A restore moving the space's folder: its automations stay stopped until it calls `automationsSync`, so
    // nothing starts them again on the database being closed here.
    release: async (id) => {
      await automations.hold(id);
      const warnings = await closeSpaceParts(id);
      if (warnings.length) throw new ApiError("conflict", warnings.join(" "));
      await contexts().release(id);
    },
    spaceDb: (id) => spaceCtx(id).db,
    call: (req) => routed.call(req),
    automationsSync: (id) => {
      automations.resume(id);
      if (!hostClosed(id)) automations.forSpace(id).sync();
    },
    envChanged,
    nodeKey: () => secrets.nodeKey.get(),
    canRun: (sandbox) => {
      const caps = runtime?.capabilities();
      return sandbox === "container" ? caps?.containers === true : caps?.vms === true;
    },
    workspaceRole: (id) => facts.workspaceRole(id),
    hostEnv: opts.hostEnv ?? {},
    logger,
  });
  const health = composeHealth({
    registry,
    backups: () => backups.healthFacts(),
    config: opts.config,
    dataDir,
    version: SERVER_VERSION,
    node,
    nodePublicKey: node.publicKey,
    keySource,
    audit,
    runtime,
    store,
    manager,
    models,
    cluster,
    notifications: notifications.service,
    logger,
    redactText: scrub,
    addon,
    accountToken: () => account.deviceToken(),
    mailBridge: () => mail.bridge(),
    signIn: () => ({
      personal: opts.config.values.variant === "personal",
      methods: listedMethods(opts.config.values),
      turnpanelProblem:
        turnpanelUnavailable({
          addon: addon.client,
          account,
          config: () => opts.config,
        }) ?? null,
      // The sign-in page has no emailed-code step yet and no code is sent (identity.md section 3), so codes don't count.
      codes: false,
      passkeys:
        cluster.get<{
          n: number;
        }>("select count(*) as n from passkey")?.n ?? 0,
    }),
  });

  // The server's own updates (distribution.md §4.2): checked daily, installed from Settings > Updates on Linux.
  const serverUpdates = new ServerUpdates({
    config: opts.config,
    dataDir,
    version: SERVER_VERSION,
    notifyAdmins: (title, body) =>
      notifications.service.send({
        to: cluster
          .all<{
            user_id: string;
          }>("select user_id from people where removed_at is null and role in ('owner', 'admin')")
          .map((r) => r.user_id),
        kind: "system.update",
        title,
        body,
        link: {
          route: "/settings/updates",
        },
        source: {
          kind: "system",
          id: "server-update",
        },
      }),
    log,
  });
  serverUpdates.combined = new CombinedUpdate({
    dataDir,
    version: SERVER_VERSION,
    imagePin: BASE_IMAGE_VERSION,
    manifest: async () => {
      const outside = endpoint("serverUpdates", opts.config);
      if ("off" in outside || "off" in endpoint("baseImage", opts.config))
        throw new ApiError(
          "conflict",
          "Server and base image downloads must both be enabled for a combined update.",
        );
      if (opts.config.values.baseImage)
        throw new ApiError(
          "conflict",
          "A local base image override is configured. Remove it before a combined update.",
        );
      return fetchServerManifest(outside.url, (await serverUpdates.status()).channel);
    },
    install: async (version) => {
      await serverUpdates.check();
      return serverUpdates.update(version, true);
    },
    installerStatus: () => readStatus(dataDir),
    inspect: (id) => {
      if (serverUpdates.requesting)
        throw new ApiError("conflict", "A server update is being requested. Wait for it to finish.");
      const space = store.require(id);
      if (space.kind !== "regular" || runsOnHost(space) || space.homeNodeId !== node.id || space.archivedAt)
        throw new ApiError(
          "conflict",
          "Choose an active regular space on this server for the combined update.",
        );
      if (!runtime || !space.imageVersion)
        throw new ApiError("conflict", "The space must have a runtime and a previous image for rollback.");
      return { imageVersion: space.imageVersion, running: runtime.status(id) === "running" };
    },
    download: async (version) => {
      const images = settingsParts?.images;
      if (!images) throw new ApiError("unavailable", "The base image downloader is unavailable.");
      const state = await images.downloadVersion(version);
      if (state.state !== "done" || state.version !== version)
        throw new Error(state.error ?? `The downloaded image did not match ${version}.`);
    },
    apply: (id, version) => applySpaceImage({ store, manager, runtime }, id, version),
    log,
  });
  registerServerUpdateTools(registry, serverUpdates);
  const admin = composeAdmin({
    backups,
    move: () => ({ source: move.source, target: move.target }),
    dataDir,
    version: SERVER_VERSION,
    node,
    cluster: (clusterParts as ClusterParts).service,
    db: cluster,
    health,
    audit,
    auditPublicKey: node.publicKey,
    store,
    manager,
    contexts,
    identity,
    account,
    linkKey: derive(key, "password-links"),
    nodeKey: secrets.nodeKey,
    dataKey: secrets.dataKey,
    rotation,
    directUrl: () =>
      directOn
        ? url
        : `none (direct_listener is off; the proxy listener is ${defaultProxySocket(dataDir, cfg.proxySocket)})`,
    publicUrl,
    publicSource: () => publicAddress.current().source,
    setupLink: () => setupLink(),
    baseImage: () => settingsParts?.images.readiness() ?? { ready: true, state: "not_needed" },
    tunnel: () => settingsParts?.tunnel.status(),
    logsDir: join(dataDir, "node", "logs"),
    log,
    methods: () => opts.config.values,
  });
  // Moving the organization to another machine (migration.md).
  const moveSpaces = () => store.all({ includeArchived: false }).filter((sp) => sp.kind !== "super");
  const moveEligibility = () =>
    receiveEligibility({
      cluster,
      computer: spaceCtx(boot.superSpaceId).db,
      computerDir: layout.dir(boot.superSpaceId),
      personal: opts.config.values.variant === "personal",
    });
  const move = composeMove({
    config: opts.config,
    cluster,
    dataDir,
    nodeId: node.id,
    version: SERVER_VERSION,
    backups,
    secrets: {
      reveal: (name) => secrets.workspaceSecrets.reveal(name),
      put: (i) => secrets.workspaceSecrets.put(i),
      delete: (name) => secrets.workspaceSecrets.delete(name),
    },
    organization: () => ({ id: boot.workspaceId, name: organizationName(identity) ?? "Organization" }),
    sourceUrls: () => moveSourceUrls(publicUrl(), boundListener),
    spaces: () =>
      moveSpaces().map((sp) => ({
        id: sp.id,
        name: sp.name,
        sandbox: sp.kind === "local" ? "host" : sp.sandbox,
        bytes: diskBytes(join(dataDir, "spaces", sp.id)),
      })),
    criticalChecks: async () =>
      ((health.latest() ?? (await health.run())).checks ?? [])
        .filter((ch) => ch.status === "critical")
        .map((ch) => ch.id),
    otherNodes: () =>
      cluster.all<{ id: string; name: string }>(
        "select id, name from nodes where id != ? and removed_at is null",
        [node.id],
      ),
    quiesce: async () => {
      for (const sp of moveSpaces()) {
        await automations.hold(sp.id).catch(() => undefined);
        await manager.takeDown(sp, "stop").catch(() => undefined);
      }
    },
    resume: async () => {
      for (const sp of moveSpaces()) {
        automations.resume(sp.id);
        // The hold closed the space's automations; taking the hold off doesn't start them, so they're started here
        // (found 2026-11-14: after an undo the source's automations stayed off until the next restart).
        if (sp.archivedAt || hostClosed(sp.id)) continue;
        try {
          automations.forSpace(sp.id);
        } catch (e) {
          problem(`Couldn't start the automations of space ${sp.name}`, e);
        }
      }
      await manager.startAll();
    },
    tunnel: {
      stop: async () => {
        await settingsParts?.tunnel.stop();
      },
      start: async () => {
        await settingsParts?.tunnel.reconcile();
      },
    },
    fresh: () => moveEligibility().eligible,
    nodeSecretKey: () => key,
    sandbox: () => {
      const caps = runtime?.capabilities();
      return { containers: caps?.containers === true, vms: caps?.vms === true };
    },
    restart: () => {
      restartAsked = true;
      if (opts.backups?.restart) opts.backups.restart();
      else process.kill(process.pid, "SIGTERM");
    },
    health:
      opts.move?.health ??
      (async () => {
        const r = await health.run();
        return {
          healthy: r.overall !== "critical",
          checks: r.checks.map((ch) => ({ id: ch.id, status: ch.status })),
          spaces: moveSpaces().map((sp) => ({ id: sp.id, started: manager.status(sp.id) === "running" })),
        };
      }),
    audit: (action, details, actor) =>
      audit.record({
        actor: actor ? { type: "person", id: actor } : { type: "system", id: "system" },
        action: action as AuditAction,
        outcome: "success",
        target: { type: "move", id: String(details.moveId ?? "") },
        details,
      }),
    log: { info: (m) => log(`[move] ${m}`), warn: (m) => log(`[move] ${m}`) },
    ...(opts.move?.fetch ? { fetch: opts.move.fetch } : {}),
    ...(opts.move?.gateSettleMs !== undefined ? { gateSettleMs: opts.move.gateSettleMs } : {}),
  });
  registerMoveTools(registry, move.source, (personId) =>
    Boolean(
      personId &&
        cluster.get("select 1 as x from people where user_id = ? and role = 'owner' and removed_at is null", [
          personId,
        ]),
    ),
  );

  const app = createApp({
    registry: routed,
    auth: credentials,
    logUnexpected: unexpected,
    trustedProxies: () => cfg.trustedProxies ?? [],
    mount: (a) => {
      a.use("*", move.middleware);
      mountAuth(
        a,
        auth,
        passkeyHosts(() => ({
          origins: [
            ...(cfg.publicUrl ? [cfg.publicUrl] : []),
            ...(settingsParts?.tunnel.status().address
              ? [`https://${settingsParts.tunnel.status().address}`]
              : []),
            ...(settingsParts?.tunnel.activeDomains() ?? []).map((d) => `https://${d}`),
          ],
          example: publicUrl(),
        })),
      );
      mountSecondFactor(a, { ...identity, secondFactor });
      mountTurnpanelSignIn(a, {
        ctx: identity,
        addon: addon.client,
        account,
        config: () => opts.config,
        trustedOrigins: signInOrigins,
        key: derive(key, "turnpanel-signin"),
        workspaceName: () =>
          cluster.get<{
            name: string;
          }>("select name from workspace limit 1")?.name ?? "TurnPanel organization",
        passwordReset: () =>
          mail.sends("password_reset") && passwordResetAvailable(opts.config.values, mail.sender()),
      });
      // Readiness for whoever hands this computer over (TurnPanel Cloud's provisioning, a load balancer): 200 once
      // the node can start a space without waiting for its base image, else 503 with the download's progress
      // (base-image.md section 5, "Ready").
      a.get("/api/v1/health/ready", (c) => {
        const baseImage = settingsParts?.images.readiness() ?? { ready: true, state: "not_needed" };
        return c.json({ ready: baseImage.ready, baseImage }, baseImage.ready ? 200 : 503);
      });
      mountLogoRoute(a, { db: cluster });
      mountPwaRoutes(a, {
        db: cluster,
        name: () => organizationName(identity),
        uiDir: opts.uiDir,
      });
      mountSetup(
        a,
        identity,
        () => opts.config.values.variant ?? "server",
        () => opts.config.values,
      );
      mountBackupDownload(a, {
        registry: routed,
        browser: backupRestore.browser,
      });
      mountSetupRestore(a, {
        dataDir,
        runDir: join(dataDir, "run", "backups"),
        restic: setupResticFactory({
          runner: resticRunner,
          baseEnv: opts.hostEnv ?? {},
          runDir: join(dataDir, "run", "backups"),
          cacheDir: join(dataDir, "cache", "restic"),
        }),
        fetch: opts.backups?.fetch ?? ((url, init) => fetch(url, init)),
        //
        fresh: () =>
          !cluster.get("select 1 as x from spaces where kind != 'super'") &&
          (opts.config.values.variant === "personal"
            ? (cluster.get<{ n: number }>("select count(*) as n from people where removed_at is null")?.n ??
                0) <= 1
            : !cluster.get("select 1 as x from people where role = 'owner' and removed_at is null")),
        restoredFrom: () => {
          const row = cluster.get<{
            name: string;
            settings: string;
          }>("select name, settings from workspace limit 1");
          const at = row
            ? (
                JSON.parse(row.settings || "{}") as {
                  restored_from_backup?: {
                    at?: string;
                  };
                }
              ).restored_from_backup?.at
            : undefined;
          return row && at
            ? {
                at,
                organizationName: row.name,
              }
            : undefined;
        },
        validSetupToken: (token) =>
          Boolean(
            cluster.get(
              "select 1 as x from setup_links where token_hash = ? and used_at is null and expires_at > ?",
              [hashToken(token), new Date().toISOString()],
            ),
          ),
        nodeSecretKey: () => key,
        restart: () => {
          restartAsked = true;
          if (opts.backups?.restart) opts.backups.restart();
          else process.kill(process.pid, "SIGTERM");
        },
        log,
      });
      mountMoveRoutes(a, {
        source: move.source,
        target: move.target,
        dataDir,
        eligibility: moveEligibility,
        setupGuard: (c, token) => {
          const fresh = moveEligibility().eligible;
          if (!fresh) {
            throw new ApiError(
              "conflict",
              "This machine already has an organization, and a move never merges organizations.",
              {
                reason: "not_fresh",
              },
            );
          }
          const { origin } = c.get("origin");
          if (origin === "internal")
            throw new ApiError("not_found", "Setup can't be done from inside a space.");
          const valid =
            token &&
            cluster.get(
              "select 1 as x from setup_links where token_hash = ? and used_at is null and expires_at > ?",
              [hashToken(token), new Date().toISOString()],
            );
          const principal = c.get("principal");
          const ownerSession = principal?.caller === "session" && principal.workspaceRole === "owner";
          const ownerExists = cluster.get("select 1 from people where role = 'owner' and removed_at is null");
          if (ownerExists ? !ownerSession : origin !== "local" && !valid) {
            throw new ApiError(
              "forbidden",
              ownerExists
                ? "Sign in as this installation's owner, then open Settings > Move or import to receive the move."
                : "Receiving a move from another machine needs the setup link the server printed. Run `turnpanel setup-link` on the server for a fresh one.",
            );
          }
        },
      });
      mountPasswordLink(a, identity, derive(key, "password-links"), () => opts.config.values);
      mountPasswordReset(a, identity, derive(key, "password-links"), {
        mail: () => (mail.sends("password_reset") ? mail.sender() : undefined),
        config: () => opts.config.values,
        // The browser's own address when the organization answers on it, so the link opens where the person asked;
        // anything else (a forged Host, a script) gets the public address.
        linkBase: (c) => {
          const origin = c.req.header("origin");
          return origin && signInOrigins().includes(origin) ? origin : publicUrl();
        },
        organization: () => organizationName(identity),
        log,
      });
      mountMcp(a, {
        registry: routed,
        serverVersion: SERVER_VERSION,
        knowledge: knowledge.mcp,
        instructions: (principal, spaceId) =>
          spaceId
            ? [
                `TurnPanel space "${store.get(spaceId)?.name ?? spaceId}". Call context_get first for orientation. This credential is a ${principal.caller}${principal.scope ? ` with ${principal.scope} scope` : ""}.`,
                ...agentGuidance(
                  routed.visibleTo(principal, spaceId).map((t) => t.name),
                  principal.caller === "director",
                ),
              ].join("\n\n")
            : "TurnPanel organization. Space tools take a space argument; spaces_list shows the spaces this credential reaches.",
      });
      mountGithubCredential(a, {
        registry,
        accounts: githubAccounts,
        client: new GithubClient(opts.config),
        savedAccounts,
        audit,
        selections: githubSelections,
        cli: githubCli,
        resolveToken: (spaceId, personId) => secrets.delivery.githubToken(spaceId, personId),
      });
      mountModelEndpoint(a, {
        ...models.endpoint,
        backgroundCaller: (authorization) => {
          const token = /^Bearer (\S+)$/i.exec(authorization)?.[1];
          const lease = token ? backgroundModelTokens.get(token) : undefined;
          return lease && lease.expiresAt > Date.now() ? lease : undefined;
        },
      });
      automations.mountWebhooks(a);
      integrations.mountCallback(a);
      apps.mountRoutes(a, {
        selfId: node.id,
        home: (spaceId) => store.get(spaceId)?.homeNodeId,
        links: clusterParts.service.nodeLinks,
      });
      egress?.mount(a);
    },
  });
  appRef = app;
  app.get("/api/v1/version", (c) =>
    c.json({
      version: SERVER_VERSION,
      nodeId: node.id,
      edition: edition(),
      official: isOfficialAddonBuild(),
    }),
  );
  mountUi(app, opts.uiDir);

  // Files and Tailscale certificates must exist before the listener serves TLS; ACME needs the listener first.
  await tlsController.startBeforeListening();
  app.get("/.well-known/acme-challenge/*", (c) => {
    const body = tlsController.answerChallenge(c.req.path);
    return body === undefined ? c.text("Not found", 404) : c.text(body);
  });
  const challenge = tlsController.challenge();
  const listening: Listening = await listen({
    app,
    auth: credentials,
    stream,
    trustedProxies: () => cfg.trustedProxies ?? [],
    direct: directOn ? listenAddress : undefined,
    upgrade: (req, socket, head, listener) =>
      portTunnels.upgrade(req, socket, head, listener) ||
      (egress?.upgrade(req, socket, head, listener) ?? false),
    // The proxy listener always runs, so the tunnel add-on can be turned on without a restart.
    proxy: defaultProxySocket(dataDir, cfg.proxySocket),
    ...(settingsService.isPersonalInstallation()
      ? { proxyHostname: () => settingsParts?.tunnel.status().address ?? null }
      : {}),
    ...(cfg.proxySocketMode
      ? {
          proxyMode: cfg.proxySocketMode,
        }
      : {}),
    tls: tlsController.provider,
    ...(challenge
      ? {
          challenge,
        }
      : {}),
  });
  tlsController.attach(listening);
  tlsController.startAfterListening((err) => log(`TurnPanel HTTPS (acme) couldn't start: ${err.message}`));
  const bound = listening.direct;
  if (bound) boundListen = `${bound.host}:${bound.port}`;
  const proxyListener = defaultProxySocket(dataDir, cfg.proxySocket);
  // Without a direct listener the server is reached only through the proxy listener (the tunnel, a web server).
  const url = bound
    ? `${listening.secure ? "https" : "http"}://${bound.host === "0.0.0.0" ? "127.0.0.1" : bound.host}:${bound.port}`
    : publicUrl();
  if (bound) boundOrigin = new URL(url).origin;
  if (bound) boundListener = { host: bound.host, port: bound.port, secure: listening.secure };
  const superInternal = await listenInternal(app, {
    host: "127.0.0.1",
    port: 0,
  });
  superInternalPort = superInternal.port;

  // Background parts start once everything they call exists.
  const detachCurator = knowledge.attachCurator();
  const detachHarnessSync = knowledge.attachHarnessSync();
  rail.start();
  notifications.start();
  director.waker.start();
  account.start();
  // Started here, not where it is made: its first report reads the installed harnesses from the spaces.
  telemetry.start();
  health.start();
  serverUpdates.start();
  backups.start();
  backupRestore.start();
  await egress?.start();
  models.start().catch((e) => problem("The model manager couldn't start", e));
  for (const id of reachable()) {
    try {
      contexts().get(id);
    } catch (e) {
      problem(`Couldn't open space ${id}`, e);
    }
  }
  movedAway = () => move.mode().mode !== "normal";
  if (!movedAway()) {
    void manager.startAll().catch((error) => problem("Couldn't start spaces", error));
    void manager
      .sweepOrphans()
      .catch((error) => problem("Couldn't check for orphaned space runtimes", error));
  }
  // Spaces an import just made get their VMs like any other.
  hub.subscribe("workspace:import", (e) => {
    if (
      (
        e as {
          state?: string;
        }
      ).state === "complete"
    )
      void manager.startAll();
  });
  // Base images no space needs any more (neither the current one nor one a space, archived ones too, records) are
  // removed, at start and after each download: before 2026-11-13 nothing called prune, so every update's image stayed
  // on disk, a gigabyte at a time on a TurnPanel Cloud computer's small disk.
  const pruneImages = async () => {
    const parts = settingsParts;
    if (!parts) return;
    const inUse = new Set(
      store
        .all({ includeArchived: true })
        .map((space) => space.imageVersion)
        .filter((v): v is string => typeof v === "string"),
    );
    const run = await serverUpdates.combined?.status().catch(() => null);
    if (run) {
      inUse.add(run.previousImage);
      inUse.add(run.imageVersion);
    }
    void parts.images
      .prune(inUse)
      .then((removed) => {
        if (removed.length) console.log(`[images] removed base images no space uses: ${removed.join(", ")}`);
      })
      .catch((e: unknown) => problem("Removing old base images failed", e));
  };
  void pruneImages();
  // The images spaces record that this node doesn't have (a space moved or restored here) are downloaded too.
  settingsParts?.images.useSpaces(() =>
    store
      .all({ includeArchived: false })
      .map((space) => space.imageVersion)
      .filter((v): v is string => typeof v === "string"),
  );
  void settingsParts?.images.ensure();
  // A space that couldn't start because the node had no base image yet starts once the first one is downloaded.
  hub.subscribe("workspace:image", (e) => {
    if ((e as { state?: string }).state !== "done") return;
    if (!movedAway()) void manager.retryFailedStarts();
    void pruneImages();
  });
  void importer.resume().catch((e) => problem("The v1 import couldn't resume", e));
  // Migrations this node was running carry on from their state.
  migrations.resume();
  // The add-on first, then what runs on it: the tunnel, and the account readout's first refresh.
  void addon
    .start()
    .then(() => settingsParts?.tunnel.reconcile())
    .then(() => account.refresh())
    .catch((e) => problem("The TurnPanel add-on couldn't start", e));
  const needsOwner = (): boolean =>
    !cluster.get("select 1 as x from people where role = 'owner' and removed_at is null");
  const setupLink = () => {
    if (!needsOwner()) return null;
    // Without a direct listener the machine's own address answers nothing, so a link there would only mislead.
    if (!directOn && publicAddress.current().source === "local") return null;
    // With only Sign in with TurnPanel the owner is made on the server (`turnpanel setup`), never on the web.
    if (turnpanelOnly(opts.config.values)) return null;
    const { token } = createSetupLink(identity);
    return `${publicUrl()}/setup?token=${token}`;
  };
  await admin.server
    .start()
    .catch((e) => problem("The admin socket couldn't start, so host commands are unavailable", e));
  if (boot.firstStart) log(`TurnPanel: new organization ${boot.workspaceId} on node ${node.name}`);
  log(
    bound
      ? `TurnPanel ${SERVER_VERSION} listening on ${url}`
      : `TurnPanel ${SERVER_VERSION} listening on the proxy listener ${proxyListener} only (direct_listener is off)`,
  );
  // One-time repairs of stored data run now, in the background, a space at a time (ticket #134).
  contexts().startRepairs();
  move.start();
  return {
    url,
    nodeId: node.id,
    workspaceId: boot.workspaceId,
    superSpaceId: boot.superSpaceId,
    registry,
    cluster,
    clusterService: (clusterParts as ClusterParts).service,
    spaces,
    audit,
    backups,
    restores: backupRestore.restore,
    move: { source: move.source, target: move.target, mode: move.mode },
    log,
    setupLink,
    needsOwner,
    importer,
    migrations,
    restartRequested: () => restartAsked,
    stop: async () => {
      clearInterval(forwardTimer);
      // Each step is timed: one that hangs is named in the log and left behind (stop-steps.ts).
      await runStopSteps(
        [
          ["server forwards", () => serverForwards.stop()],
          ["port tunnels", () => portTunnels.closeAll()],
          ["health", () => health.stop()],
          ["server updates", () => serverUpdates.stop()],
          ["move", () => move.stop()],
          ["backup restore", () => backupRestore.stop()],
          ["backups", () => backups.stop()],
          ["account", () => account.stop()],
          ["rail", () => rail.stop()],
          ["curator", () => detachCurator()],
          ["harness sync", () => detachHarnessSync()],
          ["notifications", () => notifications.stop()],
          ["director", () => director.waker.stop()],
          ["TLS", () => tlsController.stop()],
          ["event streams", () => stream.closeAll()],
          [
            "terminals",
            () => {
              turnCleanup.stopAll();
              return terminals.stopAll();
            },
          ],
          ["tunnel", () => settingsParts?.tunnel.stop()],
          // Last delivery attempt while the add-on is still up.
          ["telemetry", () => telemetry.stop()],
          ["add-on", () => addon.stop()],
          [
            "base images",
            async () => {
              settingsParts?.images.stop();
              await settingsParts?.images.idle();
            },
          ],
          ["importer", () => importer.idle()],
          ["admin server", () => admin.server.stop()],
          ["cluster", () => clusterParts?.stop()],
          ["listener", () => listening.close()],
          ["internal listener", () => superInternal.close()],
          ["voice", () => voice.stop()],
          ["automations", () => automations.stop()],
          // Before the databases close; services on the host stop with the server, a VM keeps its own.
          ["services", () => services.stop()],
          ["GitHub sign-in", () => githubDevice.close()],
          ["GitHub CLI", () => githubCli.close()],
          ["integrations", () => integrations.close()],
          ["contexts", () => contexts().closeAll()],
          ["knowledge", () => knowledge.knowledge.close()],
          ["models", () => models.stop()],
          ["egress", () => egress?.stop()],
          ["space manager", () => manager.close()],
          // VMs keep running across a server restart; a runtime without that is stopped.
          ["spaces", () => (runtime?.detach ? runtime.detach() : manager.stopAll())],
        ],
        log,
      );
      logger.info("TurnPanel stopped");
      audit.close();
      cluster.close();
    },
  };
}

/** Whether a node can run regular spaces at all: in a VM, or in a container (space-runtime.md §6, §9). */
function canRunSandbox(caps: RuntimeCapabilities | undefined): boolean {
  return caps?.vms === true || caps?.containers === true;
}
