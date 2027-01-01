import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ClipboardDocumentIcon,
  ClipboardIcon,
  CommandLineIcon,
  CursorArrowRaysIcon,
  MagnifyingGlassIcon,
  NoSymbolIcon,
  PlusIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ContextMenu, type ContextMenuAnchor } from "../context-menu/ContextMenu";
import { Button } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { ConfirmDialog } from "../design/kit";
import { toast } from "../design/toast";
import { formatBinding, isMac } from "../shell/shortcuts";
import type { SyncState } from "./echo";
import { type TerminalAction, terminalAction } from "./keys";
import type { TerminalSession } from "./session";
import { type SpaceTerminals, useTerminalTabs } from "./tabs";

const newKey = () => (isMac() ? "⌃⇧T" : "Ctrl+Shift+T");

/**
 * The terminal with its tabs (screens.md section 2, Terminal): one strip of tabs over the shell, shared by the
 * Terminal page and the quick terminal. Every tab keeps running while another is shown.
 */
export function TerminalSurface({
  tabs,
  variant,
  trailing,
  onLastClosed,
}: {
  tabs: SpaceTerminals;
  variant: "page" | "drawer";
  /** Controls at the strip's right end (the drawer's expand and hide). */
  trailing?: ReactNode;
  /** The last tab closed (the drawer hides itself). */
  onLastClosed?: () => void;
}) {
  useTerminalTabs(tabs);
  const active = tabs.active;
  const [closing, setClosing] = useState<TerminalSession | null>(null);
  const [finding, setFinding] = useState(false);

  const close = (tab: TerminalSession | undefined) => {
    if (!tab) return;
    if (tab.status === "running") setClosing(tab);
    else finishClose(tab);
  };
  const finishClose = (tab: TerminalSession) => {
    tabs.close(tab.key);
    setClosing(null);
    if (tabs.tabs.length === 0) onLastClosed?.();
    else tabs.active?.focus();
  };

  const run = (action: TerminalAction) => {
    switch (action.kind) {
      case "new":
        tabs.open();
        break;
      case "close":
        close(active);
        break;
      case "next":
        tabs.step(1);
        break;
      case "previous":
        tabs.step(-1);
        break;
      case "select": {
        const tab = tabs.tabs[action.index];
        if (tab) tabs.select(tab.key);
        break;
      }
      case "clear":
        active?.term.clear();
        break;
      case "find":
        setFinding(true);
        break;
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).dataset.renaming !== undefined) return;
    const action = terminalAction(e.nativeEvent);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    run(action);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the surface takes the terminal's own keys from its children
    <div
      className={`flex min-h-0 min-w-0 flex-1 flex-col ${variant === "page" ? "gap-2" : ""}`}
      onKeyDown={onKeyDown}
      data-terminal-surface={variant}
    >
      <TabStrip tabs={tabs} onClose={close} trailing={trailing} onFind={() => setFinding(true)} />
      {active?.shared ? <SharedControls session={active} /> : null}
      {finding && active ? <FindBar session={active} onClose={() => setFinding(false)} /> : null}
      <Stage tabs={tabs} session={active} variant={variant} onFind={() => setFinding(true)} />
      {variant === "page" && active ? <PhoneKeys session={active} /> : null}
      <ConfirmDialog
        open={closing !== null}
        onOpenChange={(open) => {
          if (!open) setClosing(null);
        }}
        title={closing?.shared ? "Close this tab?" : "Close this terminal?"}
        confirmLabel={closing?.shared ? "Close tab" : "Close terminal"}
        danger={!closing?.shared}
        onConfirm={() => closing && finishClose(closing)}
      >
        <p>
          {closing?.shared
            ? "The terminal will keep running. Use Stop to end it and remove it from the sidebar."
            : `${closing?.title} is still running. Closing it ends the shell and anything running in it.`}
        </p>
      </ConfirmDialog>
    </div>
  );
}

function TabStrip({
  tabs,
  onClose,
  onFind,
  trailing,
}: {
  tabs: SpaceTerminals;
  onClose: (tab: TerminalSession) => void;
  onFind: () => void;
  trailing?: ReactNode;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const dragging = useRef<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const active = tabs.active;
  const findKey = formatBinding(isMac() ? "Mod+F" : "Ctrl+Shift+F");

  return (
    <div className="flex min-h-10 shrink-0 items-center gap-1 overflow-x-auto px-1">
      <div
        role="tablist"
        aria-label="Terminals"
        className="flex min-w-0 shrink items-center gap-1"
        onKeyDown={(e) => {
          if ((e.target as HTMLElement).dataset.renaming !== undefined) return;
          if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
            e.preventDefault();
            tabs.step(e.key === "ArrowRight" ? 1 : -1);
          }
        }}
      >
        {tabs.tabs.map((tab, i) => {
          const selected = tab.key === active?.key;
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: a drop target for reordering; the tab inside is the control
            <div
              key={tab.key}
              className={`group flex h-8 min-w-0 max-w-56 shrink-0 items-center rounded-full pl-3 pr-1 transition-colors duration-150 coarse:h-11 ${
                selected ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
              } ${over === tab.key ? "shadow-[inset_2px_0_0_var(--color-splash)]" : ""}`}
              onDragOver={(e) => {
                if (!dragging.current) return;
                e.preventDefault();
                setOver(tab.key);
              }}
              onDragLeave={() => setOver((o) => (o === tab.key ? null : o))}
              onDrop={(e) => {
                e.preventDefault();
                const from = dragging.current;
                dragging.current = null;
                setOver(null);
                if (from) tabs.move(from, tab.key);
              }}
            >
              {renaming === tab.key ? (
                <RenameField
                  initial={tab.title}
                  onDone={(name) => {
                    setRenaming(null);
                    if (name !== null) tabs.rename(tab.key, name);
                    tab.focus();
                  }}
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  id={`terminal-tab-${tab.key}`}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  draggable
                  title={`${tab.title}${i < 9 ? ` (${formatBinding(`Mod+${i + 1}`)})` : ""}. Double-click to rename.`}
                  onDragStart={(e) => {
                    dragging.current = tab.key;
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", tab.title);
                  }}
                  onDragEnd={() => {
                    dragging.current = null;
                    setOver(null);
                  }}
                  onClick={() => {
                    tabs.select(tab.key);
                    tab.focus();
                  }}
                  onDoubleClick={() => setRenaming(tab.key)}
                  className="flex min-w-0 grow items-center gap-2 text-left text-micro outline-none focus-visible:underline"
                >
                  <CommandLineIcon
                    aria-hidden="true"
                    className={`size-3.5 shrink-0 ${selected ? "text-accent-deep" : ""}`}
                  />
                  <span className="min-w-0 grow truncate font-mono">{tab.title}</span>
                  <TabMark tab={tab} />
                </button>
              )}
              <button
                type="button"
                aria-label={`Close ${tab.title}`}
                title={`Close (${isMac() ? "⌃⇧W" : "Ctrl+Shift+W"})`}
                onClick={() => onClose(tab)}
                className={`ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-ink-subtle transition-opacity hover:bg-wash hover:text-ink coarse:opacity-100 ${
                  selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                }`}
              >
                <XMarkIcon aria-hidden="true" className="size-3.5" />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        aria-label="New terminal"
        title={`New terminal (${newKey()})`}
        onClick={() => tabs.open()}
        onDragOver={(e) => {
          if (dragging.current) e.preventDefault();
        }}
        onDrop={() => {
          const from = dragging.current;
          dragging.current = null;
          setOver(null);
          if (from) tabs.move(from, null);
        }}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97] coarse:size-11"
      >
        <PlusIcon aria-hidden="true" className="size-4" />
      </button>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {active ? (
          <button
            type="button"
            aria-label="Find in terminal"
            title={`Find (${findKey})`}
            onClick={onFind}
            className="inline-flex size-8 items-center justify-center rounded-full text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
          >
            <MagnifyingGlassIcon aria-hidden="true" className="size-4" />
          </button>
        ) : null}
        {trailing}
      </div>
    </div>
  );
}

/** A bell rang while hidden (solid, needs a look) or the shell ended (hollow, quiet). */
function TabMark({ tab }: { tab: TerminalSession }) {
  if (tab.bell)
    return (
      <span role="img" aria-label="Bell" className="size-2 shrink-0 rounded-full bg-warning" title="Bell" />
    );
  if (tab.status === "exited" || tab.status === "failed")
    return (
      <span
        role="img"
        aria-label={tab.status === "failed" ? "Didn't start" : "Ended"}
        className="size-2 shrink-0 rounded-full border border-ink-subtle"
      />
    );
  return null;
}

function RenameField({ initial, onDone }: { initial: string; onDone: (name: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      aria-label="Terminal name"
      data-renaming=""
      // biome-ignore lint/a11y/noAutofocus: renaming starts where the person double-clicked
      autoFocus
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(value);
        if (e.key === "Escape") finish(null);
      }}
      className="h-6 w-36 min-w-0 rounded-xs bg-sheet px-1 font-mono text-micro text-ink outline-none"
    />
  );
}

/** Where the shown tab's terminal is drawn. The element moves in here and back out, so its screen survives. */
function Stage({
  tabs,
  session,
  variant,
  onFind,
}: {
  tabs: SpaceTerminals;
  session: TerminalSession | undefined;
  variant: "page" | "drawer";
  onFind: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<ContextMenuAnchor | null>(null);
  const [privateTarget, setPrivateTarget] = useState<TerminalSession | null>(null);
  const canPaste = session?.privatePasteAvailable;
  useLayoutEffect(() => {
    if (!canPaste || session !== privateTarget) setPrivateTarget(null);
  }, [canPaste, session, privateTarget]);
  const [flash, setFlash] = useState(false);

  useLayoutEffect(() => {
    if (!session || !host.current) return;
    const unmount = session.mount(host.current);
    session.focus();
    return unmount;
  }, [session]);

  const bells = session?.bellCount ?? 0;
  useEffect(() => {
    if (bells === 0) return;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 160);
    return () => clearTimeout(t);
  }, [bells]);

  const paste = async () => {
    if (!session) return;
    if (await session.paste()) return;
    toast({
      title: "Couldn't paste",
      body: session.privatePasteAvailable
        ? "Choose Paste privately in the terminal menu."
        : `The browser didn't allow reading the clipboard. Press ${isMac() ? "Cmd" : "Ctrl"}+V in the terminal instead.`,
      tone: "error",
    });
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the right-click menu belongs to the terminal drawn inside
    <div
      className={`relative min-h-0 flex-1 overflow-hidden bg-well transition-[filter] duration-150 ${
        variant === "page" ? "rounded-md p-2" : "px-2 pb-1"
      } ${flash ? "brightness-110" : ""}`}
      onContextMenu={(e) => {
        if (!session) return;
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div ref={host} role="tabpanel" aria-label={session?.title ?? "Terminal"} className="h-full w-full" />
      {session?.sync ? <SyncReadout state={session.sync} /> : null}
      {tabs.phase === "restoring" ? (
        <p className="absolute inset-0 flex items-center justify-center text-ui text-ink-muted">
          Reconnecting to your terminals.
        </p>
      ) : null}
      {session && canPaste && privateTarget === session ? (
        <PrivatePaste session={session} close={() => setPrivateTarget(null)} />
      ) : null}
      {menu && session ? (
        <ContextMenu
          anchor={menu}
          label="Terminal"
          onClose={() => setMenu(null)}
          items={[
            {
              kind: "action",
              id: "copy",
              label: "Copy",
              icon: ClipboardDocumentIcon,
              disabled: !session.term.hasSelection(),
              title: session.term.hasSelection() ? undefined : "Select some text first",
              onSelect: () => void writeClipboard(session.term.getSelection()).catch(() => {}),
            },
            {
              kind: "action",
              id: "paste",
              label: "Paste",
              icon: ClipboardIcon,
              onSelect: () => void paste(),
            },
            ...(canPaste
              ? [
                  {
                    kind: "action" as const,
                    id: "private-paste",
                    label: "Paste privately",
                    icon: ClipboardDocumentIcon,
                    onSelect: () => {
                      session.cancelPendingPaste();
                      setPrivateTarget(session);
                    },
                  },
                ]
              : []),
            {
              kind: "action",
              id: "select-all",
              label: "Select all",
              icon: CursorArrowRaysIcon,
              onSelect: () => session.term.selectAll(),
            },
            { kind: "separator" },
            { kind: "action", id: "find", label: "Find", icon: MagnifyingGlassIcon, onSelect: onFind },
            {
              kind: "action",
              id: "clear",
              label: "Clear",
              icon: NoSymbolIcon,
              onSelect: () => {
                session.term.clear();
                session.focus();
              },
            },
          ]}
        />
      ) : null}
    </div>
  );
}

/** The draft lives only in the masked DOM field, never in session or React state. */
function PrivatePaste({ session, close }: { session: TerminalSession; close: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  // The realtime limit includes both six-character xterm bracketed paste markers.
  const limit = 16384 - (session.term.modes.bracketedPasteMode ? 12 : 0);
  const [ready, setReady] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const bindField = useCallback((input: HTMLInputElement | null) => {
    if (field.current) field.current.value = "";
    field.current = input;
  }, []);
  const dismiss = () => {
    if (field.current) field.current.value = "";
    close();
  };
  return (
    <ConfirmDialog
      open
      title="Paste privately"
      confirmLabel="Send"
      confirmDisabled={!ready || invalid}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (session.privatePasteAvailable) session.focus();
      }}
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
      onConfirm={() => {
        const input = field.current;
        if (!input?.value || !session.privatePasteAvailable || invalid) return;
        const text = input.value;
        dismiss();
        if (session.ctrlLatched) session.latchCtrl(false);
        session.term.paste(text);
      }}
    >
      <p>Paste one line and choose Send. Press Enter separately in the terminal.</p>
      <input
        ref={bindField}
        type="password"
        autoComplete="off"
        aria-label="Private text"
        className="h-10 rounded-sm bg-well px-3 text-ink focus:outline-primary"
        onContextMenu={(e) => e.stopPropagation()}
        onPaste={(e) => {
          if (/\p{Cc}/u.test(e.clipboardData.getData("text/plain"))) {
            e.preventDefault();
            e.currentTarget.value = "";
            setInvalid(true);
          }
        }}
        onInput={(e) => {
          const value = e.currentTarget.value;
          setReady(Boolean(value));
          setInvalid(value.length > limit || /\p{Cc}/u.test(value));
        }}
      />
      {invalid ? <p role="alert">Use one line of up to {limit.toLocaleString()} characters.</p> : null}
    </ConfirmDialog>
  );
}

const SYNC_READOUT: Record<SyncState, { label: string; dot: string }> = {
  connecting: { label: "Connecting", dot: "thinking-dot bg-warning" },
  syncing: { label: "Syncing", dot: "thinking-dot bg-warning" },
  synced: { label: "Synced", dot: "bg-accent" },
  disconnected: { label: "Disconnected", dot: "bg-error" },
};

/** Whether the screen on show is the server's: a pill in the corner that says so while the stream drops or resyncs. */
function SyncReadout({ state }: { state: SyncState }) {
  const meta = SYNC_READOUT[state];
  return (
    <span
      className="pointer-events-none absolute right-4 top-4 z-10 inline-flex items-center gap-1.5 rounded-full bg-sheet px-2 py-1 font-mono text-micro text-ink-muted shadow-float"
      data-terminal-sync-state={state}
      role="status"
      aria-live="polite"
    >
      <span className={`inline-block size-2 shrink-0 rounded-full ${meta.dot}`} aria-hidden="true" />
      {meta.label}
    </span>
  );
}

function FindBar({ session, onClose }: { session: TerminalSession; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [missing, setMissing] = useState(false);
  const find = (back: boolean) => {
    if (!query) return;
    const hit = back ? session.search.findPrevious(query) : session.search.findNext(query);
    setMissing(!hit);
  };
  return (
    <div className="flex shrink-0 items-center gap-2 px-2 pb-1">
      <MagnifyingGlassIcon aria-hidden="true" className="size-4 text-ink-subtle" />
      <input
        aria-label="Find in terminal"
        // biome-ignore lint/a11y/noAutofocus: the person just asked to find
        autoFocus
        value={query}
        placeholder="Find"
        onChange={(e) => {
          setQuery(e.target.value);
          setMissing(false);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") find(e.shiftKey);
          if (e.key === "Escape") {
            session.search.clearDecorations();
            onClose();
            session.focus();
          }
        }}
        className="h-8 w-56 rounded-sm bg-well px-2 text-ui text-ink outline-none placeholder:text-ink-subtle focus:shadow-[0_0_0_1px_var(--color-splash)]"
      />
      {missing ? <span className="text-micro text-ink-muted">No matches</span> : null}
      <button
        type="button"
        aria-label="Close find"
        onClick={() => {
          onClose();
          session.focus();
        }}
        className="inline-flex size-7 items-center justify-center rounded-full text-ink-muted hover:bg-wash hover:text-ink"
      >
        <XMarkIcon aria-hidden="true" className="size-4" />
      </button>
    </div>
  );
}

const PHONE_KEYS: { label: ReactNode; name: string; data: string }[] = [
  { label: "Esc", name: "Escape", data: "\x1b" },
  { label: "Tab", name: "Tab", data: "\t" },
  { label: <ArrowLeftIcon className="size-4" aria-hidden="true" />, name: "Left", data: "\x1b[D" },
  { label: <ArrowUpIcon className="size-4" aria-hidden="true" />, name: "Up", data: "\x1b[A" },
  { label: <ArrowDownIcon className="size-4" aria-hidden="true" />, name: "Down", data: "\x1b[B" },
  { label: <ArrowRightIcon className="size-4" aria-hidden="true" />, name: "Right", data: "\x1b[C" },
];

/** On a phone, the keys a soft keyboard lacks, in a row above it. They never take focus from the terminal. */
function PhoneKeys({ session }: { session: TerminalSession }) {
  const key =
    "inline-flex h-10 min-w-11 items-center justify-center rounded-sm bg-well px-3 font-mono text-micro text-ink active:scale-[0.97]";
  return (
    <div
      role="toolbar"
      aria-label="Extra keys"
      className="flex shrink-0 gap-1.5 overflow-x-auto pb-1 sm:hidden"
    >
      {PHONE_KEYS.slice(0, 2).map((k) => (
        <button
          key={k.name}
          type="button"
          aria-label={k.name}
          className={key}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => session.type(k.data)}
        >
          {k.label}
        </button>
      ))}
      <button
        type="button"
        aria-label="Ctrl"
        aria-pressed={session.ctrlLatched}
        className={`${key} ${session.ctrlLatched ? "bg-[color-mix(in_oklab,var(--color-splash)_22%,var(--color-well))]" : ""}`}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          session.latchCtrl(!session.ctrlLatched);
          session.focus();
        }}
      >
        Ctrl
      </button>
      {PHONE_KEYS.slice(2).map((k) => (
        <button
          key={k.name}
          type="button"
          aria-label={k.name}
          className={key}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => session.type(k.data)}
        >
          {k.label}
        </button>
      ))}
    </div>
  );
}

function SharedControls({ session }: { session: TerminalSession }) {
  const [error, setError] = useState("");
  const run = (action: () => Promise<void>) => {
    setError("");
    void action().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };
  const s = session.shared;
  if (!s) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-ui text-ink-muted">
      <span role="status">
        {!session.writable ? "Read only · " : ""}
        {s.waiting ? `Waiting for input: ${s.waiting}` : session.status} · {s.cols} × {s.rows}
        {session.typing ? ` · ${session.typing === "agent" ? "Agent" : "Person"} is typing` : ""}
      </span>
      {s.waiting && s.controller ? (
        // A handoff: one clear way to say the sensitive part is finished, which also gives the agent control back.
        <Button
          size="sm"
          variant="primary"
          disabled={!session.writable}
          onClick={() => run(() => session.control(false))}
        >
          I'm done
        </Button>
      ) : (
        <Button
          size="sm"
          variant="ghost"
          disabled={!session.writable}
          onClick={() => run(() => session.control(!s.controller))}
        >
          {s.controller ? "Give back" : "Take control"}
        </Button>
      )}
      <Button size="sm" variant="ghost" disabled={!session.writable} onClick={() => session.type("\x03")}>
        Ctrl-C
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={!session.writable}
        onClick={() => run(() => session.restart())}
      >
        Restart
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={!session.writable}
        onClick={() => run(() => session.stop())}
      >
        Stop
      </Button>
      <Button size="sm" variant="ghost" onClick={() => run(() => session.copyOutput())}>
        Copy output
      </Button>
      <a
        className="inline-flex min-h-8 items-center rounded-sm px-3 text-accent hover:bg-wash coarse:min-h-11"
        href={`?session=${encodeURIComponent(s.terminalId)}`}
        target="_blank"
        rel="noreferrer"
      >
        Open in new window
      </a>
      {error ? (
        <span role="alert" className="text-error-ink">
          {error}
        </span>
      ) : null}
    </div>
  );
}
