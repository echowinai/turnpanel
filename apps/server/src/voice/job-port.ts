import type { JobEvent, Principal } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { Hub } from "../stream/hub.js";

/** What the voice layer needs from jobs: send, start, stop and watch. The only place voice touches the job layer. */
export interface JobPort {
  send(
    principal: Principal,
    spaceId: string,
    jobId: string,
    text: string,
    opts?: {
      spoken?: boolean;
      voiceView?: import("@turnpanel/api/voice-live").VoiceView;
      voiceAlert?: string;
    },
  ): Promise<"turn" | "steer" | "queued">;
  start(principal: Principal, spaceId: string, text: string): Promise<string>;
  stop(principal: Principal, spaceId: string, jobId: string): Promise<void>;
  /** What a job has stored so far, for a job that was started a moment ago and may have spoken already. */
  history(principal: Principal, spaceId: string, jobId: string, limit?: number): Promise<JobEvent[]>;
  /** Events of one job from now on. Returns the way to stop watching. */
  watch(jobId: string, listener: (event: JobEvent) => void): () => void;
}

/** Jobs through the tool registry, as the person, so the broker decides access exactly as for a typed message. */
export function registryJobPort(registry: ToolRegistry, hub: Hub): JobPort {
  return {
    async send(principal, spaceId, jobId, text, opts) {
      const out = (await registry.call({
        principal,
        tool: "jobs.send",
        space: spaceId,
        input: { jobId, message: { text }, ...(opts?.spoken ? { ...opts, spoken: true } : {}) },
      })) as { delivered: "turn" | "steer" | "queued" };
      return out.delivered;
    },
    async start(principal, spaceId, text) {
      const job = (await registry.call({
        principal,
        tool: "jobs.start",
        space: spaceId,
        input: { message: { text } },
      })) as { id: string };
      return job.id;
    },
    async stop(principal, spaceId, jobId) {
      await registry.call({ principal, tool: "jobs.stop", space: spaceId, input: { jobId } });
    },
    async history(principal, spaceId, jobId, limit = 1000) {
      const out = (await registry.call({
        principal,
        tool: "jobs.get",
        space: spaceId,
        input: { jobId, afterSeq: 0, limit },
      })) as { events: JobEvent[] };
      return out.events;
    },
    watch(jobId, listener) {
      return hub.subscribe(`job:${jobId}`, (event) => listener(event as JobEvent));
    },
  };
}
