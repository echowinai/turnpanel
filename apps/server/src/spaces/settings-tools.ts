import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiError, automationTools, migrationTools, spaceTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import type { SpaceRecord, SpaceStore } from "./space-store.js";

type View = spaceTools.SpaceSettingsView;

/** The `space_settings` keys (data-schemas.md section 3). Other modules read them by these names. */
const KEYS = {
  description: "description",
  automationStartupGraceSeconds: "automation_startup_grace_seconds",
  defaultHarnessModel: "default_harness_model",
  subagentHarnesses: "subagent_harnesses",
  fallbackModel: "fallback_model",
  backgroundModel: "background_model",
  backgroundAgent: "background_agent",
  idleTimeoutMinutes: "idle_timeout_minutes",
  concurrentJobLimit: "concurrent_job_limit",
  maxSubagents: "max_subagents",
  browserCdp: "browser.cdp",
  browserMaxTabs: "browser.max_tabs",
  autoContinue: "auto_continue",
  autoContinueLimit: "auto_continue_limit",
  alwaysAllow: "always_allow",
} as const;

export const DEFAULT_IDLE_MINUTES = 10;
/** 0 means no limit: a new space runs as many jobs at once as it is given. */
export const DEFAULT_CONCURRENT_JOBS = 0;
export const DEFAULT_BROWSER_TABS = 20;
/** How many times in a row a job continues by itself after usage limits, unless the space says otherwise. */
export const DEFAULT_AUTO_CONTINUE_LIMIT = 5;

function read(db: Database, key: string): unknown {
  const row = db.get<{ value: string }>("select value from space_settings where key = ?", [key]);
  return row ? JSON.parse(row.value) : undefined;
}

function write(db: Database, key: string, value: unknown): void {
  if (value === null || value === undefined) db.run("delete from space_settings where key = ?", [key]);
  else
    db.run(
      "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
      [key, JSON.stringify(value)],
    );
}

/** Whether jobs continue by themselves after a usage limit, and how often in a row (harnesses.md section 6). */
export function readAutoContinue(db: Database): { enabled: boolean; limit: number } {
  const limit = read(db, KEYS.autoContinueLimit);
  return {
    enabled: read(db, KEYS.autoContinue) !== false,
    limit: typeof limit === "number" && limit >= 1 ? limit : DEFAULT_AUTO_CONTINUE_LIMIT,
  };
}

/** Whether the space lets jobs use Always allow (harnesses.md §7); on unless a space admin turned it off. */
export function readAlwaysAllow(db: Database): boolean {
  return read(db, KEYS.alwaysAllow) !== false;
}

/** The space's default harness and model, or null for pi on its default model. */
export function readDefaultHarnessModel(db: Database): View["defaultHarnessModel"] {
  const parsed = spaceTools.defaultHarnessModel.safeParse(read(db, KEYS.defaultHarnessModel));
  return parsed.success ? parsed.data : null;
}

/** The harnesses and models agents may start sub-agents on, or null for any installed harness and model. */
export function readSubAgentHarnesses(db: Database): View["subagentHarnesses"] {
  const parsed = spaceTools.subAgentAllowList.safeParse(read(db, KEYS.subagentHarnesses));
  return parsed.success ? parsed.data : null;
}

export function readBackgroundAgent(db: Database): View["backgroundAgent"] {
  const parsed = spaceTools.backgroundAgent.nullable().safeParse(read(db, KEYS.backgroundAgent));
  return parsed.success ? parsed.data : undefined;
}

export function readSpaceSettings(db: Database): View {
  const str = (k: string) => (read(db, k) as string | undefined) ?? null;
  return {
    description: str(KEYS.description),
    automationStartupGraceSeconds:
      (read(db, KEYS.automationStartupGraceSeconds) as number | undefined) ??
      automationTools.DEFAULT_STARTUP_GRACE_SECONDS,
    defaultHarnessModel: readDefaultHarnessModel(db),
    subagentHarnesses: readSubAgentHarnesses(db),
    fallbackModel: str(KEYS.fallbackModel),
    backgroundModel: str(KEYS.backgroundModel),
    backgroundAgent: readBackgroundAgent(db),
    idleTimeoutMinutes: (read(db, KEYS.idleTimeoutMinutes) as number | undefined) ?? DEFAULT_IDLE_MINUTES,
    concurrentJobLimit: (read(db, KEYS.concurrentJobLimit) as number | undefined) ?? DEFAULT_CONCURRENT_JOBS,
    maxSubagents: (read(db, KEYS.maxSubagents) as number | undefined) ?? 0,
    browserCdp: read(db, KEYS.browserCdp) === true,
    browserMaxTabs: (read(db, KEYS.browserMaxTabs) as number | undefined) ?? DEFAULT_BROWSER_TABS,
    autoContinue: readAutoContinue(db).enabled,
    autoContinueLimit: readAutoContinue(db).limit,
    alwaysAllow: readAlwaysAllow(db),
  };
}

const CONFIRM_TTL_MS = 5 * 60_000;

export interface SpaceSettingsToolsDeps {
  store: SpaceStore;
  db(spaceId: string): Database;
  /** Signs delete confirmation tokens. */
  key: Buffer;
  /** Whether a harness is installed in the space (a default must be one that can run). */
  harnessInstalled?(spaceId: string, harness: string): boolean;
  /** Runs when a model setting changes, so the model manager can warm or release. */
  modelChanged?(spaceId: string): void;
  canRunBackgroundAgent?(spaceId: string, agent: spaceTools.BackgroundAgent): boolean;
  nodeId: string;
  destroy(space: SpaceRecord): Promise<string[]>;
  retryCleanup(spaceId: string, sandbox?: SpaceRecord["sandbox"]): Promise<string[]>;
  /** Moves the space to a base image. */
  updateImage(
    space: SpaceRecord,
    version: string,
  ): Promise<{ imageVersion: string; previous: string | null; rolledBack: boolean }>;
  latestImage(): Promise<string | null>;
  /** What deleting would lose, in words. */
  describeLoss(space: SpaceRecord): string;
  now?(): number;
}

const sign = (key: Buffer, ...parts: (string | number)[]) =>
  createHmac("sha256", key).update(JSON.stringify(parts)).digest("base64url");

function matchesToken(given: string, expected: string): boolean {
  const actual = Buffer.from(given);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function deleteToken(key: Buffer, personId: string, spaceId: string, nodeId: string, expires: number) {
  return `${nodeId}.${expires}.${sign(key, "delete", personId, spaceId, nodeId, expires)}`;
}

export function confirmsSpaceDeletion(
  key: Buffer,
  now: number,
  personId: string,
  spaceId: string,
  nodeId: string,
  token?: string,
): boolean {
  if (!token) return false;
  const expires = Number(token.split(".")[1]);
  return (
    Number.isFinite(expires) &&
    expires >= now &&
    matchesToken(token, deleteToken(key, personId, spaceId, nodeId, expires))
  );
}

/** space.settings.get/set, spaces.delete and space.image.update (screens.md section 5). */
export function registerSpaceSettingsTools(registry: ToolRegistry, deps: SpaceSettingsToolsDeps): void {
  const now = () => deps.now?.() ?? Date.now();

  registry.implement(spaceTools.spaceSettingsGet, (_input, ctx) => {
    const db = deps.db(ctx.spaceId as string);
    const settings = readSpaceSettings(db);
    const from = migrationTools.migratedFrom.safeParse(read(db, "migrated_from"));
    const to = migrationTools.migratedTo.safeParse(read(db, "migrated_to"));
    // "Migrated to Beta" only while Beta exists (space-migration.md §6).
    const toExists = to.success && deps.store.get(to.data.spaceId) !== undefined;
    return {
      ...settings,
      migratedFrom: from.success ? from.data : null,
      migratedTo: toExists && to.success ? to.data : null,
    };
  });

  registry.implement(spaceTools.spaceSettingsSet, (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const db = deps.db(spaceId);
    const harness = input.defaultHarnessModel?.harness;
    if (harness && deps.harnessInstalled && !deps.harnessInstalled(spaceId, harness))
      throw new ApiError(
        "invalid_input",
        `${harness} isn't installed in this space. Install it from Tools first.`,
      );
    for (const entry of input.subagentHarnesses ?? []) {
      if (deps.harnessInstalled && !deps.harnessInstalled(spaceId, entry.harness))
        throw new ApiError(
          "invalid_input",
          `${entry.harness} isn't installed in this space. Install it from Tools first.`,
        );
    }
    const backgroundAgent = input.backgroundAgent;
    const chosenAgent =
      backgroundAgent && ctx.principal.personId
        ? { ...backgroundAgent, personId: ctx.principal.personId }
        : null;
    if (backgroundAgent && (!chosenAgent || !deps.canRunBackgroundAgent?.(spaceId, chosenAgent)))
      throw new ApiError(
        "invalid_input",
        "Install the agent and sign in with your account before choosing it.",
      );
    const map: [keyof typeof input, string][] = [
      ["description", KEYS.description],
      ["automationStartupGraceSeconds", KEYS.automationStartupGraceSeconds],
      ["defaultHarnessModel", KEYS.defaultHarnessModel],
      ["subagentHarnesses", KEYS.subagentHarnesses],
      ["fallbackModel", KEYS.fallbackModel],
      ["backgroundModel", KEYS.backgroundModel],
      ["idleTimeoutMinutes", KEYS.idleTimeoutMinutes],
      ["concurrentJobLimit", KEYS.concurrentJobLimit],
      ["maxSubagents", KEYS.maxSubagents],
      ["browserCdp", KEYS.browserCdp],
      ["browserMaxTabs", KEYS.browserMaxTabs],
      ["autoContinue", KEYS.autoContinue],
      ["autoContinueLimit", KEYS.autoContinueLimit],
      ["alwaysAllow", KEYS.alwaysAllow],
    ];
    db.transaction(() => {
      for (const [field, key] of map) if (input[field] !== undefined) write(db, key, input[field]);
      if (backgroundAgent !== undefined) {
        // A JSON null is an explicit Off choice. An absent row is eligible for migration.
        db.run(
          "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
          [KEYS.backgroundAgent, JSON.stringify(chosenAgent)],
        );
      }
      if (
        input.backgroundModel !== undefined &&
        backgroundAgent === undefined &&
        input.backgroundModel !== null
      )
        write(db, KEYS.backgroundAgent, undefined);
    });
    if (
      input.defaultHarnessModel !== undefined ||
      input.fallbackModel !== undefined ||
      input.backgroundModel !== undefined
    )
      deps.modelChanged?.(spaceId);
    return readSpaceSettings(db);
  });

  registry.implement(spaceTools.spacesDelete, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const personId = ctx.principal.personId as string;
    const space = deps.store.get(spaceId);
    if (space?.kind === "super") throw new ApiError("conflict", "Computer can't be deleted.");
    if (space?.kind === "director")
      throw new ApiError(
        "conflict",
        "A Director space can't be deleted directly. Turn Director off in Director settings instead.",
      );
    if (!input.confirmationToken && space) {
      const expires = now() + CONFIRM_TTL_MS;
      return {
        deleted: false,
        confirmationToken: deleteToken(deps.key, personId, spaceId, deps.nodeId, expires),
        willDelete: deps.describeLoss(space),
      };
    }
    if (!confirmsSpaceDeletion(deps.key, now(), personId, spaceId, deps.nodeId, input.confirmationToken))
      throw new ApiError(
        "forbidden",
        "That confirmation has expired or is for another space. Ask to delete again to get a new one.",
      );
    if (!space) return { deleted: true, confirmationToken: null, willDelete: "" };

    const warnings = await deps.destroy(space);
    const sandbox = space.kind === "regular" ? space.sandbox : undefined;
    ctx.audit({
      action: "space.deleted",
      outcome: "success",
      target: { type: "space", id: space.id, name: space.name },
    });
    return {
      deleted: true,
      confirmationToken: null,
      willDelete: deps.describeLoss(space),
      ...(warnings.length
        ? {
            cleanup: {
              nodeId: deps.nodeId,
              sandbox,
              token: sign(deps.key, "cleanup", personId, spaceId, sandbox ?? ""),
              warnings,
            },
          }
        : {}),
    };
  });

  registry.implement(spaceTools.spacesRetryCleanup, async (input, ctx) => {
    const { spaceId, nodeId, sandbox, token } = input;
    const personId = ctx.principal.personId as string;
    if (
      nodeId !== deps.nodeId ||
      !matchesToken(token, sign(deps.key, "cleanup", personId, spaceId, sandbox ?? ""))
    )
      throw new ApiError("forbidden", "This clean-up receipt is invalid for this person or node.");
    return { warnings: await deps.retryCleanup(spaceId, sandbox) };
  });

  registry.implement(spaceTools.spaceImageUpdate, async (input, ctx) => {
    const space = deps.store.require(ctx.spaceId as string);
    const version = input.version ?? (await deps.latestImage());
    if (!version)
      throw new ApiError("conflict", "This node has no newer base image. Download one from Settings first.");
    return deps.updateImage(space, version);
  });
}
