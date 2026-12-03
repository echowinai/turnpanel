import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { AuditRecordInput, NetworkPolicy } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { Hono } from "hono";
import type { Broker } from "../broker/broker.js";
import {
  EgressProxy,
  GvproxyForwarder,
  LoginCallbacks,
  mountPreviews,
  type Previews,
} from "../egress/index.js";
import type { HarnessProcess, ProcessLauncher } from "../harnesses/types.js";
import type { AppEnv, Authenticator } from "../http/app.js";
import { listenInternal } from "../http/listen.js";
import type { Listener } from "../http/origin.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { ProxyBinding } from "../secrets/delivery.js";
import type { SpaceRecord, SpaceStore } from "../spaces/space-store.js";

/** Where a space's certificate bundle is in its VM: system roots plus the space's own CA (vm-networking.md §4). */
export const CA_BUNDLE_PATH = "/space/.turnpanel/ca-bundle.pem";
export const CA_ONLY_PATH = "/space/.turnpanel/ca.pem";
const SYSTEM_ROOTS = "/etc/ssl/certs/ca-certificates.crt";
const SERVICE_USER = "space-runner";

export interface EgressParts {
  egress: EgressProxy;
  loginCallbacks: LoginCallbacks;
  closeSpace(spaceId: string): Promise<void>;
  /** Mounts the preview routes in the app. */
  mount(app: Hono<AppEnv>): void;
  /** For `listen({ upgrade })`: previews' WebSockets. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, listener: Listener): boolean;
  /** Runs before a space's VM is ensured: its proxy port must exist before it boots. */
  beforeEnsure(space: SpaceRecord): Promise<void>;
  /** Runs after: serves the internal listener the VM reaches `turnpanel.internal` on. */
  afterEnsure(space: SpaceRecord): Promise<void>;
  /** Binds a job's proxied secrets and returns the variables that make its processes trust the space's CA. */
  prepareJob(spaceId: string, jobId: string, proxy: readonly ProxyBinding[]): Record<string, string>;
  /** Wraps a space's launcher so a job's bindings go when its last process does. */
  wrapLauncher(launcher: ProcessLauncher): ProcessLauncher;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** The egress proxy, previews, login callbacks and the internal listeners of VM spaces (vm-networking.md). */
export function composeEgress(o: {
  config: ServerConfig;
  dataDir: string;
  runtime: SpaceRuntime;
  store: SpaceStore;
  broker: Broker;
  nodeId: string;
  audit: { record(input: AuditRecordInput): unknown };
  auth: Authenticator;
  trustedProxies: () => readonly string[];
  /** The app to serve on each space's internal listener; looked up late because it is built after this. */
  app: () => Hono<AppEnv>;
  log(line: string): void;
}): EgressParts {
  const cfg = o.config.values;
  const local = (): SpaceRecord[] =>
    o.store.all({ includeArchived: false }).filter((s) => s.kind === "regular" && s.homeNodeId === o.nodeId);
  const policy = (spaceId: string): NetworkPolicy =>
    o.store.get(spaceId)?.networkPolicy ?? { mode: "offline" };

  const egress = new EgressProxy({
    dataDir: o.dataDir,
    policy,
    airGapped: () => cfg.airGap === true,
    internalAllow: () => cfg.internalAllow ?? [],
    allowedAddresses: () => cfg.allowedAddresses ?? [],
    audit: o.audit,
    spaceIds: () => local().map((s) => s.id),
  });
  const loginCallbacks = new LoginCallbacks({
    forwarder: new GvproxyForwarder((id) => o.runtime.apiSocket?.(id)),
  });
  let previews: Previews | undefined;
  const internal = new Map<string, { close(): Promise<void> }>();
  const caReady = new Set<string>();

  const installCa = async (spaceId: string): Promise<void> => {
    try {
      const agent = o.runtime.agent(spaceId);
      const ca = await egress.caCertificate(spaceId);
      let roots = "";
      try {
        roots = Buffer.from(
          await agent.fs.readFile(SERVICE_USER, SYSTEM_ROOTS, { maxBytes: 4 * 1024 * 1024 }),
        ).toString("utf8");
      } catch {
        // Without the system roots the bundle holds only the space's CA: HTTPS to the web still goes through the proxy's tunnel, which doesn't need it.
      }
      await agent.fs.write(SERVICE_USER, CA_BUNDLE_PATH, Buffer.from(`${roots.trimEnd()}\n${ca}`), {
        mode: 0o644,
        makeDirs: true,
      });
      // Chromium trusts NSS, not the bundle: the agent imports this file into the browser's database at browser.start.
      await agent.fs.write(SERVICE_USER, CA_ONLY_PATH, Buffer.from(ca), { mode: 0o644, makeDirs: true });
      caReady.add(spaceId);
    } catch (err) {
      o.log(`Couldn't install the egress CA in space ${spaceId}: ${(err as Error).message}`);
    }
  };

  o.runtime.on("status", (e) => {
    if (e.status === "running") void installCa(e.spaceId);
    else {
      caReady.delete(e.spaceId);
      if (e.status === "stopped" || e.status === "crashed") {
        void previews?.closeSpace(e.spaceId);
        void loginCallbacks.closeSpace(e.spaceId);
      }
    }
  });

  return {
    egress,
    loginCallbacks,
    async closeSpace(spaceId) {
      const results = await Promise.allSettled([
        loginCallbacks.closeSpace(spaceId),
        previews?.closeSpace(spaceId),
        internal.get(spaceId)?.close(),
        egress.closeSpace(spaceId),
      ]);
      if (results[2]?.status === "fulfilled") internal.delete(spaceId);
      caReady.delete(spaceId);
      const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      if (failures.length)
        throw new AggregateError(failures, "Some space network listeners could not close.");
    },
    mount(app) {
      previews = mountPreviews(app, {
        auth: o.auth,
        trustedProxies: o.trustedProxies,
        isMember: (personId, spaceId) => o.broker.effectiveSpaceRole(personId, spaceId) !== undefined,
        listPorts: (spaceId) => o.runtime.agent(spaceId).listPorts(),
        forwarder: new GvproxyForwarder((id) => o.runtime.apiSocket?.(id)),
        audit: o.audit,
      });
    },
    upgrade: (req, socket, head, listener) => previews?.upgrade(req, socket, head, listener) ?? false,
    async beforeEnsure(space) {
      await egress.ensureSpace(space.id);
    },
    async afterEnsure(space) {
      // Warm browser startup must import the CA after it is installed, including on a resumed space.
      await installCa(space.id);
      if (internal.has(space.id) || !o.runtime.internalListener) return;
      const where = o.runtime.internalListener(space.id);
      internal.set(space.id, await listenInternal(o.app(), { host: where.host, port: where.port }));
    },
    prepareJob(spaceId, jobId, proxy): Record<string, string> {
      egress.setBindings(spaceId, jobId, proxy);
      if (!caReady.has(spaceId)) return {};
      return {
        SSL_CERT_FILE: CA_BUNDLE_PATH,
        NODE_EXTRA_CA_CERTS: CA_BUNDLE_PATH,
        REQUESTS_CA_BUNDLE: CA_BUNDLE_PATH,
        CURL_CA_BUNDLE: CA_BUNDLE_PATH,
        GIT_SSL_CAINFO: CA_BUNDLE_PATH,
      };
    },
    wrapLauncher: (launcher) => jobCountingLauncher(launcher, (jobId) => egress.clearBindings(jobId)),
    start: () => egress.start(),
    async stop() {
      for (const server of internal.values()) await server.close();
      internal.clear();
      await egress.stop();
    },
  };
}

/**
 * A space's launcher that calls `ended` once a job's last process has ended, so its egress bindings go. Everything
 * else the launcher does passes through: without reading and removing files the credential broker can't keep a new
 * sign-in or read back a refreshed one (harnesses.md section 6), and a stopped job's processes would stay.
 */
export function jobCountingLauncher(
  launcher: ProcessLauncher,
  ended: (jobId: string) => void,
): ProcessLauncher {
  const live = new Map<string, number>();
  return {
    writeFile: (opts) => launcher.writeFile(opts),
    ...(launcher.readFile ? { readFile: launcher.readFile.bind(launcher) } : {}),
    ...(launcher.removeFile ? { removeFile: launcher.removeFile.bind(launcher) } : {}),
    ...(launcher.linkSkills ? { linkSkills: launcher.linkSkills.bind(launcher) } : {}),
    ...(launcher.endJobProcesses ? { endJobProcesses: launcher.endJobProcesses.bind(launcher) } : {}),
    ...(launcher.installHarness ? { installHarness: launcher.installHarness.bind(launcher) } : {}),
    async start(opts): Promise<HarnessProcess> {
      const proc = await launcher.start(opts);
      const jobId = opts.jobId;
      if (!jobId) return proc;
      live.set(jobId, (live.get(jobId) ?? 0) + 1);
      void proc.exited.then(() => {
        const left = (live.get(jobId) ?? 1) - 1;
        if (left > 0) live.set(jobId, left);
        else {
          live.delete(jobId);
          ended(jobId);
        }
      });
      return proc;
    },
  };
}
