import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { ApiError, type healthTools, newId } from "@turnpanel/api";
import { endpoint, SETTINGS, type ServerConfig, type SettingName } from "@turnpanel/config";
import { edition } from "@turnpanel/edition";
import type { AddonClient } from "../addon/client.js";
import { logComponents, readLogs, scrubKnownShapes } from "./logger.js";

type HealthCheckResult = healthTools.HealthCheckResult;

/**
 * "Report a problem" (health.md §4). A bundle of the person's description, the health checks,
 * versions, the redacted configuration and recent logs, saved on this node as plain files the person
 * can open and review. It holds no job content, files, memory or secrets. Sending it is an outside
 * call through the config module, off unless the deployment turns it on and off in air-gapped mode.
 */

export interface ReportFile {
  name: string;
  bytes: number;
  summary: string;
}

export interface ReportMeta {
  id: string;
  createdAt: string;
  createdBy: string | null;
  space: string | null;
  hours: number;
  sentAt: string | null;
  sentTo: string | null;
}

export interface ReportDeps {
  config: ServerConfig;
  dataDir: string;
  logsDir: string;
  version: string;
  redactText(text: string): string;
  clock?(): Date;
  fetch?: typeof fetch;
  /** The TurnPanel add-on, the default way to send a report in official builds (addon.md §9). */
  addon?: AddonClient;
  /** The account token, when the account is connected; sent to the add-on with the report. */
  accountToken?: () => Promise<string | undefined>;
}

/** Where a report would go: a deployment's own address, or support through the add-on. */
type SendRoute = { via: "url"; url: string } | { via: "addon" };

const MAX_LOG_LINES_PER_COMPONENT = 2000;
const MAX_SEND_BYTES = 5 * 1024 * 1024;

/** Settings whose value is only a switch or a choice, so it says nothing about who runs the workspace. */
const SHOWN_AS_IS = new Set<SettingName>([
  "httpsMode",
  "smtpPort",
  "smtpSecurity",
  "airGap",
  "telemetry",
  "updateChecks",
  "releaseChannel",
  "logLevel",
  "modules",
]);

/** The configuration with everything that names a place, a person or a secret replaced by whether it is set. */
export function redactedConfig(config: ServerConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(SETTINGS) as SettingName[]) {
    const value = config.values[name];
    const key = SETTINGS[name].key;
    if (name === "marketplace")
      out[key] = value === "off" ? "off" : value === "on" || value === undefined ? "on" : "custom address";
    else if (SHOWN_AS_IS.has(name)) out[key] = value;
    else out[key] = value === undefined || (Array.isArray(value) && value.length === 0) ? "not set" : "set";
    out[`${key}_source`] = config.sources[name];
  }
  out.do_not_track = config.doNotTrack;
  out.in_docker = config.inDocker;
  return out;
}

export class ProblemReports {
  private readonly clock: () => Date;

  constructor(private readonly deps: ReportDeps) {
    this.clock = deps.clock ?? (() => new Date());
  }

  private dirOf(id: string): string {
    if (!/^rpt_[0-9a-z]{26}$/.test(id)) throw new ApiError("not_found", `There is no report called ${id}.`);
    return join(this.deps.dataDir, "node", "reports", id);
  }

  /**
   * Where a report would go, or why nowhere (addon.md §9): a `support_reports` URL goes straight there; with none,
   * official builds send through the add-on, and a build without it only saves reports.
   */
  private route():
    | { route: SendRoute }
    | { unavailable: string; code: "unavailable" | "unavailable_in_air_gap" } {
    const answer = endpoint("supportReports", this.deps.config);
    if ("url" in answer) return { route: { via: "url", url: answer.url } };
    if (answer.off === "air_gap")
      return {
        code: "unavailable_in_air_gap",
        unavailable:
          "This organization is air-gapped, so reports can't be sent. Save the report and share it another way.",
      };
    if (answer.off === "switched_off")
      return {
        code: "unavailable",
        unavailable:
          "Sending reports is switched off for this organization. Save the report and share it another way.",
      };
    const addon = this.deps.addon;
    if (addon?.has("support")) return { route: { via: "addon" } };
    const presence = addon?.presence() ?? "absent";
    return {
      code: "unavailable",
      unavailable:
        presence === "down"
          ? "The TurnPanel add-on isn't running right now, so the report can't be sent yet. Look at Health, or save the report and share it another way."
          : presence === "present"
            ? "This version of the TurnPanel add-on can't send reports. Update the add-on, or save the report and share it another way."
            : "This build of TurnPanel has no TurnPanel add-on and no support address set, so reports are only saved here. Open the report's folder to share it.",
    };
  }

  /** Why a report can't be sent, in plain words, or null when it can. */
  sendUnavailable(): string | null {
    const r = this.route();
    return "unavailable" in r ? r.unavailable : null;
  }

  create(input: {
    description: string;
    space: string | undefined;
    hours: number;
    checks: HealthCheckResult[];
    createdBy: string | undefined;
  }): { meta: ReportMeta; path: string; files: ReportFile[] } {
    const now = this.clock();
    const id = newId("report");
    const dir = this.dirOf(id);
    const clean = (t: string): string => scrubKnownShapes(this.deps.redactText(t));
    const written: ReportFile[] = [];
    const put = (name: string, text: string, summary: string) => {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, { mode: 0o600 });
      written.push({ name, bytes: Buffer.byteLength(text), summary });
    };

    put("description.txt", `${clean(input.description)}\n`, "What you wrote about the problem.");
    put(
      "checks.json",
      `${clean(JSON.stringify(input.checks, null, 2))}\n`,
      `${input.checks.length} health check results${input.space ? " for this space" : ""}.`,
    );
    put(
      "versions.json",
      `${JSON.stringify(
        {
          turnpanel: this.deps.version,
          edition: edition(),
          node: process.version,
          os: `${process.platform} ${release()}`,
          arch: process.arch,
          cpus: cpus().length,
          memoryGiB: Math.round(totalmem() / 1024 ** 3),
          modules: this.deps.config.values.modules ?? [],
        },
        null,
        2,
      )}\n`,
      "TurnPanel, Node and operating system versions, and the size of this computer.",
    );
    put(
      "config.json",
      `${JSON.stringify(redactedConfig(this.deps.config), null, 2)}\n`,
      "Settings with addresses, names and secrets replaced by whether they are set.",
    );

    const since = new Date(now.getTime() - input.hours * 3_600_000).toISOString();
    const components = logComponents(this.deps.logsDir);
    for (const component of components) {
      const lines = readLogs({
        dir: this.deps.logsDir,
        component,
        since,
        space: input.space,
        limit: MAX_LOG_LINES_PER_COMPONENT,
      });
      if (lines.length === 0) continue;
      const text = lines.map((l) => clean(JSON.stringify(l))).join("\n");
      put(
        `logs/${component}.jsonl`,
        `${text}\n`,
        `${lines.length} ${component} log lines from the last ${input.hours} hours.`,
      );
    }

    const meta: ReportMeta = {
      id,
      createdAt: now.toISOString(),
      createdBy: input.createdBy ?? null,
      space: input.space ?? null,
      hours: input.hours,
      sentAt: null,
      sentTo: null,
    };
    writeFileSync(join(dir, "report.json"), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    written.push({
      name: "report.json",
      bytes: statSync(join(dir, "report.json")).size,
      summary: "Which report this is and when it was made.",
    });
    return { meta, path: dir, files: written };
  }

  load(id: string): { meta: ReportMeta; path: string; files: ReportFile[] } {
    const dir = this.dirOf(id);
    let meta: ReportMeta;
    try {
      meta = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as ReportMeta;
    } catch {
      throw new ApiError("not_found", `There is no report called ${id}. Build one with health.report.`);
    }
    const files: ReportFile[] = [];
    const walk = (rel: string) => {
      for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
        const name = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(name);
        else files.push({ name, bytes: statSync(join(dir, name)).size, summary: "" });
      }
    };
    walk("");
    return { meta, path: dir, files };
  }

  /** Sends a built report to support. Returns where it went (the host only). */
  async send(id: string): Promise<{
    destination: string;
    /** The reference support gave (through the add-on), shown to the person. */
    reference: string | null;
    meta: ReportMeta;
    path: string;
    files: ReportFile[];
  }> {
    const chosen = this.route();
    if ("unavailable" in chosen) throw new ApiError(chosen.code, chosen.unavailable);
    const report = this.load(id);
    const payload = {
      reportId: id,
      version: this.deps.version,
      files: report.files.map((f) => ({
        name: f.name,
        text: readFileSync(join(report.path, f.name), "utf8"),
      })),
    };
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > MAX_SEND_BYTES) {
      throw new ApiError(
        "quota_exceeded",
        "The report is too large to send. Build one with fewer hours of logs, or save it and share it another way.",
      );
    }
    if (chosen.route.via === "addon") {
      let sent: { id: string };
      try {
        const token = await this.deps.accountToken?.().catch(() => undefined);
        sent = await (this.deps.addon as AddonClient).supportReport(payload, token);
      } catch (err) {
        throw new ApiError(
          "unavailable",
          `The report couldn't be sent (${(err as Error).message}). It is still saved on this node.`,
        );
      }
      const destination = "TurnPanel support";
      const meta = { ...report.meta, sentAt: this.clock().toISOString(), sentTo: destination };
      writeFileSync(join(report.path, "report.json"), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
      return { destination, reference: sent.id, meta, path: report.path, files: report.files };
    }
    const answer = chosen.route;
    let res: Response;
    try {
      res = await (this.deps.fetch ?? fetch)(answer.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new ApiError(
        "unavailable",
        `The report couldn't be sent (${(err as Error).message}). It is still saved on this node.`,
      );
    }
    if (!res.ok)
      throw new ApiError(
        "unavailable",
        `Support answered ${res.status}, so the report wasn't received. It is still saved on this node.`,
      );
    const destination = new URL(answer.url).host;
    const meta = { ...report.meta, sentAt: this.clock().toISOString(), sentTo: destination };
    writeFileSync(join(report.path, "report.json"), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    return { destination, reference: null, meta, path: report.path, files: report.files };
  }
}
