import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useEffect,
  useSyncExternalStore,
} from "react";
import { isLowSpecDevice } from "../design/device";

/**
 * Apps kept warm (apps.md §2, "Kept warm"). An app the person has opened stays mounted, hidden, when they go
 * elsewhere, so coming back finds it as they left it: form input, scroll and in-memory state. Each one is a running
 * page, so how many stay warm is bounded: at most `WARM_APP_LIMIT` across the main area and the right column, the
 * least recently used hidden one going first, and any left hidden for `WARM_IDLE_MS` goes too. A shown app is never
 * let go.
 *
 * A place that keeps apps warm (the space's main area, the right column) names each by a key and holds it while it
 * is mounted; several holders of one key (the column drawn twice, once for a phone's drawer) share one entry.
 */

export const WARM_APP_LIMIT = 5;
export const WARM_IDLE_MS = 30 * 60_000;

export interface WarmEntry {
  /** When it was last shown, or when it was hidden. */
  lastUsed: number;
  /** How many holders show it now. */
  shown: number;
  holders: number;
}

/**
 * The keys to let go: hidden ones idle past `idleMs`, then the least recently used hidden ones until no more than
 * `limit` are left. Shown ones always stay, even past the limit.
 */
export function evictions(
  entries: ReadonlyMap<string, WarmEntry>,
  now: number,
  limit = WARM_APP_LIMIT,
  idleMs = WARM_IDLE_MS,
): string[] {
  const out: string[] = [];
  const hidden = [...entries].filter(([, e]) => e.shown === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  let left = entries.size;
  for (const [key, e] of hidden) {
    if (now - e.lastUsed >= idleMs || left > limit) {
      out.push(key);
      left--;
    }
  }
  return out;
}

export class WarmApps {
  private readonly entries = new Map<string, WarmEntry>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private version = 0;

  constructor(
    private readonly limit = WARM_APP_LIMIT,
    private readonly idleMs = WARM_IDLE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether `key` is still warm (held and not let go). */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** The keys warm now, for a test or a debugging look. */
  keys(): string[] {
    return [...this.entries.keys()];
  }

  /** A holder starts keeping `key`, shown or hidden. Returns the matching `release`. */
  hold(key: string, shown: boolean): () => void {
    const e = this.entries.get(key) ?? { lastUsed: this.now(), shown: 0, holders: 0 };
    e.holders++;
    if (shown) e.shown++;
    e.lastUsed = this.now();
    this.entries.set(key, e);
    this.settle();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const current = this.entries.get(key);
      if (current !== e) return;
      e.holders--;
      if (shown) e.shown--;
      e.lastUsed = this.now();
      if (e.holders <= 0) this.entries.delete(key);
      this.settle();
    };
  }

  /** A version that changes whenever the set of warm keys does (useSyncExternalStore's snapshot). */
  snapshot = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private settle(): void {
    for (const key of evictions(this.entries, this.now(), this.limit, this.idleMs)) this.entries.delete(key);
    this.version++;
    for (const l of [...this.listeners]) l();
    this.arm();
  }

  /** Wakes when the next hidden entry would pass the idle time. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    let first = Number.POSITIVE_INFINITY;
    for (const e of this.entries.values()) if (e.shown === 0) first = Math.min(first, e.lastUsed);
    if (!Number.isFinite(first)) return;
    this.timer = setTimeout(() => this.settle(), Math.max(1_000, first + this.idleMs - this.now()));
  }
}

const LOW_SPEC_WARM_APP_LIMIT = 2;
const LOW_SPEC_WARM_IDLE_MS = 10 * 60_000;

/** The window's one record of warm apps. Constrained devices keep fewer hidden iframes in RAM. */
export const warmApps = isLowSpecDevice()
  ? new WarmApps(LOW_SPEC_WARM_APP_LIMIT, LOW_SPEC_WARM_IDLE_MS)
  : new WarmApps();

/**
 * Keeps `key` warm from the calling component while it is mounted (and `key` is set), as shown or hidden, and
 * answers whether it is still warm: false once it has been let go, so the caller unmounts it.
 */
export function useWarm(key: string | null, shown: boolean, store: WarmApps = warmApps): boolean {
  useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useEffect(() => (key ? store.hold(key, shown) : undefined), [store, key, shown]);
  return key ? store.has(key) : false;
}

// Whether what is inside can be seen. A place that hides an app it keeps warm (the main area's background pages, a
// right-column page out of view, a drawer that is shut) says so here; `AppFrame` tells the app (`tp:visibility`).
const Visible = createContext(true);

/** Marks what is inside as out of sight when `visible` is false. Nested ones combine: hidden anywhere is hidden. */
export function AppVisibility({ visible, children }: { visible: boolean; children: ReactNode }) {
  const outer = useContext(Visible);
  return createElement(Visible.Provider, { value: outer && visible }, children);
}

/** Whether the app here can be seen. */
export const useAppVisible = (): boolean => useContext(Visible);

// The person asked to reload an app ("Reload" in its menu): every open copy of it opens again.
const reloads = new Map<string, number>();
const reloadListeners = new Set<() => void>();
const reloadKey = (spaceId: string, appId: string) => `${spaceId}/${appId}`;

export function reloadApp(spaceId: string, appId: string): void {
  const key = reloadKey(spaceId, appId);
  reloads.set(key, (reloads.get(key) ?? 0) + 1);
  for (const l of [...reloadListeners]) l();
}

/** How many times the person has asked to reload this app; a change means open it again. */
export function useAppReloads(spaceId: string, appId: string): number {
  const key = reloadKey(spaceId, appId);
  return useSyncExternalStore(
    (listener) => {
      reloadListeners.add(listener);
      return () => reloadListeners.delete(listener);
    },
    () => reloads.get(key) ?? 0,
    () => 0,
  );
}
