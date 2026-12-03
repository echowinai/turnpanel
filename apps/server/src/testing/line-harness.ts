import { type JobEventDraft, newId } from "@turnpanel/api";
import type { HarnessAdapter, HarnessSession, JobLaunch } from "../harnesses/types.js";
import { FAKE_CAPABILITIES } from "./fake-harness.js";

/**
 * A real-process harness for end-to-end tests: it runs `argv` through the
 * job's launcher, writes each message to its stdin, and turns each stdout
 * line into an assistant message. With `cat` it echoes.
 */
export class LineHarness implements HarnessAdapter {
  label = "Line";
  defaultPermissionMode = "auto";
  capabilities = { ...FAKE_CAPABILITIES, approvals: false };
  readonly launches: JobLaunch[] = [];

  constructor(
    readonly id: string,
    private readonly argv: string[],
  ) {}

  async start(job: JobLaunch): Promise<HarnessSession> {
    this.launches.push(job);
    const proc = await job.launcher.start({
      user: job.user,
      argv: this.argv,
      cwd: job.workdir,
      env: job.env,
      label: this.id,
      jobId: job.jobId,
    });
    async function* events(): AsyncIterable<JobEventDraft> {
      let buffered = "";
      for await (const chunk of proc.stdout) {
        buffered += Buffer.from(chunk).toString("utf8");
        let nl = buffered.indexOf("\n");
        while (nl >= 0) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          const messageId = newId("message");
          yield { kind: "message.assistant", data: { messageId, text: line } };
          yield { kind: "turn.ended", data: { outcome: "done" } };
          nl = buffered.indexOf("\n");
        }
      }
    }
    return {
      resumeRef: undefined,
      send: async (message) => proc.write(`${message.text}\n`),
      respond: async () => {},
      stop: async () => proc.signal("SIGINT"),
      close: async () => proc.signal("SIGTERM"),
      events: events(),
    };
  }
}
