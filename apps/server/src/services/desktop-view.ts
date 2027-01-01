import {
  ApiError,
  type DesktopClipboardReply,
  desktopClipboardLimit,
  desktopClipboardReply,
  desktopInput,
} from "@turnpanel/api";
import type { LiveFrame } from "@turnpanel/api/browser-live";
import type { HarnessProcess, ProcessLauncher } from "../harnesses/types.js";
import type { DesktopVideo } from "./desktop-video.js";

export interface Viewer {
  frame(bytes: Uint8Array, video?: LiveFrame): void;
  buffered(): number;
  state(event: { control: boolean; browser: boolean } | { clipboard: DesktopClipboardReply }): void;
  error(message: string): void;
  authorize(): void;
}
type Session = { root: string; user: string; started: string };
export type DesktopPort = (
  space: string,
  person: string,
  viewer: Viewer,
) => { input(value: unknown): void; close(): void };

export function desktopView(
  launcher: ProcessLauncher,
  current: () => Session,
  viewer: Viewer,
  pool: DesktopVideo,
  key: string,
  lock: { take(): boolean; release(): void },
) {
  const active = current();
  let video: ReturnType<DesktopVideo["subscribe"]> | undefined;
  let capturing = false;
  let proc: HarnessProcess | undefined;
  let closed = false,
    control = false,
    browser = false,
    ready = false;
  let clipboardSeq = 0;
  const pendingClipboard = new Map<number, { id: number; copy: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writes = Promise.resolve(),
    pending = 0;
  const check = () => {
    viewer.authorize();
    if (current().started !== active.started)
      throw new ApiError("unavailable", "The desktop changed. Reconnect.");
  };
  const release = () => {
    pendingClipboard.clear();
    if (control) lock.release();
    control = false;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    video?.close();
    clearTimeout(timer);
    release();
    if (proc) {
      const p = proc;
      void p.closeStdin().catch(() => {});
      const kill = setTimeout(() => void p.signal("SIGKILL").catch(() => {}), 1000);
      void p.exited.then(
        () => clearTimeout(kill),
        () => clearTimeout(kill),
      );
    }
  };
  const fail = () => {
    if (!closed)
      viewer.error("Desktop disconnected. Check Services or prepare the desktop again in Runtime.");
    close();
  };
  const write = (input: unknown) => {
    if (++pending > 100) {
      fail();
      return;
    }
    writes = writes
      .then(async () => {
        if (closed || !proc) return;
        check();
        await proc.write(`${JSON.stringify(input)}\n`);
      })
      .catch(fail)
      .finally(() => {
        pending--;
      });
  };
  const capture = () => {
    if (closed || video || capturing) return;
    if (viewer.buffered() > 512 * 1024) {
      timer = setTimeout(capture, 100);
      return;
    }
    capturing = true;
    write({ action: "frame" });
    timer = setTimeout(fail, 10000);
  };
  const fallback = () => {
    video?.close();
    video = undefined;
    capture();
  };
  const run = async () => {
    const p = await launcher.start({
      user: active.user,
      cwd: "/work",
      env: {},
      label: "Desktop view",
      killGroupOnExit: true,
      argv: [`${active.root}/turnpanel-desktop`, "exec", "python3", "-I", "-B", `${active.root}/view.py`],
    });
    if (closed) {
      await p.signal("SIGKILL");
      return;
    }
    proc = p;
    timer = setTimeout(fail, 10000);
    void (async () => {
      for await (const _ of p.stderr) {
      }
    })().catch(fail);
    let text = "";
    for await (const chunk of p.stdout) {
      if (closed) return;
      text += Buffer.from(chunk).toString("ascii");
      if (text.length > 3000000) throw Error();
      // A clipboard response and a JPEG may share a process chunk.
      for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        check();
        if (!ready) {
          clearTimeout(timer);
          if (line !== "ready" && line !== "browser") throw Error();
          browser = line === "browser";
          ready = true;
          viewer.state({ control, browser });
          capture();
        } else if (line.startsWith("{")) {
          const reply = desktopClipboardReply.parse(JSON.parse(line));
          const request = pendingClipboard.get(reply.id);
          pendingClipboard.delete(reply.id);
          if (control && request) {
            const copied = request.copy && reply.status === "copied" && reply.text;
            viewer.state({
              clipboard: { id: request.id, status: reply.status, ...(copied ? { text: copied } : {}) },
            });
          }
        } else {
          clearTimeout(timer);
          const jpeg = Buffer.from(line, "base64");
          if (jpeg[0] !== 255 || jpeg[1] !== 216) throw Error();
          capturing = false;
          if (!video) {
            viewer.frame(jpeg);
            timer = setTimeout(capture, 100);
          }
        }
      }
    }
    fail();
  };
  void run().catch(fail);
  return {
    close,
    input(value: unknown) {
      if (!ready || closed) return;
      const parsed = desktopInput.safeParse(value);
      if (!parsed.success) return;
      try {
        check();
      } catch {
        fail();
        return;
      }
      const input = parsed.data;
      if (input.action === "video") {
        if (input.codec === "jpeg") {
          if (video) fallback();
        } else if (!video) {
          if (!capturing) clearTimeout(timer);
          video = pool.subscribe(JSON.stringify([key, active.started]), launcher, active.user, active.root, {
            buffered: () => viewer.buffered(),
            frame: (frame) => {
              if (closed) return;
              try {
                check();
                viewer.frame(frame.payload, frame);
              } catch {
                fail();
              }
            },
            fallback,
          });
          if (closed) video.close();
        }
      } else if (input.action === "ack") {
        video?.ack(input.seq);
      } else if (input.action === "take") {
        control = control || lock.take();
        viewer.state({ control, browser });
      } else if (control) {
        if (input.action === "release") {
          write(input);
          release();
          viewer.state({ control, browser });
        } else if ("id" in input) {
          if (pendingClipboard.size >= 8) {
            viewer.state({ clipboard: { id: input.id, status: "failed" } });
            return;
          }
          const id = ++clipboardSeq;
          pendingClipboard.set(id, { id: input.id, copy: input.action !== "paste" });
          write({ ...input, id, limit: desktopClipboardLimit });
        } else if (input.action !== "browser" || browser) write(input);
      }
    },
  };
}
