import type { terminalTools } from "@turnpanel/api";
import { useSyncExternalStore } from "react";
import type { ApiClient } from "../api/client";
import type { StreamClient } from "../api/stream";
import { TerminalSession } from "./session";
import { onThemeChange } from "./theme";

const storeKey = (spaceId: string) => `turnpanel.terminal.tabs.${spaceId}`;

interface Saved {
  tabs: { terminalId: string; name: string | null }[];
  active: string | null;
}

function readSaved(spaceId: string): Saved {
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(storeKey(spaceId)) ?? "null");
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as Saved).tabs))
      return { tabs: [], active: null };
    const tabs = (raw as Saved).tabs.filter(
      (t): t is Saved["tabs"][number] => typeof t?.terminalId === "string",
    );
    const active = (raw as Saved).active;
    return { tabs, active: typeof active === "string" ? active : null };
  } catch {
    return { tabs: [], active: null };
  }
}

/**
 * One space's terminal tabs (screens.md section 2, Terminal), shared by the Terminal page and the quick terminal.
 * The open terminal ids are kept in sessionStorage, so a reload attaches to the ones the server still runs.
 */
export class SpaceTerminals {
  tabs: TerminalSession[] = [];
  activeKey: string | null = null;
  /** "restoring" while it asks the server which saved terminals still run. */
  phase: "idle" | "restoring" | "ready" = "idle";
  version = 0;
  private listeners = new Set<() => void>();

  constructor(
    readonly spaceId: string,
    private readonly api: ApiClient,
    private readonly stream: StreamClient,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private changed = () => {
    this.version++;
    for (const l of this.listeners) l();
  };

  private save(): void {
    const saved: Saved = {
      tabs: this.tabs
        .filter((t) => t.terminalId)
        .map((t) => ({ terminalId: t.terminalId as string, name: t.name })),
      active: this.active?.terminalId ?? null,
    };
    try {
      window.sessionStorage.setItem(storeKey(this.spaceId), JSON.stringify(saved));
    } catch {
      // Not remembered across a reload; the tabs still work.
    }
  }

  get active(): TerminalSession | undefined {
    return this.tabs.find((t) => t.key === this.activeKey) ?? this.tabs[0];
  }

  private session(existing?: terminalTools.TerminalSummary, name?: string | null) {
    return new TerminalSession(
      {
        api: this.api,
        stream: this.stream,
        spaceId: this.spaceId,
        onChange: this.changed,
        onRestarted: () => {
          this.save();
          this.changed();
        },
      },
      { existing, name },
    );
  }

  /**
   * Re-attaches to the saved terminals the server still runs and forgets the rest. With `openFirst`, a space
   * with none left gets a fresh one, so opening the page or the drawer lands on a prompt.
   */
  async restore(openFirst: boolean): Promise<void> {
    if (this.phase !== "idle") return;
    const saved = readSaved(this.spaceId);
    if (saved.tabs.length > 0) {
      this.phase = "restoring";
      this.changed();
      try {
        const listed = await this.api.callTool("terminal.list", {}, { space: this.spaceId });
        const alive = new Map(listed.items.filter((t) => t.running).map((t) => [t.terminalId, t]));
        for (const s of saved.tabs) {
          const found = alive.get(s.terminalId);
          if (found) this.tabs.push(this.session(found, s.name));
        }
        const active = this.tabs.find((t) => t.terminalId === saved.active);
        this.activeKey = (active ?? this.tabs[0])?.key ?? null;
      } catch {
        // The list couldn't be read: start clean rather than attach blindly.
      }
    }
    this.phase = "ready";
    if (openFirst && this.tabs.length === 0) this.open();
    this.save();
    this.changed();
  }

  /** A new tab with a new shell, shown at once. */
  open(): TerminalSession {
    const tab = this.session();
    this.tabs.push(tab);
    this.activeKey = tab.key;
    this.changed();
    return tab;
  }

  attach(existing: terminalTools.TerminalSummary): void {
    const found = this.tabs.find((t) => t.terminalId === existing.terminalId);
    if (found) this.select(found.key);
    else {
      const tab = this.session(existing);
      this.tabs.push(tab);
      this.activeKey = tab.key;
      this.save();
      this.changed();
    }
  }

  select(key: string): void {
    if (!this.tabs.some((t) => t.key === key)) return;
    this.activeKey = key;
    this.save();
    this.changed();
  }

  /** Ctrl+Tab and Ctrl+Shift+Tab, wrapping at either end. */
  step(delta: 1 | -1): void {
    const n = this.tabs.length;
    if (n < 2) return;
    const at = this.tabs.findIndex((t) => t.key === this.active?.key);
    this.select((this.tabs[(at + delta + n) % n] as TerminalSession).key);
  }

  close(key: string): void {
    const at = this.tabs.findIndex((t) => t.key === key);
    if (at < 0) return;
    const [tab] = this.tabs.splice(at, 1);
    tab?.dispose();
    if (this.activeKey === key) this.activeKey = (this.tabs[at] ?? this.tabs[at - 1])?.key ?? null;
    this.save();
    this.changed();
  }

  rename(key: string, name: string): void {
    const tab = this.tabs.find((t) => t.key === key);
    if (!tab) return;
    tab.name = name.trim() || null;
    this.save();
    this.changed();
  }

  /** Drag to reorder: `key` lands where `before` is, or last. */
  move(key: string, before: string | null): void {
    const tab = this.tabs.find((t) => t.key === key);
    if (!tab || key === before) return;
    const rest = this.tabs.filter((t) => t.key !== key);
    const at = before ? rest.findIndex((t) => t.key === before) : -1;
    rest.splice(at < 0 ? rest.length : at, 0, tab);
    this.tabs = rest;
    this.save();
    this.changed();
  }

  retheme(): void {
    for (const t of this.tabs) t.retheme();
  }

  dispose(): void {
    for (const t of this.tabs) t.dispose();
    this.tabs = [];
  }
}

const bySpace = new Map<string, SpaceTerminals>();
let stopTheme: (() => void) | null = null;

/** The tabs for a space, made the first time a surface asks. They live for the page's lifetime. */
export function terminalsFor(spaceId: string, api: ApiClient, stream: StreamClient): SpaceTerminals {
  let found = bySpace.get(spaceId);
  if (!found) {
    found = new SpaceTerminals(spaceId, api, stream);
    bySpace.set(spaceId, found);
  }
  if (!stopTheme)
    stopTheme = onThemeChange(() => {
      for (const s of bySpace.values()) s.retheme();
    });
  return found;
}

/** Re-renders when the tabs change. */
export function useTerminalTabs(tabs: SpaceTerminals | null): number {
  return useSyncExternalStore(
    tabs ? tabs.subscribe : noop,
    () => tabs?.version ?? 0,
    () => 0,
  );
}
const noop = () => () => {};

/** Tests start each case with no tabs and nothing remembered. */
export function resetTerminals(): void {
  for (const s of bySpace.values()) s.dispose();
  bySpace.clear();
  stopTheme?.();
  stopTheme = null;
}

export { DRAWER_DEFAULT, DRAWER_MIN, drawerControl, useDrawer } from "./drawer";
