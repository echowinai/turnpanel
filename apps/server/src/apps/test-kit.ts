import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnyTool, Principal } from "@turnpanel/api";
import {
  agentTools,
  appTools,
  jobTools,
  memoryTools,
  requestTools,
  surfaceTools as uiTools,
  webTools,
  workspaceTools,
} from "@turnpanel/api";
import { vi } from "vitest";
import { ProgramState } from "../automations/state.js";
import { Broker } from "../broker/broker.js";
import { TokenIssuer } from "../identity/tokens.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import type { BridgeJob } from "./bridge.js";
import { createApps } from "./create-apps.js";
import type { AppProgramDeps } from "./own-tools.js";
import type { ScaffoldFile } from "./scaffold.js";
import type { AppRenderer } from "./service.js";
import type { InstallRequests } from "./tools.js";

// The tests that use this kit build apps, which runs past the default five seconds when the whole suite shares the
// machine.
vi.setConfig({ testTimeout: 20_000 });

export const SPACE = "spc_alpha";
export const SAM = "usr_sam";
export const PRIYA = "usr_priya";
export const VIEWER = "usr_viewer";
/** In the organization and in another space, never in SPACE. */
export const ELSEWHERE = "usr_ada";
/** A second space Sam can install apps in (Priya only views it), for copying and moving apps. */
export const OTHER = "spc_gamma";
export const SAM_PHOTO = "data:image/png;base64,iVBORw0KGgo=";

const toolsIn = (mod: Record<string, unknown>): AnyTool[] =>
  Object.values(mod).filter(
    (v): v is AnyTool => typeof v === "object" && v !== null && "exposure" in v && "input" in v,
  );

/** One space with apps wired as the server would wire them, and a few fictional people. */
export function setupApps(
  options: {
    withMemoryTool?: boolean;
    /** Where a job's install that needs approval is recorded; absent, it is only the call's result. */
    requests?: InstallRequests;
    renderer?: AppRenderer;
    /** Runs apps' own tool programs; absent, those tools answer `unavailable`. */
    programs?: Partial<AppProgramDeps> & { launcher: AppProgramDeps["launcher"] };
    /** The names of another space's secrets and variables, for copying apps there. */
    secretNames?: (spaceId: string) => readonly string[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "tp-apps-"));
  mkdirSync(join(dir, "spaces", SPACE, "folder"), { recursive: true });
  // Each space has its own database, as on a server.
  const dbs = new Map<string, Database>();
  const dbOf = (spaceId: string): Database => {
    let d = dbs.get(spaceId);
    if (!d) {
      d = Database.openMemory("space");
      dbs.set(spaceId, d);
    }
    return d;
  };
  const db = dbOf(SPACE);
  const hub = new Hub();
  const facts = new FakeFacts()
    .space(SPACE)
    .person(SAM, "member")
    .person(PRIYA, "member")
    .person(VIEWER, "member")
    .member(SAM, SPACE, "member")
    .member(PRIYA, SPACE, "member")
    .member(VIEWER, SPACE, "viewer")
    .space("spc_beta")
    .person(ELSEWHERE, "member")
    .member(ELSEWHERE, "spc_beta", "member")
    .space(OTHER)
    .member(SAM, OTHER, "member")
    .member(PRIYA, OTHER, "viewer");
  const broker = new Broker(facts);
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(broker, audit, [
    ...toolsIn(agentTools),
    ...toolsIn(appTools),
    ...toolsIn(uiTools),
    ...toolsIn(jobTools),
    ...toolsIn(memoryTools),
    ...toolsIn(webTools),
    ...toolsIn(requestTools),
    workspaceTools.peopleMyProfile,
    workspaceTools.peopleInSpace,
  ]);
  const names: Record<string, string> = {
    [SAM]: "Sam Rivera",
    [PRIYA]: "Priya Shah",
    [VIEWER]: "Vic Viewer",
    [ELSEWHERE]: "Ada Brandt",
  };
  const shown: { jobId: string; appId: string; view?: string | undefined }[] = [];
  // The space's jobs as the bridge sees them, for job.check and job.open.
  const jobs = new Map<string, BridgeJob>();
  const tokens = new TokenIssuer(new Uint8Array(32).fill(9));
  const apps = createApps({
    dataDir: dir,
    // The first statement also starts the database worker, which a slow machine can take over 2 seconds to do.
    statementTimeoutMs: 60_000,
    hub,
    registry,
    broker,
    audit,
    space: (id) => ({ db: dbOf(id), state: new ProgramState(dbOf(id)) }),
    otherSpace: (id) =>
      ({ [SPACE]: { name: "Alpha" }, [OTHER]: { name: "Gamma" }, spc_beta: { name: "Beta" } })[id],
    ...(options.secretNames ? { secretNames: options.secretNames } : {}),
    tokenKey: new Uint8Array(32).fill(5),
    displayName: (p) => names[p] ?? p,
    job: (_space, jobId) => jobs.get(jobId),
    ...(options.renderer ? { renderer: options.renderer } : {}),
    ...(options.programs
      ? {
          programs: {
            tokens,
            apiUrl: () => "http://turnpanel.internal",
            guestDir: (_space: string, appId: string) => join(dir, "spaces", SPACE, "folder", "apps", appId),
            ...options.programs,
          },
        }
      : {}),
    ...(options.requests ? { requests: options.requests } : {}),
    showApp: (i) => {
      shown.push(i);
      return { surfaceId: "srf_x", seen: true };
    },
  });
  apps.registerTools(registry);
  // Stand-ins so manifests can declare these tools; no test calls them.
  registry.implement(jobTools.jobsStart, () => {
    throw new Error("not used in these tests");
  });
  // The viewer's own profile as the server answers it: whoever the credential is for, never anyone the app names.
  registry.implement(workspaceTools.peopleMyProfile, (_input, ctx) => {
    const id = ctx.principal.personId as string;
    return { id, name: names[id] ?? id, image: id === SAM ? SAM_PHOTO : null };
  });
  // The space's people as the server answers them: everyone the broker lets reach the space, and no one else.
  registry.implement(workspaceTools.peopleInSpace, (_input, ctx) => ({
    items: Object.keys(names)
      .filter((id) => broker.effectiveSpaceRole(id, ctx.spaceId as string) !== undefined)
      .map((id) => ({ id, name: names[id] as string, image: id === SAM ? SAM_PHOTO : null })),
  }));
  if (options.withMemoryTool) {
    registry.implement(memoryTools.memorySearch, () => ({ items: [] }));
  }
  const published: { topic: string; event: unknown }[] = [];
  hub.tap((topic, event) => published.push({ topic, event }));

  const principal = (personId: string): Principal => ({
    caller: "session",
    personId,
    spaces: "all",
    origin: "local",
  });
  const call = (p: Principal, tool: string, input: unknown, space = SPACE) =>
    registry.call({ principal: p, tool, space, input });

  /** Creates, optionally rewrites files, and installs an app as Sam. */
  async function installed(
    files: ScaffoldFile[] = [],
    patchManifest: Record<string, unknown> = {},
    by: Principal = session(SAM),
  ) {
    const created = (await call(by, "apps.create", { name: "Reading list", template: "tracker" })) as {
      appId: string;
    };
    const appId = created.appId;
    const read = apps.appService.projects.readManifest(SPACE, appId);
    if (!read.ok) throw new Error(read.problems.join());
    const manifest = { ...read.manifest, ...patchManifest };
    await call(by, "apps.write", {
      appId,
      files: [{ path: "manifest.json", content: JSON.stringify(manifest) }, ...files],
    });
    const result = (await call(by, "apps.install", { appId })) as { status: string; manifestHash: string };
    return { appId, result };
  }

  const open = (personId: string, appId: string) => apps.bridge.open(principal(personId), SPACE, appId);

  return {
    dir,
    db,
    dbOf,
    hub,
    registry,
    broker,
    audit,
    facts,
    tokens,
    apps,
    shown,
    jobs,
    published,
    call,
    principal,
    installed,
    open,
    cleanup: async () => {
      await apps.databases.closeAll();
      for (const d of dbs.values()) d.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type AppsKit = ReturnType<typeof setupApps>;
