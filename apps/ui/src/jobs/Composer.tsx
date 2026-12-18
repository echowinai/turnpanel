import {
  ArchiveBoxIcon,
  ArrowUturnLeftIcon,
  CommandLineIcon,
  PaperAirplaneIcon,
  PaperClipIcon,
  PlusIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { HarnessCommand } from "@turnpanel/api";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";
import { useApi, useTool } from "../api/hooks";
import {
  clearComposerDraft,
  type DraftFile,
  flushComposerDrafts,
  handDraftFiles,
  onDraftFiles,
  readComposerDraft,
  readDraftFiles,
  writeComposerDraft,
  writeDraftFiles,
} from "../composer/drafts";
import { COMPOSER_ICON_BUTTON, COMPOSER_SEND_BUTTON, composerIconButton } from "../composer/faces";
import {
  canAutofocusComposer,
  consumeComposerFocusRequest,
  FOCUS_COMPOSER_EVENT,
  requestComposerFocus,
} from "../composer/focus";
import {
  isImageFile,
  type PendingAttachment,
  PendingAttachmentsBar,
  PendingPastesBar,
} from "../composer/PendingChips";
import {
  assembleComposerMessage,
  type ComposerPaste,
  composerHasSendableContent,
  createComposerPaste,
  messagePastesFrom,
  removeComposerPaste,
  shouldCompactPaste,
} from "../composer/pastes";
import {
  ComposerOptionsSheet,
  ComposerRegion,
  ComposerStatusStrip,
  usePhoneComposer,
} from "../composer/Region";
import { useSlashMenu } from "../composer/SlashMenu";
import { createComposerSendGestureGuard } from "../composer/send-gesture";
import { harnessSlashCommands, mergeSlashCommands, type SlashCommand } from "../composer/slash";
import {
  FILLED_ANNOUNCEMENT,
  type FilledSuggestion,
  isSuggestionSettled,
  type SuggestionOffer,
  settleSuggestion,
  suggestionShow,
  suggestionWentStale,
} from "../composer/suggestions";
import { WorkingDock } from "../composer/WorkingDock";
import { Button } from "../design/button";
import { ConfirmDialog } from "../design/kit";
import { randomId } from "../design/random-id";
import { HostMarker } from "../spaces/HostMarker";
import { uploadAttachment } from "./attachments";
import type { Attachment } from "./limits";

/** After this long a send says it is waiting on the harness to start. */
const SLOW_SEND_MS = 3000;

export interface ComposerCapabilities {
  steering: boolean;
  compaction: boolean;
  modelSwitch: boolean;
  images: boolean;
  /** The harness runs a space's skills by their "/" name itself, so the "/" menu offers them. */
  nativeSkills?: boolean;
}

export type SendMode =
  | { kind: "send"; label: "Send"; hint: null }
  | { kind: "steer"; label: "Steer"; hint: null }
  | { kind: "queue"; label: "Queue"; hint: string };

/**
 * What the send button does (jobs.md §3): between turns it sends; while a turn runs it steers where the
 * harness supports that, and otherwise queues the message as the next turn and says so.
 */
export function sendMode(
  capabilities: Pick<ComposerCapabilities, "steering">,
  turnActive: boolean,
): SendMode {
  if (!turnActive) return { kind: "send", label: "Send", hint: null };
  return capabilities.steering
    ? { kind: "steer", label: "Steer", hint: null }
    : { kind: "queue", label: "Queue", hint: "It will wait and be sent when this turn ends." };
}

/** What the controls row and the phone options sheet draw, so a job and the new job page share one composer. */
export interface ComposerSlots {
  /** The model chip (right of the row; a full-width row on a phone). */
  model?: (presentation: "chip" | "row") => ReactNode;
  /** The shield: what the job asks before it acts. */
  permission?: (presentation: "icon" | "field") => ReactNode;
  /** The working folder chip. */
  folder?: (presentation: "chip" | "field") => ReactNode;
  /** The sliders menu: Compact and the like. */
  tools?: (presentation: "popover" | "inline") => ReactNode;
}

export interface ComposerVoice {
  /** Starts the shared Director voice session. */
  start: () => void;
  active: boolean;
  /** Why voice can't be used here; null when it can. */
  blocked: string | null;
  label: string;
}

/**
 * The composer's place at the bottom of the chat, shared by the notices that stand in for it. It owns the bottom
 * safe-area padding, so the frame floats inset from the sheet and its background continues through the
 * home-indicator region: 8px below on phones, 12px from md.
 */
const COMPOSER_FRAME =
  "mx-auto w-full min-w-0 max-w-[860px] shrink-0 pb-[calc(0.5rem+var(--safe-bottom,0px))] pl-[max(0.625rem,env(safe-area-inset-left))] pr-[max(0.625rem,env(safe-area-inset-right))] pt-2 md:px-6 md:pb-[calc(0.75rem+var(--safe-bottom,0px))] md:pt-2";

/** What stands in the composer's place when it can't be used: an icon, a sentence, and an action where there is one. */
function ComposerNotice({
  icon,
  children,
  action,
}: {
  icon?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={COMPOSER_FRAME}>
      <div
        role="status"
        className="flex min-h-14 items-center gap-3 rounded-lg bg-well py-2 pr-2 pl-4 text-ui text-ink-muted"
      >
        {icon}
        <p className="min-w-0 flex-1">{children}</p>
        {action}
      </div>
    </div>
  );
}

/** Padding and line height keep an empty dock field level with its buttons. */
const COMPOSER_TEXT_BOX = "text-[16px] leading-5 md:text-body/5 px-2 py-2 pointer-coarse:py-3";

const ComposerSheetTile = ({
  label,
  ariaLabel,
  onClick,
  children,
}: {
  label: string;
  ariaLabel?: string;
  onClick: () => void;
  children: ReactNode;
}) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={ariaLabel}
    className="flex h-[68px] flex-col items-center justify-center gap-2 rounded-md bg-well text-micro font-semibold text-ink-muted transition-[background-color,transform] duration-[140ms] hover:bg-wash active:scale-[.97]"
  >
    {children}
    <span aria-hidden={ariaLabel ? true : undefined}>{label}</span>
  </button>
);

const ComposerSheetGroup = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="mt-4">
    <p className="mb-2 text-micro font-semibold text-ink-subtle">{label}</p>
    {children}
  </div>
);

let nextAttachmentId = 0;
const newAttachment = (file: File): PendingAttachment => ({
  id: `att-${++nextAttachmentId}`,
  file,
  // It goes up as soon as it is attached (Composer's `beginUpload`).
  status: "uploading",
  previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
});

/** Images on the clipboard, named so they have an extension when the browser gave them none. */
export function clipboardImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (!file) continue;
    const ext = item.type.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
    out.push(
      file.name && /\.[A-Za-z0-9]+$/.test(file.name)
        ? file
        : new File([file], `pasted-image-${out.length + 1}.${ext}`, { type: file.type }),
    );
  }
  return out;
}

/**
 * The composer, ported from v1's: one floating sheet pill with a single hairline and a splash focus ring.
 * Above the field sit the working dock while a turn runs, the dictation strip, and pending attachments and
 * pastes; under it a controls row of ghost icons (tools, attach, permissions, folder) with the model chip, mic
 * and one primary circle on the right. That circle is Send while there is something to send and the voice
 * control otherwise. On a phone the row collapses to + , field, mic and send, and everything else is in the
 * sheet the + opens. Send, steer or queue follow the harness's capabilities; files go in through `files.write`.
 * The same component is the new job page's composer: it only asks `onSend` to do the sending.
 */
export function Composer({
  spaceId,
  harnessLabel,
  capabilities,
  turnActive,
  archived,
  canAct,
  hostNode,
  onSend,
  onStop,
  onRestore,
  beforeSendWarning,
  onNewJob,
  draftKey,
  preserveAttachments = false,
  run,
  slots = {},
  voice,
  placeholder,
  sendLabel,
  disabledReason,
  echoes = false,
  suggestions = null,
  prefillSuggestions = true,
  harnessCommands = [],
  commandsKnown = false,
  turnpanelCommands,
  variant = "dock",
}: {
  spaceId: string;
  harnessLabel: string;
  capabilities: ComposerCapabilities;
  turnActive: boolean;
  archived: boolean;
  canAct: boolean;
  hostNode?: string | undefined;
  /** Where "start a new job" goes. Kept for callers; the tools menu in `slots` draws it. */
  newJobHref?: string | undefined;
  onSend: (message: { text: string; attachments: Attachment[] }) => Promise<{
    delivered: "turn" | "steer" | "queued";
  }>;
  onStop: () => Promise<unknown>;
  /** Offered in the archived notice where the person may restore the job. */
  onRestore?: { run: () => void; pending: boolean } | undefined;
  beforeSendWarning?: (() => string | null) | undefined;
  onNewJob?: (() => void) | undefined;
  /** Where this composer's unfinished text is remembered (a job, or the new job page of a space). */
  draftKey?: string | undefined;
  /**
   * Attached files are kept with the draft, so a composer that goes away and comes back (a request taking its
   * place mid-turn, another job, a new run of the new job page) still has them, with the uploads they had.
   */
  preserveAttachments?: boolean;
  /** What the working dock shows while a turn runs. */
  run?: { startedAt?: number | null; model?: string | null; headline?: string | null } | undefined;
  slots?: ComposerSlots;
  voice?: ComposerVoice | undefined;
  placeholder?: string | undefined;
  /** The send circle's name when it isn't Send (the new job page says "Start job"). */
  sendLabel?: string | undefined;
  /** Why Send can't be used yet (no harness chosen, signed out), shown as its tooltip. */
  disabledReason?: string | undefined;
  /**
   * The page shows a sent message in the transcript until it arrives (the job page): the text leaves the field at
   * once, comes back if the send fails, and the page, not this composer, says that it is starting or queued.
   */
  echoes?: boolean;
  /** What the harness suggests the person reply next, while it is fresh (`Snapshot.suggestions`). */
  suggestions?: SuggestionOffer | null | undefined;
  /** Type the first suggestion into an empty composer (the person's preference); off, it isn't shown. */
  prefillSuggestions?: boolean;
  /** The slash commands the harness reported (`jobs.commands`, harnesses.md section 10). */
  harnessCommands?: readonly HarnessCommand[] | undefined;
  /** The harness has reported its commands, so an unknown "/word" is asked about before it is sent as text. */
  commandsKnown?: boolean | undefined;
  /** TurnPanel's own commands for this page; `openMenu` shows the whole menu again (`/help`). */
  turnpanelCommands?: ((openMenu: () => void) => SlashCommand[]) | undefined;
  /** `dock` is the floating bottom chat bar on job pages; `inline` embeds as the hero input on New Job. */
  variant?: "dock" | "inline";
}) {
  const api = useApi();
  const phone = usePhoneComposer();
  const inline = variant === "inline";
  const [text, setText] = useState(() => (draftKey ? readComposerDraft(draftKey).text : ""));
  const [pastes, setPastes] = useState<ComposerPaste[]>(() =>
    draftKey ? readComposerDraft(draftKey).pastes : [],
  );
  /** Uploads a kept file already had when this composer came back; the restore effect takes them up. */
  const adopted = useRef(new Map<string, DraftFile>());
  const restore = useCallback((kept: DraftFile[]) => {
    return kept.map((entry) => {
      const item = newAttachment(entry.file);
      if (entry.upload) {
        adopted.current.set(item.id, entry);
        if (entry.ready) item.status = "ready";
      } else if (entry.error !== undefined) {
        item.status = "failed";
        item.error = entry.error;
      }
      return item;
    });
  }, []);
  const [attachments, setAttachments] = useState<PendingAttachment[]>(() =>
    preserveAttachments && draftKey ? restore(readDraftFiles(draftKey)) : [],
  );
  const [busy, setBusy] = useState(false);
  /** Enter (or Send) pressed while a file was still going up: the message goes by itself once every file is up. */
  const [sendWhenUploaded, setSendWhenUploaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const optionsButtonRef = useRef<HTMLButtonElement>(null);
  const regionHostRef = useRef<HTMLFormElement>(null);
  const dragDepth = useRef(0);
  const sendingRef = useRef(false);
  /**
   * Each attached file's upload, started as it is attached so Send rarely waits on it. Dropped when the file is
   * removed, fails (Retry starts it again) or has been sent.
   */
  const uploadControllers = useRef(new Map<string, AbortController>());
  const uploads = useRef(new Map<string, Promise<Attachment>>());
  /** The files of the message on its way: removing one's chip then never deletes what the message points at. */
  const inSend = useRef(new Set<string>());
  const sendGesture = useRef(createComposerSendGestureGuard());
  const mode = sendMode(capabilities, turnActive);
  const sendName = turnActive ? mode.label : (sendLabel ?? mode.label);
  const sheetId = useId();

  const previewsRef = useRef<string[]>([]);
  previewsRef.current = attachments.flatMap((a) => (a.previewUrl ? [a.previewUrl] : []));
  useEffect(
    () => () => {
      for (const url of previewsRef.current) URL.revokeObjectURL(url);
    },
    [],
  );

  // Unfinished text is remembered per job, in memory at once and in storage a moment later, with the caret
  // where it was so coming back lands in the same place.
  const caret = useRef<{ start?: number; end?: number }>(
    draftKey
      ? (() => {
          const d = readComposerDraft(draftKey);
          return { start: d.selectionStart, end: d.selectionEnd };
        })()
      : {},
  );
  const rememberCaret = () => {
    const el = inputRef.current;
    if (el) caret.current = { start: el.selectionStart, end: el.selectionEnd };
  };
  useEffect(() => {
    const el = inputRef.current;
    if (el && caret.current.start !== undefined && caret.current.end !== undefined) {
      el.setSelectionRange(caret.current.start, caret.current.end);
    }
  }, []);
  // A suggestion still untouched in the field is not the person's draft: it isn't kept as one.
  const [filled, setFilled] = useState<FilledSuggestion | null>(null);
  const holding = filled !== null && text === filled.text;
  useEffect(() => {
    if (!draftKey) return;
    writeComposerDraft(draftKey, {
      text: holding ? "" : text,
      pastes,
      ...(caret.current.start !== undefined ? { selectionStart: caret.current.start } : {}),
      ...(caret.current.end !== undefined ? { selectionEnd: caret.current.end } : {}),
    });
  }, [draftKey, text, pastes, holding]);
  useEffect(() => {
    window.addEventListener("pagehide", flushComposerDrafts);
    return () => {
      window.removeEventListener("pagehide", flushComposerDrafts);
      flushComposerDrafts();
    };
  }, []);

  // Another surface asking for the composer (a new job from the sidebar, a keyboard shortcut) focuses the field.
  useEffect(() => {
    if (consumeComposerFocusRequest()) inputRef.current?.focus();
    const focus = () => {
      consumeComposerFocusRequest();
      inputRef.current?.focus();
    };
    window.addEventListener(FOCUS_COMPOSER_EVENT, focus);
    return () => window.removeEventListener(FOCUS_COMPOSER_EVENT, focus);
  }, []);

  // Arriving on a page with the composer (a job, the new job page) puts the caret in it, unless another field or a
  // dialog already has focus, or a surface asked to keep the keyboard down (canAutofocusComposer). On a touch
  // screen it waits to be tapped, so moving between pages doesn't pop the keyboard each time.
  const { pathname } = useLocation();
  useEffect(() => {
    void pathname;
    if (!canAutofocusComposer()) return;
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    const raf = requestAnimationFrame(() => {
      const field = inputRef.current;
      const active = document.activeElement;
      if (!field || active === field) return;
      const busy =
        active instanceof HTMLElement &&
        active !== document.body &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.isContentEditable ||
          active.closest("[role=dialog], [role=alertdialog], [role=menu]") !== null);
      if (!busy) field.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [pathname]);

  const resizeField = useCallback(() => {
    const field = inputRef.current;
    if (!field) return;
    const scrollTop = field.scrollTop;
    field.style.height = "auto";
    if (!field.value) return;
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const maxHeight = Math.min(phone ? 144 : 280, Math.floor(viewportHeight / 3));
    field.style.height = `${Math.min(field.scrollHeight, maxHeight)}px`;
    field.scrollTop = scrollTop;
  }, [phone]);

  useLayoutEffect(() => {
    // Run before paint for edits, restored drafts and the reset after sending.
    resizeField();
  }, [resizeField, text, inline]);

  useLayoutEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    let width = field.offsetWidth;
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            // Height changes from this effect also notify the observer.
            if (width === field.offsetWidth) return;
            width = field.offsetWidth;
            resizeField();
          })
        : undefined;
    observer?.observe(field);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", resizeField);
    window.addEventListener("resize", resizeField);
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener("resize", resizeField);
      window.removeEventListener("resize", resizeField);
    };
  }, [resizeField, inline]);
  const focusField = useCallback(() => inputRef.current?.focus(), []);
  const clearField = useCallback(() => setText(""), []);

  // A file goes up the moment it is attached, its chip showing it; a failure says why beside the file, with Retry.
  // Each file has a folder of its own, so two of the same name (a screenshot pasted without one is pasted-image-1)
  // never overwrite each other, and removing one never deletes another.
  const track = useCallback((id: string, upload: Promise<Attachment>, controller?: AbortController) => {
    if (controller) uploadControllers.current.set(id, controller);
    uploads.current.set(id, upload);
    // Only the upload the file still has speaks for it: not one removed, or sent, in the meantime.
    const current = () => uploads.current.get(id) === upload;
    upload.then(
      () => {
        if (current())
          setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "ready" } : a)));
      },
      (e: unknown) => {
        if (!current()) return;
        uploads.current.delete(id);
        uploadControllers.current.delete(id);
        const why = e instanceof Error ? e.message : "The file didn't upload.";
        setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "failed", error: why } : a)));
      },
    );
  }, []);
  const beginUpload = useCallback(
    (item: PendingAttachment): Promise<Attachment> => {
      const controller = new AbortController();
      const upload = uploadAttachment(api, spaceId, item.file, randomId(), {
        signal: controller.signal,
        onProgress: (progress) =>
          setAttachments((prev) => prev.map((a) => (a.id === item.id ? { ...a, progress } : a))),
      });
      track(item.id, upload, controller);
      return upload;
    },
    [api, spaceId, track],
  );
  useEffect(() => {
    if (preserveAttachments && draftKey)
      writeDraftFiles(
        draftKey,
        attachments.map((a) => ({
          file: a.file,
          upload: uploads.current.get(a.id),
          controller: uploadControllers.current.get(a.id),
          error: a.status === "failed" ? (a.error ?? "The file didn't upload.") : undefined,
          ready: a.status === "ready",
        })),
      );
  }, [preserveAttachments, draftKey, attachments]);
  // Restored files get fresh previews; one already up (or on its way) keeps its upload, any other goes up now.
  useEffect(() => {
    for (const item of attachments) {
      if (uploads.current.has(item.id)) continue;
      const kept = adopted.current.get(item.id);
      if (kept?.upload) {
        adopted.current.delete(item.id);
        track(item.id, kept.upload, kept.controller);
      } else if (item.status === "uploading") void beginUpload(item).catch(() => {});
    }
  }, [attachments, beginUpload, track]);
  // Files picked for this draft by a composer that went away while its file dialog was open come here.
  useEffect(() => {
    if (!preserveAttachments || !draftKey) return;
    return onDraftFiles(draftKey, (files) => setAttachments((prev) => [...prev, ...restore(files)]));
  }, [preserveAttachments, draftKey, restore]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Files dropped anywhere on the page become attachments, with v1's full-sheet drop overlay.
  const addFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      // The file dialog outlived this composer (a request took its place): the files go to the draft instead.
      if (!mounted.current) {
        if (preserveAttachments && draftKey)
          handDraftFiles(
            draftKey,
            files.map((file) => ({ file })),
          );
        return;
      }
      const added = files.map(newAttachment);
      setAttachments((prev) => [...prev, ...added]);
      for (const item of added) void beginUpload(item).catch(() => {});
      inputRef.current?.focus();
    },
    [beginUpload, preserveAttachments, draftKey],
  );
  useEffect(() => {
    if (archived || !canAct) return;
    const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes("Files"));
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      addFiles(Array.from(e.dataTransfer?.files ?? []));
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [archived, canAct, addFiles]);

  // The "/" menu's commands: the space's skills (fetched once a message starts with "/") where the harness runs them,
  // the harness's own, and TurnPanel's. The menu itself is set up once `submit` exists, below.
  const skills = useTool(
    "skills.find",
    {},
    { space: spaceId, enabled: capabilities.nativeSkills === true && text.startsWith("/") },
  );
  const harnessRows = useMemo(
    () =>
      harnessSlashCommands(
        harnessCommands,
        capabilities.nativeSkills === true ? (skills.data?.items ?? []) : [],
      ),
    [harnessCommands, capabilities.nativeSkills, skills.data],
  );
  const openMenuRef = useRef<() => void>(() => {});
  const ownRows = useMemo(() => turnpanelCommands?.(() => openMenuRef.current()) ?? [], [turnpanelCommands]);
  const slashCommands = useMemo(() => mergeSlashCommands(ownRows, harnessRows), [ownRows, harnessRows]);

  // Files alone are something to send: the message then just names them.
  const hasSendable = composerHasSendableContent({ input: text, pastes }) || attachments.length > 0;

  // Suggested replies (composer/suggestions.ts): the first is typed into an empty composer, selected so typing
  // replaces it, and leaves when it goes stale; one the person cleared or sent stays away. Others are dropped.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const selectOnFocus = useRef(false);
  const offer = suggestions && suggestions.key !== dismissed ? suggestions : null;
  const show = suggestionShow({
    offer,
    prefill: prefillSuggestions,
    text,
    pastes: pastes.length,
    attachments: attachments.length,
    savedDraft: false,
    settled: offer ? isSuggestionSettled(draftKey, offer.key) : false,
  });
  const putSuggestion = useCallback(
    (key: string, value: string) => {
      settleSuggestion(draftKey, key);
      setText(value);
      setFilled({ key, text: value });
      setAnnouncement(FILLED_ANNOUNCEMENT);
      selectOnFocus.current = true;
      // Never moves focus, so a phone's keyboard stays down: a field that has focus is selected now, one that
      // doesn't is selected when it gets it.
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        if (document.activeElement === el && el.value === value) {
          el.setSelectionRange(0, value.length);
          selectOnFocus.current = false;
        }
      });
    },
    [draftKey],
  );
  useEffect(() => {
    if (show !== "fill" || !offer?.items[0]) return;
    // A draft saved for this job, even one this composer hasn't shown, is never replaced.
    if (draftKey && readComposerDraft(draftKey).text.length > 0) return;
    putSuggestion(offer.key, offer.items[0]);
  }, [show, offer, draftKey, putSuggestion]);
  useEffect(() => {
    if (!filled) return;
    if (suggestionWentStale(filled, text, suggestions)) {
      setText("");
      setFilled(null);
      setAnnouncement("");
    } else if (text !== filled.text) {
      // Edited, it is the person's own draft now.
      setFilled(null);
      setAnnouncement("");
    }
  }, [filled, text, suggestions]);
  const clearSuggestion = () => {
    if (filled) settleSuggestion(draftKey, filled.key);
    setDismissed(filled?.key ?? offer?.key ?? null);
    setText("");
    setFilled(null);
    setAnnouncement("Suggestion cleared.");
  };

  const removeAttachment = (id: string) => {
    uploadControllers.current.get(id)?.abort();
    uploadControllers.current.delete(id);
    setAttachments((prev) => {
      const gone = prev.find((a) => a.id === id);
      if (gone?.previewUrl) URL.revokeObjectURL(gone.previewUrl);
      return prev.filter((a) => a.id !== id);
    });
    // Already up (or on its way), the file is taken out of the space again: nothing will send it.
    const upload = uploads.current.get(id);
    uploads.current.delete(id);
    if (upload && !inSend.current.has(id))
      void upload
        .then((ref) => api.callTool("files.write", { path: ref.path, delete: true }, { space: spaceId }))
        .catch(() => {});
  };

  // A send that takes a while is usually the harness starting: say so, so a gray button never looks stuck.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) {
      setSlow(false);
      return;
    }
    const t = setTimeout(() => setSlow(true), SLOW_SEND_MS);
    return () => clearTimeout(t);
  }, [busy]);

  const [sendWarning, setSendWarning] = useState<{ text: string; override: string | undefined } | null>(null);
  const submit = async (override?: string, confirmed = false) => {
    // Enter sends too, so whatever greys out Send stops it here as well.
    if (sendingRef.current || busy || !canAct || archived || disabledReason) return;
    if (!hasSendable && override === undefined) return;
    const input = override ?? text;
    // A TurnPanel command runs here, and an unknown "/word" is asked about once (harnesses.md section 10).
    if (
      !confirmed &&
      override === undefined &&
      pastes.length === 0 &&
      attachments.length === 0 &&
      (await slash.intercept(text))
    )
      return;
    if (!capabilities.images && attachments.some((a) => isImageFile(a.file))) {
      setError(`${harnessLabel} can't read images. Remove them or start a job with a harness that can.`);
      return;
    }
    // A file still on its way: the press is kept and the message goes once it is up (the effect below), with the
    // field left as it is, so what is typed meanwhile goes with it.
    if (override === undefined && attachments.some((a) => a.status === "uploading")) {
      setError(null);
      setSendWhenUploaded(true);
      return;
    }
    if (!confirmed && !turnActive) {
      const warning = beforeSendWarning?.();
      if (warning) {
        setSendWarning({ text: warning, override });
        return;
      }
    }
    sendingRef.current = true;
    setBusy(true);
    setError(null);
    // What was offered has been answered: it doesn't come back while the message is on its way.
    if (suggestions) setDismissed(suggestions.key);
    setAnnouncement("");
    let typed: { text: string; pastes: typeof pastes; attachments: PendingAttachment[] } | null = null;
    const sentIds = new Set(attachments.map((a) => a.id));
    inSend.current = sentIds;
    try {
      // The files went up as they were attached: this waits only for one still on its way, and starts again one
      // that failed. One that fails says so beside itself, and the message waits for the person.
      const refs: Attachment[] = [];
      for (const item of attachments) {
        let upload = uploads.current.get(item.id);
        if (!upload) {
          setAttachments((prev) =>
            prev.map((a) => (a.id === item.id ? { ...a, status: "uploading", error: undefined } : a)),
          );
          upload = beginUpload(item);
        }
        try {
          refs.push(await upload);
        } catch (e) {
          throw new Error(e instanceof Error ? e.message : "The file didn't upload.");
        }
      }
      const body =
        assembleComposerMessage({ input, pastes: messagePastesFrom(pastes) }) ||
        `Attached: ${attachments.map((a) => a.file.name).join(", ")}`;
      // An echoed message's files leave the field with its text, so nothing sent lingers there while it's delivered.
      const sentAttachments = attachments.map((a) => ({ ...a, status: "ready" as const, error: undefined }));
      if (echoes) {
        typed = { text: input, pastes, attachments: sentAttachments };
        setText("");
        setPastes([]);
        setAttachments((now) => now.filter((a) => !sentIds.has(a.id)));
      }
      const result = await onSend({ text: body, attachments: refs });
      typed = null;
      for (const a of attachments) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      for (const id of sentIds) uploads.current.delete(id);
      // Only what was sent goes: a file attached while the message was on its way stays for the next one.
      setAttachments((now) => now.filter((a) => !sentIds.has(a.id)));
      // An echoed message left the field when it was sent; what was typed since is the next draft.
      if (!echoes) {
        setText("");
        setPastes([]);
        if (draftKey) clearComposerDraft(draftKey);
      }
      setNote(
        result.delivered === "queued" && !echoes
          ? "Queued. It will be sent as the next turn."
          : result.delivered === "steer"
            ? "Sent to the running turn."
            : null,
      );
    } catch (e) {
      // The message that didn't go comes back, ahead of anything typed since.
      const back = typed;
      if (back) {
        setText((now) => (now ? `${back.text}\n\n${now}` : back.text));
        setPastes((now) => [...back.pastes, ...now]);
        setAttachments((now) => [...back.attachments.filter((a) => !now.some((n) => n.id === a.id)), ...now]);
      }
      setError(e instanceof Error ? e.message : "The message didn't send. Try again.");
    } finally {
      inSend.current = new Set();
      sendingRef.current = false;
      setBusy(false);
    }
  };

  // The kept press: once no file is still going up, the message goes. A file that failed says so beside itself,
  // with Retry, and the message waits for the person; removing the last uploading file sends what is left.
  const uploadsPending = attachments.some((a) => a.status === "uploading");
  const uploadFailed = attachments.some((a) => a.status === "failed");
  useEffect(() => {
    if (!sendWhenUploaded || uploadsPending) return;
    setSendWhenUploaded(false);
    if (uploadFailed) {
      setError("Not sent: a file didn't upload. Retry it or remove it, then send.");
      return;
    }
    void submit();
  });

  // Starts the file's upload again. Send stays the person's: a retry never sends the message by itself.
  const retryAttachment = (id: string) => {
    const item = attachments.find((a) => a.id === id);
    if (!item || uploads.current.has(id)) return;
    setAttachments((prev) =>
      prev.map((a) => (a.id === id ? { ...a, status: "uploading", error: undefined } : a)),
    );
    void beginUpload(item).catch(() => {});
  };

  // The "/" menu (composer/SlashMenu.tsx): TurnPanel's commands run here, the harness's are sent as the message.
  const slash = useSlashMenu({
    text,
    setText,
    commands: slashCommands,
    known: commandsKnown,
    harnessLabel,
    send: (message) => submit(message),
    announce: setAnnouncement,
    note: setNote,
    fail: setError,
    focus: focusField,
    clear: clearField,
  });
  openMenuRef.current = slash.open;

  // Enter sends; Shift+Enter inserts a newline; Cmd or Ctrl+Enter sends too. IME composition never sends.
  // While the "/" menu is open the arrows move its selection, Tab completes the row, Enter runs it and Escape
  // closes it.
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && holding) {
      e.preventDefault();
      clearSuggestion();
      return;
    }
    if (e.key === "Escape" && sendWhenUploaded) {
      e.preventDefault();
      setSendWhenUploaded(false);
      return;
    }
    if (slash.onKeyDown(e)) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const images = clipboardImages(e.clipboardData);
    if (images.length > 0) {
      e.preventDefault();
      addFiles(images);
      return;
    }
    // Short pastes stay inline; large ones become a chip and travel whole with the message.
    const pasted = e.clipboardData.getData("text/plain");
    if (!shouldCompactPaste(pasted)) return;
    e.preventDefault();
    setPastes((prev) => [...prev, createComposerPaste({ text: pasted, existing: prev })]);
  };

  // Send fires on pointer down so a soft keyboard's blur cannot eat the tap, and the click that trails it is ignored.
  const onSendPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const guard = sendGesture.current;
    guard.pointerSendStarted(performance.now());
    const pointerId = e.pointerId;
    const release = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      guard.pointerReleased(performance.now());
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    void submit();
  };
  const onSendClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (sendGesture.current.sendClickIsTail(performance.now(), e)) {
      e.preventDefault();
      return;
    }
    void submit();
  };

  const pickFiles = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.onchange = () => addFiles(Array.from(input.files ?? []));
    input.click();
  };

  if (archived)
    return (
      <ComposerNotice
        icon={<ArchiveBoxIcon aria-hidden="true" className="size-5 shrink-0 text-ink-subtle" />}
        action={
          onRestore ? (
            <Button size="sm" onClick={onRestore.run} disabled={onRestore.pending}>
              <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
              {onRestore.pending ? "Restoring…" : "Restore"}
            </Button>
          ) : undefined
        }
      >
        {onRestore
          ? "This job is archived. Restore it to send a message."
          : "This job is archived. Its owner or a space admin can restore it."}
      </ComposerNotice>
    );
  if (!canAct)
    return <ComposerNotice>You can read this job. Sending messages needs member access.</ComposerNotice>;

  const hasActivity = turnActive;
  const sendDisabled = busy || sendWhenUploaded || !hasSendable || Boolean(disabledReason);
  const voiceInstead = !hasSendable && !busy && voice !== undefined && !turnActive;
  const sendTitle = disabledReason ?? (mode.hint && turnActive ? `${sendName}: ${mode.hint}` : sendName);
  const status =
    error ??
    (slow && !echoes ? `Starting ${harnessLabel}. This can take a moment; it says so if it can't.` : null) ??
    note ??
    // What Send would do, once there is something to send: never a claim that something is queued.
    (turnActive && hasSendable ? mode.hint : null) ??
    "";
  const field =
    placeholder ??
    (turnActive
      ? capabilities.steering
        ? "Interject…"
        : "Queue the next message…"
      : "What would you like to do?");
  const closeSheet = () => setSheetOpen(false);

  const dock = (variant: "dock" | "strip", strip?: Parameters<typeof WorkingDock>[0]["strip"]) => (
    <WorkingDock
      harnessLabel={harnessLabel}
      model={run?.model}
      startedAt={run?.startedAt}
      headline={run?.headline}
      onStop={onStop}
      variant={variant}
      strip={strip}
      compact={phone && variant === "dock"}
    />
  );

  const attachmentsBlock =
    pastes.length > 0 || attachments.length > 0 ? (
      <>
        <PendingPastesBar
          pastes={pastes}
          onRemove={(id) => setPastes((p) => removeComposerPaste({ pastes: p, id }))}
        />
        <PendingAttachmentsBar
          attachments={attachments}
          onRemove={removeAttachment}
          onRetry={retryAttachment}
          onPreviewClosed={focusField}
        />
      </>
    ) : undefined;

  const overlay = slash.overlay ?? undefined;

  const dropOverlay = dragging ? <DropOverlay anchor={regionHostRef} /> : null;

  return (
    <form
      ref={regionHostRef}
      aria-label="Message"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className={inline ? "w-full min-w-0" : COMPOSER_FRAME}
    >
      <ConfirmDialog
        open={sendWarning !== null}
        onOpenChange={(open) => {
          if (!open) setSendWarning(null);
        }}
        title="Continue this job?"
        confirmLabel="Send anyway"
        onConfirm={() => {
          if (!sendWarning) return;
          setSendWarning(null);
          void submit(sendWarning.override, true);
        }}
        {...(onNewJob ? { secondary: { label: "Start a new job", onClick: onNewJob } } : {})}
      >
        {sendWarning?.text}
      </ConfirmDialog>
      {dropOverlay}
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
      <ComposerRegion
        phone={phone}
        embedded={inline}
        strip={(control) =>
          turnActive ? (
            dock("strip", control)
          ) : (
            <ComposerStatusStrip
              control={control}
              tone="quiet"
              label={`${harnessLabel} activity`}
              title={harnessLabel}
            />
          )
        }
        foldable={hasActivity}
        activity={turnActive ? dock("dock") : undefined}
        attachments={attachmentsBlock}
        notice={
          error ? (
            <p
              className="px-4 pt-2 font-mono text-micro text-error-ink sm:hidden"
              role="status"
              aria-live="polite"
            >
              {error}
            </p>
          ) : undefined
        }
        overlay={overlay}
      >
        {/* One field that grows as it fills, with Send beside it. Desktop: every other control sits in a panel above
            the field, a shade apart, that slides up while the pointer is over the composer or it has focus (always out on a touch
            screen, which can't hover). Phone form: + , field, voice or send, with every other control in the options
            sheet the + opens. */}
        {inline ? (
          <div className="flex min-w-0 flex-col rounded-[inherit]">
            <div className="relative min-w-0 pt-1 pb-2">
              <textarea
                ref={inputRef}
                {...slash.inputProps}
                aria-label={`Message ${harnessLabel}`}
                rows={1}
                placeholder={field}
                className={`block min-h-[5.75rem] w-full resize-none overflow-y-auto border-0 bg-transparent text-[15px] leading-relaxed text-ink placeholder:text-ink-subtle focus:outline-none sm:text-[16px] ${holding ? "pr-10" : ""}`}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  slash.typed();
                  setNote(null);
                }}
                onKeyDown={onKeyDown}
                onFocus={(e) => {
                  if (!holding || !selectOnFocus.current) return;
                  selectOnFocus.current = false;
                  const el = e.currentTarget;
                  setTimeout(() => {
                    if (document.activeElement === el && el.value === filled?.text) el.select();
                  }, 0);
                }}
                onKeyUp={rememberCaret}
                onSelect={rememberCaret}
                onBlur={rememberCaret}
                onPaste={onPaste}
                onScroll={(e) => {
                  if (overlayRef.current) overlayRef.current.scrollTop = e.currentTarget.scrollTop;
                }}
              />
              {holding ? (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={clearSuggestion}
                  aria-label="Clear suggestion"
                  title="Clear suggestion (Esc)"
                  className="absolute right-3 top-3 flex size-8 items-center justify-center rounded-full text-ink-subtle transition-colors duration-[140ms] hover:bg-wash hover:text-ink"
                >
                  <XMarkIcon className="size-4" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                {slots.tools?.("popover")}
                <button
                  type="button"
                  onClick={pickFiles}
                  title="Attach files"
                  aria-label="Attach files"
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-micro font-medium text-ink-muted transition-colors duration-[140ms] hover:bg-wash hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 pointer-coarse:h-11"
                >
                  <PaperClipIcon className="size-4" aria-hidden="true" />
                  <span className="hidden sm:inline">Attach</span>
                </button>
                {slots.permission || slots.folder || slots.model ? (
                  <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-line/80" />
                ) : null}
                {slots.permission?.("icon")}
                {slots.folder?.("chip")}
                {slots.model ? <div className="flex min-w-0">{slots.model("chip")}</div> : null}
                {hostNode !== undefined ? <HostMarker nodeName={hostNode} /> : null}
                <span
                  className={`min-w-0 flex-1 truncate px-1 font-mono text-micro ${error ? "text-error-ink" : "text-ink-subtle"}`}
                  role="status"
                  aria-live="polite"
                >
                  {status}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {!status ? (
                  <span className="hidden font-mono text-micro text-ink-subtle sm:inline">
                    Enter to start
                  </span>
                ) : null}
                <button
                  key="composer-send"
                  type="submit"
                  aria-label={sendName}
                  title={sendTitle}
                  onPointerDown={onSendPointerDown}
                  onClick={onSendClick}
                  disabled={sendDisabled}
                  className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-sm px-4 text-ui font-semibold transition-[color,background-color,border-color,transform,filter] duration-[140ms] active:scale-[.97] disabled:cursor-not-allowed pointer-coarse:h-11 prism-btn bg-primary text-primary-content disabled:border disabled:border-line disabled:bg-well disabled:bg-none disabled:shadow-none disabled:text-ink-subtle"
                >
                  <span>{sendName}</span>
                  <PaperAirplaneIcon className="size-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col">
            <div className="composer-controls-panel max-sm:hidden">
              <div>
                {/* The composer's own width decides what shows: fullscreen can put it in a narrow pane in a wide window. */}
                <div className="composer-controls flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto px-1.5 py-1">
                  {slots.tools?.("popover")}
                  <button
                    type="button"
                    onClick={pickFiles}
                    title="Attach files"
                    aria-label="Attach files"
                    className={COMPOSER_ICON_BUTTON}
                  >
                    <PaperClipIcon className="size-4" aria-hidden="true" />
                  </button>
                  {slots.permission?.("icon")}
                  {slots.folder?.("chip")}
                  {hostNode !== undefined ? <HostMarker nodeName={hostNode} /> : null}
                  {/* Refused sends and notes share the controls row instead of reserving an empty status row. */}
                  <span
                    className={`min-w-0 flex-1 truncate px-1 font-mono text-micro ${error ? "text-error-ink" : "text-ink-subtle"}`}
                    role="status"
                    aria-live="polite"
                  >
                    {status}
                  </span>
                  <div className="flex min-w-0">{slots.model?.("chip")}</div>
                </div>
              </div>
            </div>
            <div className="flex min-w-0 items-end gap-1 px-1.5 pt-2 pb-3 max-sm:px-2 max-sm:pt-2 max-sm:pb-2.5">
              <button
                ref={optionsButtonRef}
                type="button"
                onClick={() => setSheetOpen((open) => !open)}
                aria-haspopup="dialog"
                aria-expanded={sheetOpen}
                aria-controls={sheetOpen ? sheetId : undefined}
                aria-label="More composer options"
                title="Attach, tools and model"
                className={`${composerIconButton(sheetOpen ? "open" : "rest")} sm:hidden`}
              >
                <PlusIcon className="size-5" aria-hidden="true" />
              </button>
              <div className="relative min-w-0 flex-1">
                {/* While a partial is live the field's own text goes transparent and the mirror draws it: settled
                text in regular ink, the provisional tail in muted ink. Same text, same box, same wrapping. */}
                <textarea
                  ref={inputRef}
                  {...slash.inputProps}
                  aria-label={`Message ${harnessLabel}`}
                  rows={1}
                  // Words being heard are drawn over the field, so its placeholder steps aside rather than show through.
                  placeholder={field}
                  className={`block w-full resize-none overflow-y-auto border-0 bg-transparent placeholder:truncate placeholder:text-ink-subtle focus:outline-none ${COMPOSER_TEXT_BOX} ${"text-ink"} ${holding ? "pr-10 sm:pr-10" : ""}`}
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value);
                    slash.typed();
                    setNote(null);
                  }}
                  onKeyDown={onKeyDown}
                  onFocus={(e) => {
                    // A suggestion typed in while the field was away is selected the first time it gets focus, so
                    // typing replaces it; the click that focused it would otherwise drop the caret in.
                    if (!holding || !selectOnFocus.current) return;
                    selectOnFocus.current = false;
                    const el = e.currentTarget;
                    setTimeout(() => {
                      if (document.activeElement === el && el.value === filled?.text) el.select();
                    }, 0);
                  }}
                  onKeyUp={rememberCaret}
                  onSelect={rememberCaret}
                  onBlur={rememberCaret}
                  onPaste={onPaste}
                  onScroll={(e) => {
                    if (overlayRef.current) overlayRef.current.scrollTop = e.currentTarget.scrollTop;
                  }}
                />
                {holding ? (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={clearSuggestion}
                    aria-label="Clear suggestion"
                    title="Clear suggestion (Esc)"
                    className="absolute right-1 top-1 flex size-8 items-center justify-center rounded-full text-ink-subtle transition-colors duration-[140ms] hover:bg-wash hover:text-ink"
                  >
                    <XMarkIcon className="size-4" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center">
                {/* One primary circle, two jobs: with something to send it is Send, otherwise it starts a voice
                  session where there is one. Distinct keys, so the two are never one node whose handlers swap under
                  a finger mid-tap. */}
                {voiceInstead && voice ? (
                  <button
                    key="composer-voice"
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onPointerDown={() => sendGesture.current.voicePointerDown()}
                    onClick={(e) => {
                      // The click that trails a pointer send lands here once the cleared draft turns Send into voice.
                      if (sendGesture.current.voiceClickIsTail(performance.now(), e)) {
                        e.preventDefault();
                        return;
                      }
                      voice.start();
                    }}
                    disabled={Boolean(voice.blocked) || voice.active}
                    aria-label={voice.label}
                    title={voice.blocked ?? voice.label}
                    className={COMPOSER_SEND_BUTTON}
                  >
                    {/* Four bars, the shape every live-voice control uses. */}
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={2.1}
                      strokeLinecap="round"
                      className="h-[22px] w-[22px]"
                      aria-hidden="true"
                    >
                      <path d="M4 9.5v5M9 5.5v13M15 7.5v9M20 10.5v3" />
                    </svg>
                  </button>
                ) : (
                  <button
                    key="composer-send"
                    type="submit"
                    aria-label={sendName}
                    title={sendTitle}
                    onPointerDown={onSendPointerDown}
                    onClick={onSendClick}
                    className={COMPOSER_SEND_BUTTON}
                    disabled={sendDisabled}
                  >
                    <PaperAirplaneIcon className="size-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </ComposerRegion>
      {/* Phone form: everything the one-row input has no room for, as tiles and full-width fields. */}
      <ComposerOptionsSheet open={phone && sheetOpen} onClose={closeSheet} returnFocusRef={optionsButtonRef}>
        <div id={sheetId} className="grid grid-cols-3 gap-2">
          <ComposerSheetTile
            label="Attach"
            onClick={() => {
              closeSheet();
              pickFiles();
            }}
          >
            <PaperClipIcon className="size-5" aria-hidden="true" />
          </ComposerSheetTile>
          {slashCommands.length > 0 ? (
            // The same door as typing "/": the menu opens over the field.
            <ComposerSheetTile
              label="Commands"
              ariaLabel="Run a command"
              onClick={() => {
                closeSheet();
                if (!text.trim()) slash.open();
                requestComposerFocus();
                inputRef.current?.focus();
              }}
            >
              <CommandLineIcon className="size-5" aria-hidden="true" />
            </ComposerSheetTile>
          ) : null}
        </div>
        {slots.tools ? <ComposerSheetGroup label="Tools">{slots.tools("inline")}</ComposerSheetGroup> : null}
        {slots.model ? <ComposerSheetGroup label="Model">{slots.model("row")}</ComposerSheetGroup> : null}
        {slots.permission ? (
          <ComposerSheetGroup label="Permissions">{slots.permission("field")}</ComposerSheetGroup>
        ) : null}
        {slots.folder ? (
          <ComposerSheetGroup label="Working folder">{slots.folder("field")}</ComposerSheetGroup>
        ) : null}
      </ComposerOptionsSheet>
    </form>
  );
}

/** "Drop documents here": v1's tinted full-sheet overlay while a file is dragged over the page. */
function DropOverlay({ anchor }: { anchor: React.RefObject<HTMLElement | null> }) {
  const sheet = anchor.current?.closest("main");
  const rect = sheet?.getBoundingClientRect();
  return createPortal(
    <div
      className="pointer-events-none fixed z-20 flex items-center justify-center rounded-lg bg-[color-mix(in_oklab,var(--color-splash)_8%,var(--color-sheet))] ring-2 ring-inset ring-splash"
      style={
        rect
          ? { top: rect.top + 8, left: rect.left + 8, width: rect.width - 16, height: rect.height - 16 }
          : { inset: 8 }
      }
    >
      <div className="px-6 py-6 text-center">
        <p className="font-display text-h3 font-semibold text-ink">Drop documents here</p>
        <p className="mt-1 text-ui text-ink-muted">
          attached to your next message, and the harness opens the files itself
        </p>
      </div>
    </div>,
    document.body,
  );
}
