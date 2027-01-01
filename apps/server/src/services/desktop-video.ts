import type { LiveFrame } from "@turnpanel/api/browser-live";
import { LiveRelay, type LiveViewer } from "../browser/live.js";
import type { HarnessProcess, ProcessLauncher } from "../harnesses/types.js";

const delimiter = Buffer.from([0, 0, 0, 1, 9]);
const idr = Buffer.from([0, 0, 1, 0x65]);

// x264 emits an access unit delimiter before every picture, including every IDR.
// Process chunks can split any start code or contain several complete frames.
export async function* pictures(source: AsyncIterable<Uint8Array>) {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of source) {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > 4 * 1024 * 1024) throw Error("Missing desktop picture boundary");
    const start = pending.indexOf(delimiter);
    if (start < 0) continue;
    pending = pending.subarray(start);
    for (;;) {
      const end = pending.indexOf(delimiter, delimiter.length);
      if (end < 0) break;
      const payload = pending.subarray(0, end);
      pending = pending.subarray(end);
      yield { payload, keyframe: payload.includes(idr) };
    }
  }
}

interface Subscriber {
  frame(frame: LiveFrame): void;
  buffered(): number;
  fallback(): void;
}

class Encoder {
  private process?: HarnessProcess;
  private generation = 0;
  private readonly listeners = new Set<Subscriber>();
  private readonly relay = new LiveRelay({
    // A periodic IDR bounds recovery without restarting the encoder for each viewer.
    requestKeyframe: () => {},
    onActive: () => {},
    onQuality: () => this.restart(),
  });
  private lastFrame = Date.now();
  private readonly clock = setInterval(() => {
    if (Date.now() - this.lastFrame > 4000) this.fail();
    else this.relay.tick();
  }, 1000);

  constructor(
    private launcher: ProcessLauncher,
    private user: string,
    private root: string,
    private empty: () => void,
  ) {}
  subscribe(listener: Subscriber) {
    const viewer: LiveViewer = {
      personId: this.user,
      sendFrame: listener.frame,
      sendEvent: () => {},
      buffered: listener.buffered,
    };
    this.listeners.add(listener);
    const remove = this.relay.add(viewer);
    if (this.listeners.size === 1) this.restart();
    return {
      ack: (seq: number) => this.relay.ack(viewer, seq),
      close: () => {
        if (!this.listeners.delete(listener)) return;
        remove();
        if (this.listeners.size === 0) {
          clearInterval(this.clock);
          this.stop();
          this.empty();
        }
      },
    };
  }
  private stop() {
    this.generation++;
    void this.process?.signal("SIGKILL").catch(() => {});
    this.process = undefined;
  }
  private fail() {
    for (const listener of [...this.listeners]) listener.fallback();
  }
  private restart() {
    this.stop();
    this.relay.reset();
    this.lastFrame = Date.now();
    const generation = this.generation;
    void this.encode(generation).catch(() => {
      if (this.generation === generation) this.fail();
    });
  }
  private async encode(generation: number) {
    const { fps, bitrate } = this.relay.quality;
    const p = await this.launcher.start({
      user: this.user,
      cwd: "/work",
      env: {},
      label: "Desktop video",
      killGroupOnExit: true,
      argv: [
        `${this.root}/turnpanel-desktop`,
        "exec",
        "python3",
        "-I",
        "-B",
        `${this.root}/record.py`,
        "/usr/bin/wf-recorder",
        "-o",
        "HEADLESS-1",
        "-D",
        "-r",
        String(fps),
        "-B",
        String(fps),
        "-c",
        "libx264",
        "-x",
        "yuv420p",
        "-b",
        "0",
        "-p",
        "preset=ultrafast",
        "-p",
        "tune=zerolatency",
        "-p",
        `x264-params=aud=1:repeat-headers=1:keyint=${fps}:bitrate=${bitrate}:vbv-maxrate=${bitrate}:vbv-bufsize=${Math.ceil(bitrate / 5)}`,
        "-m",
        "h264",
        "-f",
        "pipe:1",
      ],
    });
    if (generation !== this.generation) {
      await p.signal("SIGKILL");
      return;
    }
    this.process = p;
    void (async () => {
      for await (const _ of p.stderr) {
      }
    })().catch(() => {});
    for await (const picture of pictures(p.stdout)) {
      if (generation !== this.generation) return;
      this.lastFrame = Date.now();
      this.relay.publish({
        ...picture,
        codec: "h264",
        width: 1280,
        height: 800,
        captureTime: this.lastFrame,
      });
    }
    if (generation === this.generation) this.fail();
  }
}

export class DesktopVideo {
  private readonly encoders = new Map<string, Encoder>();
  subscribe(key: string, launcher: ProcessLauncher, user: string, root: string, listener: Subscriber) {
    let encoder = this.encoders.get(key);
    if (!encoder) {
      encoder = new Encoder(launcher, user, root, () => this.encoders.delete(key));
      this.encoders.set(key, encoder);
    }
    return encoder.subscribe(listener);
  }
}
