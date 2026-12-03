import type { harnessTools } from "@turnpanel/api";

type Health = harnessTools.HarnessHealth;

const UNCHECKED: Health = { state: "unchecked", problem: null, checkedAt: null };

/**
 * Whether each installed harness runs, per space (harnesses.md §6, "Repair"). Fed by the Tools page's checks and
 * by every job start, so a harness that stopped working shows as broken with what it said, and Reinstall is offered.
 * Kept in memory: after a server restart every harness is unchecked until it is checked or started again.
 */
export class HarnessHealthStore {
  private readonly rows = new Map<string, Health>();

  constructor(private readonly clock: () => Date = () => new Date()) {}

  get(spaceId: string, harness: string): Health {
    return this.rows.get(key(spaceId, harness)) ?? UNCHECKED;
  }

  ok(spaceId: string, harness: string): void {
    this.rows.set(key(spaceId, harness), {
      state: "ok",
      problem: null,
      checkedAt: this.clock().toISOString(),
    });
  }

  broken(spaceId: string, harness: string, problem: string): void {
    this.rows.set(key(spaceId, harness), { state: "broken", problem, checkedAt: this.clock().toISOString() });
  }

  forget(spaceId: string, harness: string): void {
    this.rows.delete(key(spaceId, harness));
  }
}

const key = (spaceId: string, harness: string) => `${spaceId}/${harness}`;
