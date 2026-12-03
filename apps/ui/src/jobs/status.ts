import type { Job, JobStatus } from "@turnpanel/api";
import { relativeTime } from "../design/format";

export interface StatusLook {
  word: string;
  /** Needs the person: the loudest state. Everything else is quieter. */
  rank: number;
  dot: "attention" | "running" | "failed" | "none";
}

export const STATUS: Record<JobStatus, StatusLook> = {
  paused_usage_limit: { word: "Paused: usage limit", rank: 2, dot: "none" },
  waiting: { word: "Needs you", rank: 0, dot: "attention" },
  running: { word: "Running", rank: 1, dot: "running" },
  starting: { word: "Starting", rank: 1, dot: "running" },
  queued: { word: "Queued", rank: 2, dot: "none" },
  failed: { word: "Failed", rank: 3, dot: "failed" },
  interrupted: { word: "Interrupted", rank: 3, dot: "none" },
  completed: { word: "Completed", rank: 4, dot: "none" },
  stopped: { word: "Stopped", rank: 4, dot: "none" },
  superseded: { word: "Superseded", rank: 4, dot: "none" },
  idle: { word: "Done", rank: 4, dot: "none" },
};

/**
 * The word for a job whose turn is over but that waits on work its harness runs in the background (jobs.md section
 * 3, "Waiting in the background"). Not a status of its own: the job is `idle`, and this look stands in for "Done".
 */
export const BACKGROUND_WORD = "Waiting in background";

/** Running and waiting first, then everything else by most recent change. */
export function orderJobs(jobs: readonly Job[]): Job[] {
  const live = (j: Job) => STATUS[j.status].rank <= 1;
  return [...jobs].sort((a, b) => {
    if (live(a) !== live(b)) return live(a) ? -1 : 1;
    if (live(a) && STATUS[a.status].rank !== STATUS[b.status].rank)
      return STATUS[a.status].rank - STATUS[b.status].rank;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export const ago = (iso: string, now: number = Date.now()): string => relativeTime(iso, now);

/** Who is looking at a job, as far as answering it goes. */
export interface Viewer {
  personId: string | undefined;
  /** An admin of the job's space, or of the organization. */
  spaceAdmin: boolean;
}

/** Whether this person may answer a job's approvals and questions (jobs.md §4). */
export function mayAnswer(job: Pick<Job, "ownerId">, viewer: Viewer): boolean {
  return job.ownerId === "space" ? viewer.spaceAdmin : job.ownerId === viewer.personId;
}

/**
 * Who a waiting job waits for, when it isn't this person: the owner's first name, or "a space admin" for a job
 * that runs as the space. Undefined when the job isn't waiting or the person may answer it, so it reads "Needs you".
 */
export function waitingFor(
  job: Pick<Job, "status" | "ownerId">,
  viewer: Viewer,
  ownerName: string | undefined,
): string | undefined {
  if (job.status !== "waiting" || mayAnswer(job, viewer)) return undefined;
  if (job.ownerId === "space") return "a space admin";
  return ownerName?.trim().split(/\s+/)[0] || "its owner";
}

/**
 * Reset times are UTC on the wire and local to the person on screen. `waiting` (from `waitingFor`) is set when the
 * job waits on someone else: it then says who, as a live but quiet state, never as "Needs you".
 */
export function statusLook(job: Pick<Job, "status" | "resumesAt">, waiting?: string): StatusLook {
  if (job.status === "waiting" && waiting) return { word: `Waiting for ${waiting}`, rank: 1, dot: "none" };
  const look = STATUS[job.status];
  if (job.status !== "paused_usage_limit" || !job.resumesAt) return look;
  const time = new Date(job.resumesAt);
  if (!Number.isFinite(time.getTime())) return look;
  return {
    ...look,
    word: `Paused: usage limit, resumes ${time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`,
  };
}

/** Notices are stored with a UTC reset so each viewer can format it locally. */
export function localUsageNotice(text: string): string {
  return text.replace(
    /resumes (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/g,
    (_, iso: string) =>
      `resumes ${new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`,
  );
}
