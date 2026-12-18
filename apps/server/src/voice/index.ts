import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AuditRecordInput } from "@turnpanel/api";
import type { LocalSpeech } from "@turnpanel/api/tools/voice";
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
import { voiceLog } from "./trace.js";

export { type GeminiSocket, GeminiVoiceEngine, type SocketFactory } from "./gemini-engine.js";
export { type JobPort, registryJobPort } from "./job-port.js";
export { VoiceServiceImpl } from "./service.js";
export { VoiceSessions } from "./sessions.js";
export { secretCredentials, type VoiceCredentials, VoiceSettingsStore } from "./settings.js";
export { createVoiceTopicHooks } from "./stream.js";
export { registerVoiceTools, type VoiceToolsDeps } from "./tools.js";
export type { VoiceService, VoiceSession, VoiceSink } from "./types.js";

/** Probe only our launcher at startup. Custom workers keep their original pipe protocol. */
export function installedSpeech(worker: string | undefined, automatic: boolean): LocalSpeech[] {
  if (!worker || !isAbsolute(worker)) return [];
  try {
    if (!automatic) {
      accessSync(worker, constants.X_OK);
      const file = statSync(worker);
      if (!file.isFile()) return [];
      if (basename(worker) !== "run.sh") return ["soprano"];
      // Recognize a private copy even if its helper is missing. Never run
      // --check on a custom pipe worker just because it is named run.sh.
      const script = file.size <= 64 * 1024 ? readFileSync(worker, "utf8") : "";
      const bundled =
        script.startsWith("#!/bin/sh\n# TurnPanel local voice launcher\n") ||
        (script.includes(". ./platform.sh") && script.includes(".venv/ready"));
      if (!bundled) return ["soprano"];
      if (!existsSync(join(dirname(worker), "platform.sh"))) return [];
    }
    const result = execFileSync(worker, ["--check"], {
      env: { PATH: "/usr/bin:/bin" },
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
    if (result === "soprano") return ["soprano"];
  } catch {
    // Missing or incomplete setup must never prevent the server from starting.
  }
  return [];
}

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
  const config = o.config();
  const worker = config.values.localVoiceWorker;
  const installed = installedSpeech(worker, config.sources.localVoiceWorker === "default");
  const settings = new VoiceSettingsStore(o.cluster, installed);
  const local = worker && installed.length ? new LocalEngine(worker) : undefined;
  const { voiceDebug, dataDir } = o.config().values;
  const log = voiceDebug === "on" && dataDir ? voiceLog(dataDir) : undefined;
  const service = new VoiceServiceImpl({
    log,
    local,
    gemini,
    settings,
    credentials: o.credentials,
    registry: o.registry,
    hub: o.hub,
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
      log?.close();
    },
  };
}
