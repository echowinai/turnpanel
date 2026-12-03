import type { AppToHost, EmbedBox, EmbedOptions, JobLink } from "./protocol.js";

/**
 * A job's chat shown in the app's page (`job.embed`, apps.md §2). The host draws TurnPanel's own chat over the
 * element, so the app reserves the space and the SDK keeps telling the host where that space is.
 */
export interface JobChatHandle {
  /** The slot this chat is known by to the host. */
  readonly slot: string;
  /**
   * The host's answer: `available`, `archived` (shown read-only) or `missing` (deleted: nothing is drawn, so say
   * so in the element). Rejects with `forbidden` for a job this app didn't start.
   */
  readonly ready: Promise<JobLink>;
  /** Changes `readOnly` or `compact`; resolves with the job's state again. */
  update(options: EmbedOptions): Promise<JobLink>;
  /** Removes the chat. The element stays as it is. */
  destroy(): void;
}

/** What the tracker needs from the client. */
export interface EmbedTransport {
  send(message: AppToHost): void;
  ask(args: { slot: string; jobId: string } & EmbedOptions): Promise<JobLink>;
}

/** How often the element is measured anyway, for layout moves no observer reports (a sibling growing above it). */
const POLL_MS = 400;

let slots = 0;

/** The element's box and the part of it in view, in the page's viewport; null while none of it can be seen. */
export function measure(element: Element): { box: EmbedBox; clip: EmbedBox } | null {
  const doc = element.ownerDocument;
  const win = doc.defaultView;
  if (!win || !element.isConnected) return null;
  const style = win.getComputedStyle(element);
  if (style.visibility === "hidden" || style.display === "none") return null;
  const r = element.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  let left = Math.max(r.left, 0);
  let top = Math.max(r.top, 0);
  let right = Math.min(r.right, win.innerWidth);
  let bottom = Math.min(r.bottom, win.innerHeight);
  // Every ancestor that clips (a scrolling list, a card with overflow hidden) hides what is outside it.
  for (
    let el = element.parentElement;
    el && el !== doc.body && el !== doc.documentElement;
    el = el.parentElement
  ) {
    const s = win.getComputedStyle(el);
    if (s.display === "none") return null;
    if (s.overflowX === "visible" && s.overflowY === "visible") continue;
    const b = el.getBoundingClientRect();
    left = Math.max(left, b.left);
    top = Math.max(top, b.top);
    right = Math.min(right, b.right);
    bottom = Math.min(bottom, b.bottom);
  }
  if (right <= left || bottom <= top) return null;
  return {
    box: { x: r.left, y: r.top, width: r.width, height: r.height },
    clip: { x: left, y: top, width: right - left, height: bottom - top },
  };
}

/** Starts showing a job's chat over `element` and follows the element as the page scrolls and changes. */
export function embedJob(
  transport: EmbedTransport,
  element: HTMLElement,
  jobId: string,
  options: EmbedOptions = {},
): JobChatHandle {
  slots += 1;
  const slot = `chat-${slots}`;
  const win = element.ownerDocument.defaultView;
  let current: EmbedOptions = { readOnly: options.readOnly === true, compact: options.compact === true };
  let destroyed = false;
  let tracking = false;
  let last = "";
  let frame = 0;
  let poll: ReturnType<typeof setInterval> | undefined;
  let observer: ResizeObserver | undefined;

  const report = () => {
    frame = 0;
    if (destroyed || !tracking) return;
    const seen = measure(element);
    const json = JSON.stringify(seen);
    if (json === last) return;
    last = json;
    transport.send({ type: "embed", slot, box: seen?.box ?? null, clip: seen?.clip ?? null });
  };
  const schedule = () => {
    if (frame || destroyed) return;
    if (win && typeof win.requestAnimationFrame === "function") frame = win.requestAnimationFrame(report);
    else report();
  };

  const track = () => {
    if (tracking || destroyed || !win) return;
    tracking = true;
    win.addEventListener("scroll", schedule, { capture: true, passive: true });
    win.addEventListener("resize", schedule);
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(element);
      observer.observe(element.ownerDocument.documentElement);
    }
    poll = setInterval(schedule, POLL_MS);
    report();
  };

  const ask = async () => {
    const link = await transport.ask({ slot, jobId, ...current });
    // A deleted job is drawn nowhere; anything else is followed from now on.
    if (link.state === "missing") untrack();
    else track();
    return link;
  };

  const untrack = () => {
    if (!tracking || !win) return;
    tracking = false;
    win.removeEventListener("scroll", schedule, { capture: true });
    win.removeEventListener("resize", schedule);
    observer?.disconnect();
    if (poll) clearInterval(poll);
    if (frame && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(frame);
    frame = 0;
    last = "";
  };

  const ready = ask();
  // The app reads `ready`; this keeps a refusal it ignores from being reported as unhandled.
  ready.catch(() => {});
  return {
    slot,
    ready,
    update(next) {
      current = {
        readOnly: next.readOnly ?? current.readOnly ?? false,
        compact: next.compact ?? current.compact ?? false,
      };
      return ask();
    },
    destroy() {
      if (destroyed) return;
      untrack();
      destroyed = true;
      transport.send({ type: "unembed", slot });
    },
  };
}
