import type { Job, JobEvent, JobHistoryTotals } from "@turnpanel/api";

/**
 * The threads opened lately, kept in this browser's IndexedDB so a reload or a new window shows them at once
 * (ticket #112). Per person, cleared on sign-out, and only what the job view already held: redacted events
 * (job-events.md section 5). Where IndexedDB is missing or refuses, nothing is kept and nothing breaks.
 */

export interface SavedThread {
  job: Job;
  pinned: JobEvent[];
  events: JobEvent[];
  from: number;
  to: number;
  older: boolean;
  earlier: JobHistoryTotals | null;
}

interface Row extends SavedThread {
  key: string;
  savedAt: number;
}

const DB = "turnpanel-threads";
const STORE = "threads";
/** At most this many threads are kept, and none holding more events than this. */
export const DISK_THREADS = 20;
export const DISK_EVENTS = 3000;

const keyOf = (personId: string, spaceId: string, jobId: string) => `${personId}:${spaceId}:${jobId}`;

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

let opened: Promise<IDBDatabase | null> | null = null;

function database(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  opened ??= new Promise<IDBDatabase | null>((resolve) => {
    try {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const store = r.result.createObjectStore(STORE, { keyPath: "key" });
        store.createIndex("savedAt", "savedAt");
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
      r.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opened;
}

export const threadDisk = {
  async load(personId: string, spaceId: string, jobId: string): Promise<SavedThread | null> {
    try {
      const db = await database();
      if (!db) return null;
      const row = (await request(
        db
          .transaction(STORE)
          .objectStore(STORE)
          .get(keyOf(personId, spaceId, jobId)),
      )) as Row | undefined;
      return row ?? null;
    } catch {
      return null;
    }
  },

  async save(personId: string, spaceId: string, jobId: string, thread: SavedThread): Promise<void> {
    if (thread.events.length + thread.pinned.length > DISK_EVENTS) return;
    try {
      const db = await database();
      if (!db) return;
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      store.put({ ...thread, key: keyOf(personId, spaceId, jobId), savedAt: Date.now() } satisfies Row);
      // The oldest beyond the limit go.
      const keys = (await request(store.index("savedAt").getAllKeys())) as string[];
      for (const key of keys.slice(0, Math.max(0, keys.length - DISK_THREADS))) store.delete(key);
    } catch {
      // A full or refused disk keeps nothing; the thread loads from the server as before.
    }
  },

  async forget(personId: string, spaceId: string, jobId: string): Promise<void> {
    try {
      const db = await database();
      db?.transaction(STORE, "readwrite")
        .objectStore(STORE)
        .delete(keyOf(personId, spaceId, jobId));
    } catch {
      // Nothing kept to forget.
    }
  },

  async clear(): Promise<void> {
    try {
      const db = await database();
      db?.transaction(STORE, "readwrite").objectStore(STORE).clear();
    } catch {
      // Nothing kept to clear.
    }
  },
};
