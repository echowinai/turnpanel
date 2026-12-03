import { ApiError, type Job } from "@turnpanel/api";
import type { AccountService, AccountSwitch, JobAccounts } from "../jobs/job-service.js";
import { SPACE_OWNER } from "../jobs/space-owner.js";
import type { RotationOutcome, SavedAccounts } from "./store.js";

export interface JobAccountsDeps {
  saved: SavedAccounts;
  /** Tells the job's owner what automatic switching did. */
  notify(n: { personId: string; spaceId: string; jobId: string; title: string; body: string }): void;
  /** Records an automatic switch in the audit log. */
  audit(e: { personId: string; spaceId: string; jobId: string; service: string; accountId?: string }): void;
}

/** The most jobs whose accounts in use are remembered; the oldest are forgotten first. */
const REMEMBERED_JOBS = 5000;
/** Several jobs that find every account out at once tell the person once in this long. */
const EXHAUSTED_NOTICE_MS = 30 * 60_000;

/**
 * Automatic switching between a person's accounts, for the job service of one space (harnesses.md §6, "Several
 * accounts"). Each process start notes which accounts the job's process got, so a limit it hits is put down to
 * that account even when another job switched since.
 */
export function jobAccounts(deps: JobAccountsDeps): (spaceId: string) => JobAccounts {
  const inUse = new Map<string, Partial<Record<AccountService, string>>>();
  /** When each person was last told every account with a service is out, by `person/service`. */
  const toldExhausted = new Map<string, number>();
  const serviceOf = (job: Job, service: AccountService) => (service === "github" ? "github" : job.harness);
  const remember = (jobId: string, service: AccountService, accountId: string | undefined) => {
    const entry = inUse.get(jobId) ?? {};
    inUse.delete(jobId);
    if (accountId) entry[service] = accountId;
    else delete entry[service];
    inUse.set(jobId, entry);
    while (inUse.size > REMEMBERED_JOBS) {
      const oldest = inUse.keys().next().value;
      if (oldest === undefined) break;
      inUse.delete(oldest);
    }
  };
  /**
   * The audit log hears of every switch. The person is notified only when work waits for them: a switch the job
   * doesn't carry on from by itself, or every account out (once in a while, however many jobs find it).
   */
  const told = (
    spaceId: string,
    job: Job,
    service: AccountService,
    outcome: RotationOutcome,
    continuing: boolean,
  ) => {
    if (outcome.kind === "switched") {
      deps.audit({
        personId: job.ownerId,
        spaceId,
        jobId: job.id,
        service: serviceOf(job, service),
        accountId: outcome.toId,
      });
      if (continuing) return;
      deps.notify({
        personId: job.ownerId,
        spaceId,
        jobId: job.id,
        title: `Switched ${outcome.label} account`,
        body: `From ${outcome.from} to ${outcome.to}: ${outcome.from} ran out of usage or hit a rate limit.`,
      });
    } else {
      // The job service emits the combined tree pause notification.
      if (continuing) return;
      const key = `${job.ownerId}/${serviceOf(job, service)}`;
      const now = Date.now();
      const last = toldExhausted.get(key);
      if (last !== undefined && now - last < EXHAUSTED_NOTICE_MS) return;
      toldExhausted.set(key, now);
      deps.notify({
        personId: job.ownerId,
        spaceId,
        jobId: job.id,
        title: `Every ${outcome.label} account is out of usage`,
        body: continuing
          ? `${outcome.accounts.join(", ")} ran out of usage or hit a rate limit. Work waits and continues by itself once one resets, or add another account.`
          : `${outcome.accounts.join(", ")} ran out of usage or hit a rate limit. Add another account or wait for one to reset.`,
      });
    }
  };
  const plain = (o: RotationOutcome): AccountSwitch =>
    o.kind === "switched"
      ? {
          kind: "switched",
          label: o.label,
          from: o.from,
          to: o.to,
          ...(o.billsExtra ? { billsExtra: true } : {}),
        }
      : { kind: "exhausted", label: o.label, accounts: o.accounts, resumeAt: o.resumeAt };

  return (spaceId) => ({
    rotates: (job, service) =>
      job.ownerId !== SPACE_OWNER && deps.saved.rotates(job.ownerId, serviceOf(job, service)),

    limited: async (job, service, opts = {}) => {
      if (job.ownerId === SPACE_OWNER) return undefined;
      const outcome = await deps.saved.rotate(
        job.ownerId,
        serviceOf(job, service),
        inUse.get(job.id)?.[service],
        opts.resetsAt,
      );
      if (!outcome) return undefined;
      // A job doesn't carry on by itself on an account that bills extra usage the person didn't allow.
      told(
        spaceId,
        job,
        service,
        outcome,
        Boolean(opts.continuing) && !(outcome.kind === "switched" && outcome.billsExtra),
      );
      return plain(outcome);
    },

    mayResume: (job) => {
      if (job.ownerId === SPACE_OWNER) return true;
      try {
        const accounts = deps.saved.list(job.ownerId, job.harness);
        return (
          !accounts.items.some((account) => account.active && account.billsExtra) || accounts.allowPaidUsage
        );
      } catch (error) {
        // API-key harnesses have no saved accounts to rotate. Storage failures fail closed.
        return error instanceof ApiError && error.code === "invalid_input";
      }
    },

    nextFree: (job) => {
      if (job.ownerId === SPACE_OWNER) return null;
      try {
        return deps.saved.nextFree(job.ownerId, job.harness);
      } catch {
        return null;
      }
    },

    billsExtra: (job) => {
      const used = inUse.get(job.id)?.harness;
      if (job.ownerId === SPACE_OWNER || !used) return;
      try {
        deps.saved.markBillsExtra(job.ownerId, job.harness, used);
      } catch {
        // A harness without several accounts: nothing to mark.
      }
    },

    onChange: (listener) => deps.saved.onChange((c) => listener(c.personId, c.service)),

    starting: async (job) => {
      if (job.ownerId === SPACE_OWNER) return [];
      const out: AccountSwitch[] = [];
      for (const service of ["harness", "github"] as const) {
        const svc = serviceOf(job, service);
        if (deps.saved.rotates(job.ownerId, svc)) {
          const outcome = await deps.saved.beforeStart(job.ownerId, svc).catch(() => undefined);
          if (outcome) {
            // The job is starting anyway: the notice in it is enough.
            told(spaceId, job, service, outcome, true);
            out.push(plain(outcome));
          }
        }
        // Always noted, so a limit is put down to this process's account even if switching is turned on later.
        let used: string | undefined;
        try {
          used = deps.saved.activeId(job.ownerId, svc);
        } catch {
          used = undefined;
        }
        remember(job.id, service, used);
      }
      return out;
    },
  });
}
