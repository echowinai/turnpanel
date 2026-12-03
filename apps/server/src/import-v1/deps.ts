import type { Principal } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { ProgramState } from "../automations/state.js";
import type { IdentityContext } from "../identity/people.js";
import type { ModelStore, ProviderKind } from "../models/store.js";
import type { SpaceSecrets } from "../secrets/store.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import type { DetectOptions } from "./paths.js";
import type { V1KeySource } from "./v1-secrets.js";

/** One imported space as the importer needs it; the server builds these from its space contexts and stores. */
export interface SpaceHandle {
  spaceId: string;
  /** The host folder behind `/space`. */
  folder: string;
  /** The space database. */
  db: Database;
  state: ProgramState;
  /** Re-reads `<folder>/memory` into the index. */
  syncMemory(): Promise<unknown>;
  /** Records the copied skills as revisions. */
  syncSkills(): unknown;
  /** The space's automations, when its scheduler is running here. Without it, consent is left for the member. */
  automations?: {
    sync(): void;
    list(): { id: string; file: string }[];
    consent(id: string, personId: string, grant: boolean): unknown;
  };
}

/** What the importer needs from the app service (`AppService.write` and `appDatabase`). */
export interface AppsPort {
  write(
    spaceId: string,
    appId: string,
    files: readonly { path: string; content: string; encoding: "utf8" | "base64" }[],
    deletions: readonly string[],
  ): unknown;
  appDatabase(spaceId: string, appId: string): { kvSet(key: string, value: unknown): Promise<unknown> };
}

export interface ModelsPort {
  store: ModelStore;
  /** `<data>/models`: one folder per model, which is what the engine's router reads. */
  modelsDir: string;
  /** Tells the engine which models exist (the download service's `onChanged`). */
  changed(): Promise<void>;
}

export interface ProvidersPort {
  set(
    input: { name: string; kind: ProviderKind; baseUrl?: string; apiKey?: string; models: string[] },
    by: string,
  ): Promise<unknown>;
}

export interface ImportHooks {
  /** Called after each unit of work is journalled. Tests throw here to simulate a crash. */
  afterUnit?(step: string, index: number): void;
}

export interface ImportDeps {
  /** `<data>`: the manifest and journal go in `<data>/migration`. */
  dataDir: string;
  cluster: Database;
  identity: IdentityContext;
  spaces: SpaceStore;
  hub: Hub;
  config: () => ServerConfig;
  nodeId: string;
  superSpaceId: string;
  /** Whether regular spaces can run on this node; when not, they are imported parked. */
  canRunSpaces: boolean;
  /** What runs the regular spaces it makes: containers on a node that has them and no VMs (space-runtime.md §9). */
  sandbox?: "vm" | "container";
  /** Where to look for v1. */
  detect: DetectOptions;
  /** How to open v1's secret key. */
  v1Key: V1KeySource;
  space(spaceId: string): SpaceHandle;
  workspaceSecrets: WorkspaceSecrets;
  spaceSecrets: SpaceSecrets;
  apps?: AppsPort;
  models?: ModelsPort;
  providers?: ProvidersPort;
  /** Where a space's `/work` is on the host, when it has one; otherwise files are staged in `/space/import/files`. */
  workDir?(spaceId: string): string | undefined;
  /** A set-password link for a person, when the server can make one. */
  passwordLink?(personId: string): Promise<string | undefined> | string | undefined;
  hooks?: ImportHooks;
  clock?: () => Date;
}

export function ownerPrincipal(personId: string): Principal {
  return { caller: "session", personId, workspaceRole: "owner", spaces: "all", origin: "internal" };
}
