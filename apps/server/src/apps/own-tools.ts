import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type AnyTool, ApiError, exposedTo, humanizeToolName, newId, type Principal } from "@turnpanel/api";
import { z } from "zod";
import type { ProcessLauncher } from "../harnesses/types.js";
import type { TokenIssuer } from "../identity/tokens.js";
import { SPACE_RUNNER_USER } from "../jobs/space-owner.js";
import type { CallContext, DynamicTool, DynamicToolProvider } from "../registry/registry.js";
import { createRedactor } from "../secrets/redact.js";
import type { AppManifest } from "./manifest.js";
import type { AppService } from "./service.js";

/** What running an app's tool program needs from the rest of the server (apps.md section 6). */
export interface AppProgramDeps {
  /** The space's process launcher, looked up on each call: a VM that is down has none. */
  launcher(spaceId: string): ProcessLauncher;
  tokens: Pick<TokenIssuer, "issueRunToken">;
  /** Where TurnPanel's API is from the process's side. */
  apiUrl(spaceId: string): string;
  /** An app's folder as the process sees it (`/space/apps/<id>` in a VM, the host folder in the Super Space). */
  guestDir(spaceId: string, appId: string): string;
  /**
   * The space's variables and secrets for a run of a tool program, as a job or program run of the space gets them
   * (secrets.md §2): the program runs as the space, so never a person's own. The values come back for redaction.
   */
  prepare?(
    spaceId: string,
    run: { runId: string; user: string },
  ): Promise<{ env: Record<string, string>; redact: { name: string; value: string }[] }>;
  /** Limits; the defaults are the ones in the spec. */
  timeoutMs?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
}

export const TOOL_TIMEOUT_MS = 60_000;
export const TOOL_MAX_OUTPUT_BYTES = 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const TOKEN_SLACK_MS = 60_000;

/** The registry name of an app's own tool. */
export const ownToolName = (appId: string, name: string): string => `apps.${appId}.${name}`;

/** The app an `apps.<appId>.<name>` tool belongs to, or undefined for any other name. */
export function ownToolApp(tool: string): string | undefined {
  return /^apps\.(app_[0-9a-z]{26})\.[a-z][a-z0-9_-]*$/.exec(tool)?.[1];
}

type ManifestTool = AppManifest["tools"][number];

interface OwnToolContext {
  appId: string;
  tool: string;
  program: string;
  space: string;
}

/**
 * The tools installed apps give to agents (apps.md section 6): each manifest tool is a dynamic registry tool
 * `apps.<appId>.<name>`, and a call runs the tool's program from the app's `bin/` in the space. The registry
 * validates, asks the broker, records `tool.called` and runs the call exactly as for any other tool; this class
 * says what exists and runs it. It is the one place that audits `app.tool_called`.
 */
export class AppOwnTools implements DynamicToolProvider {
  constructor(
    private readonly apps: AppService,
    private readonly programs: AppProgramDeps | undefined,
  ) {}

  list(principal: Principal, spaceId: string): readonly DynamicTool[] {
    const out: DynamicTool[] = [];
    for (const app of this.apps.store(spaceId).list()) {
      if (!app.enabled) continue;
      // An app, or one of its tool programs, sees only its own tools.
      if (principal.appId && principal.appId !== app.id) continue;
      for (const t of app.manifest.tools)
        out.push(
          toDynamic(
            spaceId,
            app.id,
            app.manifest.name,
            t,
            this.apps.iconUrl(spaceId, app.manifest) ?? undefined,
          ),
        );
    }
    return out;
  }

  async call(tool: DynamicTool, input: unknown, ctx: CallContext): Promise<unknown> {
    const ref = tool.auditContext as unknown as OwnToolContext;
    const spaceId = ctx.spaceId as string;
    const target = { type: "app", id: ref.appId, name: ref.tool, space: spaceId };
    const outcome = (result: "success" | "failure", reason?: string) =>
      ctx.audit({
        action: "app.tool_called",
        outcome: result,
        ...(reason ? { reason } : {}),
        target,
      });
    try {
      const app = this.apps.store(spaceId).get(ref.appId);
      if (!app?.enabled) throw new ApiError("conflict", `${tool.name} belongs to an app that is turned off.`);
      const result = await this.run(spaceId, ref, input, ctx.principal);
      outcome("success");
      return result;
    } catch (error) {
      outcome("failure", ApiError.from(error).code);
      throw error;
    }
  }

  private async run(
    spaceId: string,
    ref: OwnToolContext,
    input: unknown,
    principal: Principal,
  ): Promise<unknown> {
    const deps = this.programs;
    if (!deps)
      throw new ApiError("unavailable", "This server can't run apps' own tools: it has no process launcher.");
    // A tool program calling its own app's tools would loop; it has the app's other tools to work with.
    if (principal.caller === "app" && principal.runId)
      throw new ApiError(
        "forbidden",
        "A tool's program can't call the app's tools. Put shared work in a script.",
      );

    const name = ownToolName(ref.appId, ref.tool);
    const hostProgram = join(this.apps.projects.dir(spaceId, ref.appId), "bin", ref.program);
    if (!existsSync(hostProgram)) {
      throw new ApiError(
        "not_found",
        `${name} runs bin/${ref.program} in the app's folder, and there is no such file. Write it with apps.write, or fix "program" in manifest.json.`,
      );
    }
    // Files written through apps.write have no execute bit; the host sees the same files as the space.
    // Executable files are opened to everyone in the sandbox too (0o777).
    try {
      if (process.platform !== "win32") chmodSync(hostProgram, 0o777);
    } catch {
      // Left as it is: the launcher's error says if it can't run.
    }

    const timeoutMs = deps.timeoutMs ?? TOOL_TIMEOUT_MS;
    const maxOutput = deps.maxOutputBytes ?? TOOL_MAX_OUTPUT_BYTES;
    const dir = deps.guestDir(spaceId, ref.appId);
    const runId = newId("run");
    const secrets = deps.prepare
      ? await deps.prepare(spaceId, { runId, user: SPACE_RUNNER_USER })
      : { env: {}, redact: [] };
    // Neither the answer nor an error may carry a value the program was given.
    const redactor = createRedactor(secrets.redact);
    const token = deps.tokens.issueRunToken(runId, {
      spaceId,
      appId: ref.appId,
      ...(principal.service ? { service: principal.service } : {}),
      ...(principal.personId ? { personId: principal.personId } : {}),
      ttlMs: timeoutMs + TOKEN_SLACK_MS,
    });
    const label = `app ${ref.appId} tool ${ref.tool}`;
    const proc = await deps.launcher(spaceId).start({
      user: SPACE_RUNNER_USER,
      argv: [`${dir}/bin/${ref.program}`],
      cwd: dir,
      // TurnPanel's own variables go last: nothing a space sets may replace them.
      env: {
        ...secrets.env,
        TURNPANEL_URL: deps.apiUrl(spaceId),
        TURNPANEL_TOKEN: token,
        TURNPANEL_APP: ref.appId,
        TURNPANEL_APP_TOOL: ref.tool,
      },
      label,
      // The run's secret files and proxy bindings go when its process ends, as a job's do.
      jobId: runId,
    });

    let timedOut = false;
    let tooBig = false;
    let kill: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      void proc.signal("SIGTERM").catch(() => undefined);
      kill = setTimeout(() => void proc.signal("SIGKILL").catch(() => undefined), deps.killGraceMs ?? 5000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);

    const chunks: Uint8Array[] = [];
    let size = 0;
    let stderr = "";
    const decoder = new TextDecoder();
    try {
      await proc.write(JSON.stringify(input ?? {})).catch(() => undefined);
      await proc.closeStdin().catch(() => undefined);
      await Promise.all([
        (async () => {
          for await (const chunk of proc.stdout) {
            size += chunk.length;
            if (size > maxOutput) {
              if (!tooBig) {
                tooBig = true;
                stop();
              }
              continue;
            }
            chunks.push(chunk);
          }
        })(),
        (async () => {
          for await (const chunk of proc.stderr) {
            stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL_CHARS);
          }
        })(),
      ]).catch(() => undefined);
      const exit = await proc.exited;

      const printed = redactor.redactText(stderr.trim()).text;
      const tail = printed ? ` What it printed on stderr: ${printed}` : "";
      if (timedOut)
        throw new ApiError(
          "unavailable",
          `${name} was still running after ${Math.round(timeoutMs / 1000)} seconds, so it was stopped.${tail}`,
        );
      if (tooBig)
        throw new ApiError(
          "internal",
          `${name} printed more than ${Math.round(maxOutput / 1024)} KiB. Print a smaller JSON answer.${tail}`,
        );
      if (exit.code !== 0) {
        const hint =
          exit.code === 126 || exit.code === 127
            ? ` Check that bin/${ref.program} starts with a #! line and can run in the space.`
            : "";
        throw new ApiError(
          "internal",
          `${name} failed: ${exit.signal ? `ended by ${exit.signal}` : `exit code ${exit.code}`}.${hint}${tail}`,
        );
      }
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") return null;
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new ApiError(
          "internal",
          `${name} must print one JSON value on stdout, and this wasn't JSON. It began: ${redactor.redactText(text).text.slice(0, 200)}${tail}`,
        );
      }
      return redactor.redact(answer).value;
    } finally {
      clearTimeout(timer);
      if (kill) clearTimeout(kill);
    }
  }
}

function toDynamic(
  spaceId: string,
  appId: string,
  appName: string,
  t: ManifestTool,
  iconUrl?: string,
): DynamicTool {
  const jsonSchema = { ...t.input } as Record<string, unknown>;
  let input: AnyTool["input"] = z.looseObject({});
  try {
    input = z.fromJSONSchema(jsonSchema) as AnyTool["input"];
  } catch {
    // A schema zod can't turn into a validator still reaches the program, which checks its own input.
  }
  return {
    name: ownToolName(appId, t.name),
    display: {
      name: appName,
      title: t.annotations?.title ?? humanizeToolName(t.name),
      ...(iconUrl ? { iconUrl } : {}),
    },
    description: `${t.description} (A tool of the app ${appName}. Its answer is whatever the app's program prints.)`,
    input,
    output: z.unknown(),
    access: "act",
    annotations: t.annotations,
    sink: false,
    exposure: exposedTo("session", "key", "job", "run", "app"),
    scope: "space",
    inputJsonSchema: jsonSchema,
    // Names the app and tool, never the arguments (audit.md section 6).
    auditContext: { appId, tool: t.name, program: t.program, space: spaceId },
  } as DynamicTool;
}
