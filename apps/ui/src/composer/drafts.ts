/**
 * Per-job composer drafts (v1's composer-drafts, kept to what a job's composer holds here).
 *
 * The composer stays mounted while a person moves between jobs, so unfinished text and compact pastes live
 * here keyed by job (or by space for the new job page) rather than in one shared textarea. Memory is the
 * source of truth for the session so a switch never waits on a write; localStorage is the copy that survives
 * a reload. Attached files are kept in session memory only, never in localStorage, together with the upload
 * each one already has, so a composer that comes back (after a request took its place, or a trip to another
 * job) shows the same files without sending them up again.
 */
import type { Attachment } from "../jobs/limits";
import type { ComposerPaste } from "./pastes";

export const COMPOSER_DRAFTS_STORAGE_KEY = "turnpanel.drafts.composer";
const VERSION = 1;
/** Debounce for the localStorage write. Memory updates are synchronous. */
export const COMPOSER_DRAFT_WRITE_DEBOUNCE_MS = 300;
/** A draft untouched for this long (90 days) is dropped. */
export const COMPOSER_DRAFT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
/** Cap so a leaked map cannot grow without bound; the oldest go first. */
export const COMPOSER_DRAFT_MAX_COUNT = 200;

export interface ComposerDraft {
  text: string;
  pastes: ComposerPaste[];
  /** Caret to restore after a switch, when the field was focused. */
  selectionStart?: number;
  selectionEnd?: number;
  updatedAt: number;
}

type DraftMap = Record<string, ComposerDraft>;

/** The key for a job's composer, and for the new job page of a space. */
export const jobDraftKey = (jobId: string): string => `job:${jobId}`;
export const newJobDraftKey = (spaceId: string): string => `new:${spaceId}`;

export const isComposerDraftEmpty = (
  draft: Pick<ComposerDraft, "text" | "pastes"> | null | undefined,
): boolean => !draft || (draft.text.length === 0 && draft.pastes.length === 0);

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function parseDraft(raw: unknown): ComposerDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const text = typeof v.text === "string" ? v.text : "";
  const pastes = Array.isArray(v.pastes)
    ? v.pastes.flatMap((p): ComposerPaste[] => {
        if (!p || typeof p !== "object") return [];
        const q = p as Record<string, unknown>;
        if (typeof q.id !== "string" || !q.id || typeof q.text !== "string") return [];
        return [
          {
            id: q.id,
            text: q.text,
            labelIndex: finite(q.labelIndex) ? Math.max(1, Math.floor(q.labelIndex)) : 1,
            createdAt: finite(q.createdAt) ? q.createdAt : 0,
          },
        ];
      })
    : [];
  const clamp = (n: unknown) => (finite(n) ? Math.max(0, Math.min(Math.floor(n), text.length)) : undefined);
  const draft: ComposerDraft = { text, pastes, updatedAt: finite(v.updatedAt) ? v.updatedAt : 0 };
  const start = clamp(v.selectionStart);
  const end = clamp(v.selectionEnd);
  if (start !== undefined) draft.selectionStart = start;
  if (end !== undefined) draft.selectionEnd = end;
  return draft;
}

/** A file attached in a composer and not yet sent, with the upload it already has. */
export interface DraftFile {
  file: File;
  /** Its upload, on its way or done; absent when none is running (not started, or it failed). */
  upload?: Promise<Attachment> | undefined;
  /** Stops the upload still on its way, for a file removed after its composer came back. */
  controller?: AbortController | undefined;
  /** Why its last upload failed, so it comes back with Retry rather than going up again by itself. */
  error?: string | undefined;
  /** It was up when its composer went away. */
  ready?: boolean | undefined;
}

const attachedFiles = new Map<string, DraftFile[]>();
const fileListeners = new Map<string, Set<(files: DraftFile[]) => void>>();
export const readDraftFiles = (key: string): DraftFile[] => attachedFiles.get(key) ?? [];
export function writeDraftFiles(key: string, files: DraftFile[]): void {
  if (files.length) attachedFiles.set(key, files);
  else if (!attachedFiles.delete(key)) return;
  notify();
}
/**
 * Files picked for a composer that has gone away since (the file dialog was open when a request took its place).
 * The composer showing this draft now takes them; with none showing, they wait in the draft for the next one.
 */
export function handDraftFiles(key: string, files: DraftFile[]): void {
  if (files.length === 0) return;
  const listeners = fileListeners.get(key);
  if (listeners && listeners.size > 0) {
    for (const listener of listeners) listener(files);
    return;
  }
  writeDraftFiles(key, [...readDraftFiles(key), ...files]);
}
/** The composer showing a draft takes the files handed to it (`handDraftFiles`). */
export function onDraftFiles(key: string, listener: (files: DraftFile[]) => void): () => void {
  let listeners = fileListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    fileListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) fileListeners.delete(key);
  };
}

const draftListeners = new Set<() => void>();
let notifyQueued = false;
/**
 * Tells whoever watches the drafts (the sidebar's draft row) that one changed. Deferred, because drafts are written
 * during render (a seeded prompt) and in effects, where another component's update must not run synchronously.
 */
function notify(): void {
  if (notifyQueued || draftListeners.size === 0) return;
  notifyQueued = true;
  queueMicrotask(() => {
    notifyQueued = false;
    for (const l of draftListeners) l();
  });
}

/** Calls `listener` after any draft's text, pastes or files change. */
export function subscribeComposerDrafts(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => draftListeners.delete(listener);
}

/** Whether a draft holds anything unsent: text, pastes or attached files. */
export const hasComposerDraft = (key: string): boolean =>
  !isComposerDraftEmpty(hydrate()[key]) || (attachedFiles.get(key)?.length ?? 0) > 0;

let memory: DraftMap | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let clock: () => number = () => Date.now();

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function hydrate(): DraftMap {
  if (memory) return memory;
  memory = {};
  try {
    const raw = storage()?.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as { v?: number; drafts?: Record<string, unknown> }) : null;
    if (parsed?.v === VERSION && parsed.drafts) {
      for (const [key, entry] of Object.entries(parsed.drafts)) {
        const draft = parseDraft(entry);
        if (draft && !isComposerDraftEmpty(draft)) memory[key] = draft;
      }
    }
  } catch {
    memory = {};
  }
  return memory;
}

function persist(): void {
  const drafts = hydrate();
  const now = clock();
  for (const [key, d] of Object.entries(drafts)) {
    if (d.updatedAt > 0 && now - d.updatedAt > COMPOSER_DRAFT_MAX_AGE_MS) delete drafts[key];
  }
  const rest = Object.entries(drafts).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  for (const [key] of rest.slice(0, Math.max(0, rest.length - COMPOSER_DRAFT_MAX_COUNT))) delete drafts[key];
  try {
    const store = storage();
    if (!store) return;
    if (Object.keys(drafts).length === 0) store.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    else store.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({ v: VERSION, drafts }));
  } catch {
    // Private mode or a full disk: the drafts still live in memory.
  }
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    persist();
  }, COMPOSER_DRAFT_WRITE_DEBOUNCE_MS);
}

/** Writes any pending draft at once (before the page goes away). */
export function flushComposerDrafts(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  persist();
}

export function readComposerDraft(key: string): ComposerDraft {
  const d = hydrate()[key];
  return d ? { ...d, pastes: [...d.pastes] } : { text: "", pastes: [], updatedAt: 0 };
}

/** Remembers a draft. An empty one removes the entry, so a cleared composer leaves nothing behind. */
export function writeComposerDraft(
  key: string,
  draft: Omit<ComposerDraft, "updatedAt"> & { updatedAt?: number },
): void {
  const drafts = hydrate();
  if (isComposerDraftEmpty(draft)) {
    if (!(key in drafts)) return;
    delete drafts[key];
  } else {
    drafts[key] = { ...draft, pastes: [...draft.pastes], updatedAt: draft.updatedAt ?? clock() };
  }
  schedule();
  notify();
}

export function clearComposerDraft(key: string): void {
  const hadFiles = attachedFiles.delete(key);
  const drafts = hydrate();
  if (!(key in drafts)) {
    if (hadFiles) notify();
    return;
  }
  delete drafts[key];
  schedule();
  notify();
}

/** Forgets every draft and attached file, in memory and in this browser: on sign-out (identity.md section 4). */
export function forgetComposerDrafts(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  memory = null;
  attachedFiles.clear();
  notify();
  try {
    storage()?.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** Test seam: forget what is in memory so the next read comes from storage, and pin the clock. */
export function resetComposerDraftsForTests(now?: () => number): void {
  if (timer) clearTimeout(timer);
  timer = null;
  memory = null;
  attachedFiles.clear();
  clock = now ?? (() => Date.now());
}
