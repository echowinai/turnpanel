import type { ModelOptions, UserMessage } from "@turnpanel/api";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessEvent,
  HarnessSession,
  JobLaunch,
  PermissionSwitch,
  RequestAnswer,
} from "../harnesses/types.js";

/** A push-driven async queue: the test decides what the "harness" emits and when. */
class EventChannel {
  private items: HarnessEvent[] = [];
  private waiters: ((r: IteratorResult<HarnessEvent>) => void)[] = [];
  private done = false;
  private failure: Error | undefined;

  push(e: HarnessEvent) {
    const w = this.waiters.shift();
    if (w) w({ value: e, done: false });
    else this.items.push(e);
  }
  end(failure?: Error) {
    this.done = true;
    this.failure = failure;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<HarnessEvent> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.done)
          return this.failure
            ? Promise.reject(this.failure)
            : Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

export class FakeSession implements HarnessSession {
  readonly channel = new EventChannel();
  readonly sent: { message: UserMessage; turnId: string }[] = [];
  readonly steered: UserMessage[] = [];
  readonly answers: { requestId: string; answer: RequestAnswer }[] = [];
  stopped = 0;
  compacted = 0;
  readonly models: string[] = [];
  closed = false;
  /** When set, `stop()` ends the turn immediately, like a well-behaved harness. */
  honoursStop = true;
  events = this.channel;
  /** How much of `JobLaunch.history` it took in, as pi reports it. */
  readonly continuedFrom: number | undefined;

  constructor(
    readonly launch: JobLaunch,
    readonly resumeRef: string,
    canSteer: boolean,
  ) {
    if (canSteer) this.steer = async (m: UserMessage) => void this.steered.push(m);
    this.continuedFrom = launch.history?.length || undefined;
  }

  steer?: (m: UserMessage, turn: { turnId: string; messageId: string }) => Promise<void>;

  async send(message: UserMessage, turn: { turnId: string }) {
    this.sent.push({ message, turnId: turn.turnId });
  }
  async compact() {
    this.compacted++;
  }
  readonly modelOptions: (ModelOptions | undefined)[] = [];
  /** What `setModel` answers: "restart" for a model only a new process can run (`acp.modelEnv`). */
  modelSwitch: "now" | "restart" = "now";
  async setModel(model: string, options?: ModelOptions) {
    this.models.push(model);
    this.modelOptions.push(options);
    return this.modelSwitch;
  }
  /** The permission modes it was switched to, and how it takes the next one ("now" unless a test says otherwise). */
  readonly permissionModes: string[] = [];
  permissionSwitch: PermissionSwitch = "now";
  async setPermissionMode(mode: string): Promise<PermissionSwitch> {
    this.permissionModes.push(mode);
    return this.permissionSwitch;
  }
  async respond(requestId: string, answer: RequestAnswer) {
    this.answers.push({ requestId, answer });
  }
  /** The background tasks it was asked to stop. */
  readonly stoppedTasks: string[] = [];
  async stopTask(taskId: string) {
    this.stoppedTasks.push(taskId);
  }
  /** The harness's own sub-agents it was asked to stop on their own. */
  readonly stoppedSubagents: string[] = [];
  async stopSubagent(key: string) {
    this.stoppedSubagents.push(key);
  }
  /** Reports each sub-agent's end itself, so a stopped turn leaves its background sub-agents running. */
  subagentsOutliveStop = false;
  readonly declined: string[] = [];
  async declineQuestion(requestId: string) {
    this.declined.push(requestId);
  }
  async stop() {
    this.stopped++;
    if (this.honoursStop) this.emit({ kind: "turn.ended", data: { outcome: "stopped" } });
  }
  async close() {
    this.closed = true;
    this.channel.end();
  }

  emit(e: HarnessEvent) {
    this.channel.push(e);
  }
  reply(text: string) {
    const messageId = `m_${this.sent.length}`;
    this.emit({ kind: "message.delta", data: { messageId, text } });
    this.emit({ kind: "message.assistant", data: { messageId, text } });
    this.emit({ kind: "turn.ended", data: { outcome: "done" } });
  }
  crash(message = "segfault") {
    this.channel.end(new Error(message));
  }
}

export const FAKE_CAPABILITIES: HarnessCapabilities = {
  steering: false,
  modelSwitch: false,
  anyModel: true,
  approvals: true,
  questions: true,
  compaction: false,
  resume: true,
  rewind: true,
  images: false,
  nativeSkills: false,
  hooks: false,
};

export class FakeHarness implements HarnessAdapter {
  readonly sessions: FakeSession[] = [];
  label = "Fake";
  defaultPermissionMode = "ask";
  failNextStart: Error | undefined;

  constructor(
    readonly id = "fake",
    readonly capabilities: HarnessCapabilities = FAKE_CAPABILITIES,
  ) {}

  async start(job: JobLaunch): Promise<HarnessSession> {
    if (this.failNextStart) {
      const e = this.failNextStart;
      this.failNextStart = undefined;
      throw e;
    }
    const s = new FakeSession(
      job,
      job.rewindTo !== undefined || job.forkFrom
        ? `session-${job.jobId}-${this.sessions.length}`
        : (job.resumeFrom ?? `session-${job.jobId}`),
      this.capabilities.steering,
    );
    this.sessions.push(s);
    return s;
  }

  get last(): FakeSession {
    const s = this.sessions.at(-1);
    if (!s) throw new Error("no session started");
    return s;
  }
}

/** Lets queued promise callbacks run (the job service pumps events asynchronously). */
export const settle = () => new Promise((r) => setTimeout(r, 0));
