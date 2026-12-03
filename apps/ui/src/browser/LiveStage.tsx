import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowRightIcon,
  ClipboardDocumentIcon,
  CursorArrowRaysIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { ContextMenu, type ContextMenuAnchor } from "../context-menu/ContextMenu";
import { Button } from "../design/button";
import { type DotLook, StatusDot } from "../design/status-dot";
import { toast } from "../design/toast";
import { shortcutFor } from "../shell/shortcuts";
import type { BrowserLive } from "./useBrowserLive";
import { type Fling, QUIET_MS, step, WheelInertia } from "./wheel-inertia";

const MODIFIER = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
const modifiersOf = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (e.altKey ? MODIFIER.Alt : 0) |
  (e.ctrlKey ? MODIFIER.Control : 0) |
  (e.metaKey ? MODIFIER.Meta : 0) |
  (e.shiftKey ? MODIFIER.Shift : 0);

const BUTTONS = ["left", "middle", "right"] as const;
const isMac = () => typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);
/** The view draws only plain CSS cursor keywords from the page. */
const CSS_CURSOR = /^[a-z-]+$/;

/** How long Cmd/Ctrl+V waits for the browser's own paste event before reading the clipboard itself. */
const PASTE_FALLBACK_MS = 150;

/** The browser chrome's keyboard shortcuts while the view has focus and the person is in control. */
export type Shortcut = "address" | "new_tab" | "close_tab" | "reload" | "back" | "forward";

/**
 * Cmd on a Mac, Ctrl elsewhere, with L, T, W or R; Alt with Left or Right. These never reach the remote page.
 * (A real browser keeps Cmd or Ctrl+T and W for its own tabs on some platforms; where it does, the page's
 * buttons are the way.)
 */
export function shortcutOf(e: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): Shortcut | null {
  const mod = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey && !e.shiftKey) {
    const named = { l: "address", t: "new_tab", w: "close_tab", r: "reload" } as const;
    return named[e.key.toLowerCase() as keyof typeof named] ?? null;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (e.key === "ArrowLeft") return "back";
    if (e.key === "ArrowRight") return "forward";
  }
  return null;
}

/** What the stage says while there is no picture to show. */
export function stageMessage(live: BrowserLive): { title: string; body?: string; dot: DotLook } | null {
  const { state, seen } = live;
  if (live.error) return { title: "The browser picture stopped", body: live.error, dot: "failed" };
  if (seen && live.connection === "reconnecting") return null;
  if (!state) return { title: "Connecting to the browser.", dot: "running" };
  // A browser that is off, or has no tab, shows the new-tab page instead (LiveView): the address starts it.
  if (state.status === "stopped" || (state.status === "running" && state.tabs.length === 0)) return null;
  // On a computer's own spaces the first start may download the browser; the reason says how far it has got.
  if (state.status === "starting")
    return {
      title: "The browser is starting.",
      ...(state.reason ? { body: state.reason } : {}),
      dot: "running",
    };
  if (state.status === "crashed")
    return { title: "The browser crashed. Restarting.", body: state.reason, dot: "failed" };
  if (state.status === "unavailable")
    return {
      title: "The browser couldn't start",
      body: state.reason ?? "It could not start in this space.",
      dot: "failed",
    };
  if (!seen) return { title: "Waiting for the first picture.", dot: "running" };
  return null;
}

/**
 * The live picture and everything a person in control does with it (browser.md section 3). Input goes up
 * only while this viewer has control, in the page's own pixels. `fill` fits the picture inside its parent
 * (the dock); otherwise it sits at the top of a well, at most three quarters of the window tall (the page).
 */
export function LiveStage({
  live,
  fill = false,
  compact = false,
  onShortcut,
}: {
  live: BrowserLive;
  fill?: boolean;
  /** A small card: the waiting message drops its explanation. */
  compact?: boolean;
  /** The page's chrome handles the shortcuts that need its own parts (the address, tabs). */
  onShortcut?: (shortcut: Shortcut) => void;
}) {
  const { canvasRef, send, mine, seen } = live;
  const frameBox = useRef<HTMLDivElement>(null);
  const pendingMove = useRef<{
    x: number;
    y: number;
    modifiers: number;
    button: "none" | "left" | "middle" | "right";
  } | null>(null);
  const moveFrame = useRef(0);
  const clicks = useRef({ time: 0, x: 0, y: 0, button: -1, count: 0 });
  const tookByClick = useRef(false);

  // The controller's panel size, for a desktop-mode tab to follow (debounced 150 ms).
  useEffect(() => {
    const box = frameBox.current;
    if (!mine || !box || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const r = box.getBoundingClientRect();
        if (r.width >= 200 && r.height >= 200)
          send({ type: "resize", width: Math.round(r.width), height: Math.round(r.height) });
      }, 150);
    });
    observer.observe(box);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [mine, send]);

  // The wheel must not scroll the page behind the canvas while a person is driving.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !mine) return;
    const stop = (e: WheelEvent) => e.preventDefault();
    canvas.addEventListener("wheel", stop, { passive: false });
    return () => canvas.removeEventListener("wheel", stop);
  }, [mine, canvasRef]);

  useEffect(() => () => cancelAnimationFrame(moveFrame.current), []);

  // A wheel gesture that ends while still fast carries on and slows down (wheel-inertia.ts). Any other input,
  // a new wheel event or losing control stops it.
  const inertia = useRef(new WheelInertia());
  const wheelQuiet = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flingFrame = useRef(0);
  const stopFling = () => {
    clearTimeout(wheelQuiet.current);
    cancelAnimationFrame(flingFrame.current);
    flingFrame.current = 0;
  };
  const fling = (f: Fling, at: { x: number; y: number }, modifiers: number) => {
    const frame = () => {
      const d = step(f, performance.now());
      if (!d) {
        flingFrame.current = 0;
        return;
      }
      if (d.dx || d.dy) send({ type: "wheel", x: at.x, y: at.y, dx: d.dx, dy: d.dy, modifiers });
      flingFrame.current = requestAnimationFrame(frame);
    };
    flingFrame.current = requestAnimationFrame(frame);
  };
  useEffect(() => {
    if (!mine) stopFling();
    return stopFling;
  }, [mine]);

  // Browsers don't fire paste at a canvas, so the paste a person makes while the stage has focus is taken from
  // the document. Text only (browser.md section 3).
  const pasted = useRef(false);
  useEffect(() => {
    if (!mine) return;
    const onDocPaste = (e: ClipboardEvent) => {
      if (document.activeElement !== canvasRef.current) return;
      const text = e.clipboardData?.getData("text/plain");
      if (!text) return;
      e.preventDefault();
      pasted.current = true;
      send({ type: "paste", text });
    };
    document.addEventListener("paste", onDocPaste);
    return () => document.removeEventListener("paste", onDocPaste);
  }, [mine, send, canvasRef]);

  /** Reads the clipboard (it asks the person the first time) and pastes it into the page. */
  const pasteFromClipboard = async () => {
    if (!navigator.clipboard?.readText) {
      toast({
        title: "Couldn't paste",
        body: "This page can't read your clipboard here. Press Cmd or Ctrl+V on the browser view instead.",
        tone: "error",
      });
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text) send({ type: "paste", text });
    } catch {
      toast({
        title: "Couldn't paste",
        body: "The browser didn't allow reading the clipboard. Press Cmd or Ctrl+V on the browser view instead.",
        tone: "error",
      });
    }
  };

  // The page's own right-click menu would open inside the remote browser, out of view: TurnPanel shows its own.
  const [menu, setMenu] = useState<ContextMenuAnchor | null>(null);
  const editKey = (key: string) => {
    const modifiers = isMac() ? MODIFIER.Meta : MODIFIER.Control;
    const code = `Key${key.toUpperCase()}`;
    send({ type: "key", action: "down", key, code, modifiers });
    send({ type: "key", action: "up", key, code, modifiers });
  };

  const toPage = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return {
      x: ((e.clientX - r.left) * canvas.width) / r.width,
      y: ((e.clientY - r.top) * canvas.height) / r.height,
    };
  };

  const flushMove = () => {
    moveFrame.current = 0;
    const m = pendingMove.current;
    pendingMove.current = null;
    if (m)
      send({
        type: "mouse",
        action: "move",
        x: m.x,
        y: m.y,
        button: m.button,
        clickCount: 0,
        modifiers: m.modifiers,
      });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!mine) return;
    const p = toPage(e);
    if (!p) return;
    // Moves are merged to one per animation frame; clicks, keys and wheel are never dropped or reordered.
    pendingMove.current = {
      ...p,
      modifiers: modifiersOf(e),
      button: e.buttons & 1 ? "left" : e.buttons & 4 ? "middle" : e.buttons & 2 ? "right" : "none",
    };
    if (!moveFrame.current) moveFrame.current = requestAnimationFrame(flushMove);
  };

  const onPointer = (action: "down" | "up") => (e: React.PointerEvent) => {
    if (action === "down") stopFling();
    // The right button opens TurnPanel's menu (below) rather than the page's, which would be out of view.
    if (e.button === 2) return;
    if (!mine) {
      // Clicking into the picture takes control when the rules let the chrome do the same (browser.md section 3);
      // the click itself goes through, behind the take, and its release follows it.
      if (action === "down" && live.takeIfFree()) {
        tookByClick.current = true;
        (e.currentTarget as HTMLElement).focus();
      } else if (!(action === "up" && tookByClick.current)) return;
    }
    if (action === "up") tookByClick.current = false;
    const p = toPage(e);
    if (!p) return;
    if (moveFrame.current) {
      cancelAnimationFrame(moveFrame.current);
      flushMove();
    }
    if (action === "down") {
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const last = clicks.current;
      const time = performance.now();
      const repeat =
        last.button === e.button &&
        time - last.time < 500 &&
        Math.hypot(e.clientX - last.x, e.clientY - last.y) < 5;
      clicks.current = {
        time,
        x: e.clientX,
        y: e.clientY,
        button: e.button,
        count: repeat ? (last.count % 3) + 1 : 1,
      };
    }
    send({
      type: "mouse",
      action,
      x: p.x,
      y: p.y,
      button: BUTTONS[e.button] ?? "left",
      clickCount: clicks.current.count || 1,
      modifiers: modifiersOf(e),
    });
  };

  const onWheel = (e: React.WheelEvent) => {
    if (!mine) return;
    const p = toPage(e);
    if (!p) return;
    stopFling();
    const modifiers = modifiersOf(e);
    inertia.current.wheel(performance.now(), e.deltaX, e.deltaY);
    send({ type: "wheel", x: p.x, y: p.y, dx: e.deltaX, dy: e.deltaY, modifiers });
    wheelQuiet.current = setTimeout(() => {
      const f = inertia.current.release(performance.now());
      if (f) fling(f, p, modifiers);
    }, QUIET_MS);
  };

  const onKey = (action: "down" | "up") => (e: React.KeyboardEvent) => {
    if (!mine) return;
    if (action === "down") stopFling();
    // Paste goes through the paste event, as text only; Control+V alone would have nothing to paste from. Where
    // the browser sends no paste event (some don't for a canvas), the clipboard is read instead.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
      if (action === "down") {
        pasted.current = false;
        setTimeout(() => {
          if (!pasted.current) void pasteFromClipboard();
        }, PASTE_FALLBACK_MS);
      }
      return;
    }
    const shortcut = shortcutOf(e);
    // TurnPanel's own chords go to the shell, as from a text field: bare keys and Option with a letter stay with
    // the page, and so do the browser's own keys above.
    if (!shortcut && shortcutFor(e, true, undefined, false)) return;
    if (shortcut) {
      e.preventDefault();
      if (action === "down") {
        if (shortcut === "reload") live.act({ type: "history", action: "reload" });
        else if (shortcut === "back" || shortcut === "forward")
          live.act({ type: "history", action: shortcut });
        else onShortcut?.(shortcut);
      }
      return;
    }
    e.preventDefault();
    send({
      type: "key",
      action,
      key: e.key,
      code: e.code,
      ...(e.key.length === 1 && !e.ctrlKey && !e.metaKey ? { text: e.key } : {}),
      modifiers: modifiersOf(e),
    });
  };

  const message = stageMessage(live);
  const [answer, setAnswer] = useState("");
  const [paths, setPaths] = useState("");
  const dialog = live.state?.dialog;
  const chooser = live.state?.fileChooser;
  useEffect(() => {
    setAnswer(dialog?.defaultPrompt ?? "");
  }, [dialog?.message, dialog?.defaultPrompt]);

  return (
    <div
      ref={frameBox}
      data-browser-stage=""
      className={
        fill
          ? "absolute inset-0 flex items-center justify-center overflow-hidden bg-well"
          : "relative flex min-h-[20rem] items-start justify-center overflow-hidden rounded-md bg-well"
      }
    >
      <canvas
        ref={canvasRef}
        tabIndex={mine ? 0 : -1}
        role="img"
        aria-label={
          mine
            ? "The agent browser. You have control: typing and clicking go to the page."
            : "The agent browser, live"
        }
        className={`${fill ? "max-h-full max-w-full" : "max-h-[75vh] max-w-full"} touch-none select-none ${seen ? (live.connection === "reconnecting" ? "opacity-60" : "") : "invisible"} ${mine ? "outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)]" : ""}`}
        // The page's own pointer while the person drives it (a hand on a link, a text bar over text); the arrow
        // while they only watch.
        style={{ cursor: mine ? (CSS_CURSOR.test(live.cursor) ? live.cursor : "default") : "default" }}
        onPointerMove={onPointerMove}
        onPointerDown={onPointer("down")}
        onPointerUp={onPointer("up")}
        onWheel={onWheel}
        onKeyDown={onKey("down")}
        onKeyUp={onKey("up")}
        onContextMenu={(e) => {
          if (!mine) return;
          e.preventDefault();
          canvasRef.current?.focus();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      />
      {dialog || chooser ? (
        <form
          role="dialog"
          aria-label={dialog ? "Page dialog" : "Choose space files"}
          className="absolute inset-x-3 top-3 z-10 flex flex-col gap-2 rounded-md bg-sheet p-4 text-ink"
          onSubmit={(e) => {
            e.preventDefault();
            if (dialog) live.act({ type: "dialog", accept: true, promptText: answer });
            else
              live.act({
                type: "files",
                paths: paths
                  .split("\n")
                  .map((p) => p.trim())
                  .filter(Boolean),
              });
          }}
        >
          <p>{dialog?.message ?? "Enter paths to files in this space, one per line."}</p>
          {dialog?.kind === "prompt" ? (
            <input
              aria-label="Answer"
              value={answer}
              placeholder={dialog.defaultPrompt}
              onChange={(e) => setAnswer(e.target.value)}
            />
          ) : null}
          {chooser ? (
            <textarea
              aria-label="Space file paths"
              value={paths}
              onChange={(e) => setPaths(e.target.value)}
            />
          ) : null}
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={live.chromeOff !== null}>
              OK
            </Button>
            <Button
              size="sm"
              disabled={live.chromeOff !== null}
              onClick={() =>
                dialog ? live.act({ type: "dialog", accept: false }) : live.act({ type: "files", paths: [] })
              }
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      {menu ? (
        <ContextMenu
          anchor={menu}
          label="Browser"
          onClose={() => setMenu(null)}
          items={[
            {
              kind: "action",
              id: "paste",
              label: "Paste",
              icon: ClipboardDocumentIcon,
              onSelect: () => void pasteFromClipboard(),
            },
            {
              kind: "action",
              id: "select-all",
              label: "Select all",
              icon: CursorArrowRaysIcon,
              onSelect: () => editKey("a"),
            },
            { kind: "separator" },
            {
              kind: "action",
              id: "back",
              label: "Back",
              icon: ArrowLeftIcon,
              onSelect: () => live.act({ type: "history", action: "back" }),
            },
            {
              kind: "action",
              id: "forward",
              label: "Forward",
              icon: ArrowRightIcon,
              onSelect: () => live.act({ type: "history", action: "forward" }),
            },
            {
              kind: "action",
              id: "reload",
              label: "Reload",
              icon: ArrowPathIcon,
              onSelect: () => live.act({ type: "history", action: "reload" }),
            },
          ]}
        />
      ) : null}
      {seen && live.connection === "reconnecting" ? (
        <span
          role="status"
          className="absolute bottom-3 rounded-md bg-well px-2 py-1 text-micro text-ink-muted"
        >
          Reconnecting
        </span>
      ) : null}
      {message ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-3 text-center">
          <StatusDot look={message.dot} />
          <p className={`mt-2 font-medium text-ink ${compact ? "text-micro" : "text-body"}`}>
            {message.title}
          </p>
          {message.body && !compact ? (
            <p className="max-w-[52ch] text-ui text-ink-muted">{message.body}</p>
          ) : null}
          {live.error ? (
            <div className="mt-2 flex gap-2">
              <Button size="sm" onClick={() => live.retry?.()}>
                Retry
              </Button>
              <Button
                size="sm"
                disabled={!live.state?.canControl || live.someoneElse || !!live.state?.acting?.length}
                onClick={() => {
                  if (!live.mine) live.send({ type: "take" });
                  live.send({ type: "restart" });
                  live.retry?.();
                }}
              >
                Restart browser
              </Button>
            </div>
          ) : null}
          {live.state?.status === "unavailable" ? (
            <Button
              size="sm"
              variant="primary"
              className="mt-2"
              disabled={live.chromeOff !== null}
              title={live.chromeOff ? `Try again (${live.chromeOff})` : undefined}
              onClick={() => live.act({ type: "new_tab" })}
            >
              Try again
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
