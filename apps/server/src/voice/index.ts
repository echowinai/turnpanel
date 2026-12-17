import type { AuditRecordInput } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { ToolRegistry } from "../registry/registry.js";
import type { Hub } from "../stream/hub.js";
import { GeminiVoiceEngine, type SocketFactory } from "./gemini-engine.js";
import { type JobPort, registryJobPort } from "./job-port.js";
import { LocalEngine } from "./local-engine.js";
import { VoiceServiceImpl } from "./service.js";
import { VoiceSessions } from "./sessions.js";
import { type VoiceCredentials, VoiceSettingsStore } from "./settings.js";
import { createVoiceTopicHooks } from "./stream.js";
import type { VoiceToolsDeps } from "./tools.js";

export { type GeminiSocket, GeminiVoiceEngine, type SocketFactory } from "./gemini-engine.js";
export { type JobPort, registryJobPort } from "./job-port.js";
export { VoiceServiceImpl } from "./service.js";
export { VoiceSessions } from "./sessions.js";
export { secretCredentials, type VoiceCredentials, VoiceSettingsStore } from "./settings.js";
export { createVoiceTopicHooks } from "./stream.js";
export { registerVoiceTools, type VoiceToolsDeps } from "./tools.js";
export type { VoiceService, VoiceSession, VoiceSink } from "./types.js";

export interface CreateVoiceOptions {
  config: () => ServerConfig;
  hub: Hub;
  registry: ToolRegistry;
  audit: { record(input: AuditRecordInput): unknown };
  cluster: ConstructorParameters<typeof VoiceSettingsStore>[0];
  credentials: VoiceCredentials;
  jobs?: JobPort;
  socket?: SocketFactory;
}

/**
 * Builds the voice service and everything around it. The lead wires the result:
 * `registerVoiceTools(registry, voice.tools)`, `voice` as `voice: voice.stream` in the stream server's deps,
 * and `voice.stop()` on shutdown.
 */
export function createVoice(o: CreateVoiceOptions) {
  const gemini = new GeminiVoiceEngine({ config: o.config, socket: o.socket });
  const settings = new VoiceSettingsStore(o.cluster);
  const worker = o.config().values.localVoiceWorker;
  const local = worker ? new LocalEngine(worker) : undefined;
  const service = new VoiceServiceImpl({
    local,
    gemini,
    settings,
    credentials: o.credentials,
    jobs: o.jobs ?? registryJobPort(o.registry, o.hub),
  });
  const sessions = new VoiceSessions({ service, hub: o.hub, audit: o.audit });
  const tools: VoiceToolsDeps = { sessions, settings, credentials: o.credentials, gemini, local };
  return {
    settings,
    service,
    sessions,
    tools,
    stream: createVoiceTopicHooks(sessions),
    stop: async () => {
      await sessions.stopAll();
      local?.shutdown();
    },
  };
}
