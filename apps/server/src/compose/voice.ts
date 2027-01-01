import type { AuditRecordInput } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { ToolRegistry } from "../registry/registry.js";
import type { SpaceSecrets } from "../secrets/store.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import {
  type CreateVoiceOptions,
  createVoice,
  registerVoiceTools,
  secretCredentials,
} from "../voice/index.js";

/** Local Director speech and the dormant Gemini implementation (voice.md). Its stream hooks go to the stream server. */
export function composeVoice(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  hub: Hub;
  cluster: Database;
  dataDir: string;
  audit: { record(input: AuditRecordInput): unknown };
  spaceSecrets: SpaceSecrets;
  workspaceSecrets: WorkspaceSecrets;
  /** Tests replace the speech engines and the job layer. */
  overrides?: Pick<CreateVoiceOptions, "jobs" | "socket">;
}) {
  const voice = createVoice({
    config: () => o.config,
    hub: o.hub,
    registry: o.registry,
    audit: o.audit,
    cluster: o.cluster,
    ...o.overrides,
    credentials: secretCredentials({ spaceSecrets: o.spaceSecrets, workspaceSecrets: o.workspaceSecrets }),
  });
  registerVoiceTools(o.registry, voice.tools);
  return { stream: voice.stream, stop: () => voice.stop() };
}
