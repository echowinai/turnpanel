import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ImportAttention, ImportStepId } from "@turnpanel/api/tools/import";

/**
 * `<data>/migration/journal.json`: how far the import got, and the ids it made, so a crash resumes
 * at the unit it stopped in and a finished unit is never done twice. Written whole, then renamed,
 * after every unit of work.
 */

export interface StepRecord {
  status: "pending" | "running" | "done" | "failed" | "skipped";
  done: number;
  total: number;
  message: string | null;
}

/** What a start was given: the owner, and v1's folders when they were named by hand. */
export interface JournalInput {
  ownerEmail?: string;
  ownerName?: string;
  appData?: string;
  agentsRoot?: string;
}

export interface JournalData {
  version: 1;
  startedAt: string;
  finishedAt: string | null;
  input: JournalInput;
  steps: Partial<Record<ImportStepId, StepRecord>>;
  /** v1 key to v2 id, by kind: `people`, `spaces`, `jobs`, `apps`, `automations`, `models`... */
  ids: Record<string, Record<string, string>>;
  facts: Record<string, string | number | boolean | null>;
  attention: ImportAttention[];
  skipped: { what: string; reason: string }[];
  needsPassword: { personId: string; email: string; name: string; link: string | null }[];
  invitations: { email: string; token: string; expiresAt: string }[];
  moved: Record<string, number>;
  verification: {
    ok: boolean;
    checks: { name: string; expected: number; actual: number; ok: boolean }[];
    v1Untouched: boolean;
  } | null;
  verifiedAt: string | null;
  error: string | null;
}

export function emptyJournal(now: string, input: JournalData["input"]): JournalData {
  return {
    version: 1,
    startedAt: now,
    finishedAt: null,
    input,
    steps: {},
    ids: {},
    facts: {},
    attention: [],
    skipped: [],
    needsPassword: [],
    invitations: [],
    moved: {},
    verification: null,
    verifiedAt: null,
    error: null,
  };
}

export class Journal {
  data: JournalData;
  private constructor(
    private readonly file: string,
    data: JournalData,
  ) {
    this.data = data;
  }

  static path(dataDir: string): string {
    return join(dataDir, "migration", "journal.json");
  }

  static exists(dataDir: string): boolean {
    return existsSync(Journal.path(dataDir));
  }

  static open(dataDir: string, fresh: () => JournalData): Journal {
    const file = Journal.path(dataDir);
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as JournalData;
        if (parsed.version === 1) return new Journal(file, parsed);
      } catch {
        // A torn write can't happen (we rename), so this is a hand-edited file: start over, the steps are idempotent.
      }
    }
    const j = new Journal(file, fresh());
    j.save();
    return j;
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    // The report carries one-time invitation tokens, so the journal is for this user only.
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  id(kind: string, key: string): string | undefined {
    return this.data.ids[kind]?.[key];
  }

  setId(kind: string, key: string, value: string): void {
    const ids = this.data.ids[kind] ?? {};
    ids[key] = value;
    this.data.ids[kind] = ids;
    this.save();
  }

  count(kind: string): number {
    return Object.keys(this.data.ids[kind] ?? {}).length;
  }

  fact<T extends string | number | boolean | null>(key: string): T | undefined {
    return this.data.facts[key] as T | undefined;
  }

  setFact(key: string, value: string | number | boolean | null): void {
    this.data.facts[key] = value;
    this.save();
  }

  /** Adds an item once: the same title for the same space and kind is one line however often a step runs. */
  attend(item: ImportAttention): void {
    const same = this.data.attention.some(
      (a) => a.kind === item.kind && a.spaceId === item.spaceId && a.title === item.title,
    );
    if (!same) this.data.attention.push(item);
  }

  skip(what: string, reason: string): void {
    if (!this.data.skipped.some((s) => s.what === what)) this.data.skipped.push({ what, reason });
  }

  moved(kind: string, n: number): void {
    this.data.moved[kind] = n;
  }
}
