import { client, RequestError } from "@agentclientprotocol/sdk/unstable";
import type { HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { endProcess, type Json, withTimeout } from "../streams.js";
import type { ProcessLauncher, ReportedModels } from "../types.js";
import { acpModelsFrom, streamOf } from "./acp-adapter.js";

/** The harness answered that the person isn't signed in. */
export class AcpSignedOut extends Error {}

/**
 * Asks an ACP harness for its models without a job (harnesses.md section 3, Models): starts it as the person, in a
 * config folder of its own and the default mode's launch config, opens a session with no tools and reads the models
 * that `session/new` offers. No prompt is sent, so nothing runs and no model is used.
 */
interface ProbeOptions {
  entry: HarnessCatalogueEntry;
  launcher: ProcessLauncher;
  command: string;
  user: string;
  home: string;
  timeoutMs: number;
}

export async function probeAcpModels(opts: ProbeOptions): Promise<ReportedModels> {
  return acpModelsFrom(await probeAcpRequest(opts, "session/new", { cwd: opts.home, mcpServers: [] }));
}

export async function probeAcpRequest(opts: ProbeOptions, method: string, params: Json): Promise<Json> {
  const { entry, home } = opts;
  const profile = entry.acp;
  if (!profile) throw new Error(`${entry.id} isn't an ACP harness.`);
  const mode = profile.modes[entry.defaultPermissionMode] ?? {};
  const dir = `${home}/.${entry.id}-turnpanel/models`;
  const fill = (text: string) =>
    text.replaceAll("{jobDir}", dir).replaceAll("{workdir}", home).replaceAll("{home}", home);
  for (const file of mode.files ?? []) {
    await opts.launcher.writeFile({
      user: opts.user,
      path: fill(file.path),
      bytes: new TextEncoder().encode(fill(file.content)),
      mode: 0o600,
    });
  }
  const env: Record<string, string> = { HOME: home, NO_COLOR: "1" };
  for (const [k, v] of Object.entries(profile.isolation ?? {})) env[k] = fill(v);
  for (const [k, v] of Object.entries(mode.env ?? {})) env[k] = fill(v);
  const proc = await opts.launcher.start({
    user: opts.user,
    argv: [opts.command, ...profile.args],
    cwd: home,
    env,
    label: `${entry.id} ${method === "session/new" ? "models" : "usage"}`,
  });
  // A session with no prompt should ask nothing; anything that does is refused.
  const app = client({ name: "turnpanel" })
    .onRequest("*", (ctx) => {
      throw RequestError.methodNotFound(ctx.method);
    })
    .onNotification("*", () => {});
  const connection = app.connect(streamOf(proc, () => {}));
  const request = (method: string, params: unknown) =>
    connection.agent.request(method, params) as Promise<Json>;
  try {
    return await withTimeout(
      (async () => {
        await request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "turnpanel", title: "TurnPanel", version: "2.0.0" },
        });
        try {
          return await request(method, params);
        } catch (err) {
          if (err instanceof RequestError && err.code === -32000) throw new AcpSignedOut();
          throw err;
        }
      })(),
      opts.timeoutMs,
      `${entry.label} did not answer the probe in time.`,
    );
  } finally {
    void endProcess(proc, 2000).catch(() => {});
  }
}
