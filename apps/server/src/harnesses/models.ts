import type { ReportedModels } from "./types.js";

/**
 * The models each harness last reported in each space (harnesses.md section 3, Models), kept in memory: a running
 * job's harness says which models its account has, and `harnesses.models` offers those until a newer report.
 */
export class HarnessModelReports {
  private readonly reports = new Map<string, ReportedModels & { at: number }>();

  constructor(private readonly clock: () => number = Date.now) {}

  report(spaceId: string, harness: string, models: ReportedModels): void {
    if (models.items.length === 0) return;
    this.reports.set(`${spaceId}/${harness}`, { ...models, at: this.clock() });
  }

  /**
   * Drops the space's report for the harness: it was installed, updated, reinstalled or removed, so its models may
   * have changed (harnesses.md section 3, Models).
   */
  forget(spaceId: string, harness: string): void {
    this.reports.delete(`${spaceId}/${harness}`);
  }

  /** The last report, when it is no older than `maxAgeMs`. */
  get(spaceId: string, harness: string, maxAgeMs = Number.POSITIVE_INFINITY): ReportedModels | undefined {
    const r = this.reports.get(`${spaceId}/${harness}`);
    if (!r || this.clock() - r.at > maxAgeMs) return undefined;
    return { items: r.items, defaultModel: r.defaultModel };
  }
}
