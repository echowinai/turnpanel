import type { healthTools } from "@turnpanel/api";
import { overallStatus, runChecks, sortChecks, verificationCheck } from "./checks.js";
import { FactCollector, type HealthSources } from "./facts.js";
import { logComponents, readLogs } from "./logger.js";
import { ProblemReports, type ReportDeps } from "./report.js";

type HealthCheckResult = healthTools.HealthCheckResult;
type HealthStatus = healthTools.HealthStatus;
type LogLevel = healthTools.LogLevel;
type LogLineView = healthTools.LogLineView;

export interface HealthServiceDeps {
  sources: HealthSources;
  /** Pieces the problem report needs, apart from where to read logs from. */
  report: Omit<ReportDeps, "config" | "dataDir" | "clock">;
  /** Called once when a check turns critical, to tell workspace admins (notifications.md, type `system`). */
  onCritical?(check: HealthCheckResult): void;
  intervalMs?: number;
}

export interface HealthReadout {
  overall: HealthStatus;
  checkedAt: string;
  checks: HealthCheckResult[];
}

const FIVE_MINUTES = 5 * 60_000;

/** Runs the checks every five minutes and on demand, and serves logs and problem reports. */
export class HealthService {
  readonly reports: ProblemReports;
  private readonly collector: FactCollector;
  private timer: NodeJS.Timeout | undefined;
  private last: HealthReadout | undefined;
  private critical = new Set<string>();

  constructor(private readonly deps: HealthServiceDeps) {
    this.collector = new FactCollector(deps.sources);
    this.reports = new ProblemReports({
      ...deps.report,
      config: deps.sources.config,
      dataDir: deps.sources.dataDir,
      ...(deps.sources.clock ? { clock: deps.sources.clock } : {}),
    });
  }

  /** Runs every check now. `space` limits the readout to one space's checks. */
  async run(opts: { space?: string | undefined; verifyAudit?: boolean } = {}): Promise<HealthReadout> {
    const facts = await this.collector.collect(opts.verifyAudit ? { verifyAudit: true } : {});
    const all = sortChecks(runChecks(facts));
    this.notifyNewlyCritical(all);
    const readout = { overall: overallStatus(all), checkedAt: facts.now.toISOString(), checks: all };
    this.last = readout;
    return opts.space ? this.forSpace(readout, opts.space) : readout;
  }

  /** The readout of the last run, if any. */
  latest(): HealthReadout | undefined {
    if (!this.last) return;
    // Worker completion and manual verification can change the chain between scheduled checks.
    const chain = verificationCheck(
      this.deps.sources.audit.status(),
      this.deps.sources.clock?.() ?? new Date(),
    );
    const checks = sortChecks(this.last.checks.map((c) => (c.id === chain.id ? chain : c)));
    return { ...this.last, checks, overall: overallStatus(checks) };
  }

  private forSpace(readout: HealthReadout, space: string): HealthReadout {
    const checks = readout.checks.filter((c) => c.scope === "space" && c.spaceId === space);
    return { overall: overallStatus(checks), checkedAt: readout.checkedAt, checks };
  }

  private notifyNewlyCritical(checks: HealthCheckResult[]): void {
    const now = new Set<string>();
    for (const c of checks) {
      if (c.status !== "critical") continue;
      const key = `${c.id}:${c.spaceId ?? ""}`;
      now.add(key);
      if (!this.critical.has(key)) {
        try {
          this.deps.onCritical?.(c);
        } catch {
          // Telling admins is best effort; the check itself is still shown.
        }
      }
    }
    this.critical = now;
  }

  start(): void {
    if (this.timer) return;
    const tick = () => {
      this.run().catch(() => undefined);
    };
    this.timer = setInterval(tick, this.deps.intervalMs ?? FIVE_MINUTES);
    this.timer.unref();
    tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  logs(query: {
    space?: string | undefined;
    component?: string | undefined;
    level: LogLevel;
    limit: number;
    since?: string | undefined;
  }): { lines: LogLineView[]; components: string[] } {
    const dir = this.deps.report.logsDir;
    const lines = readLogs({ dir, ...query }).map((l) => ({
      time: l.time,
      level: l.level,
      component: l.component,
      message: l.message,
      ...(l.space ? { space: l.space } : {}),
      ...(l.job ? { job: l.job } : {}),
    }));
    return { lines, components: logComponents(dir) };
  }
}
