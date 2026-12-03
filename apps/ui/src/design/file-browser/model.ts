import { useCallback, useEffect, useRef, useState } from "react";

/** One row of a folder as the browser shows it. The Files page and the folder picker both map their data to this. */
export interface BrowserEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink";
  size?: number;
  modifiedAt?: string | null;
  /** Picker only: false when this folder can be opened but not chosen. */
  choosable?: boolean;
  /** Picker only: why it can't be chosen, as a clause. */
  notChoosable?: string;
  /** Picker only: what choosing it would expose. */
  warning?: string;
}

export type FileCategory =
  | "folder"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "code"
  | "archive"
  | "text"
  | "link"
  | "other";

const BY_EXTENSION: [FileCategory, RegExp][] = [
  ["image", /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|heic)$/i],
  ["video", /\.(mp4|m4v|mov|webm|ogv|mkv|avi)$/i],
  ["audio", /\.(mp3|m4a|wav|ogg|flac|aac)$/i],
  ["pdf", /\.pdf$/i],
  ["archive", /\.(zip|tar|tgz|gz|bz2|xz|7z|rar|zst)$/i],
  [
    "code",
    /\.(jsx?|tsx?|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|css|scss|html?|vue|svelte|json|ya?ml|toml|xml|lua|dart)$/i,
  ],
  ["text", /\.(txt|md|markdown|csv|tsv|log|rtf|ini|conf|env)$/i],
];

export function categoryOf(entry: Pick<BrowserEntry, "name" | "kind">): FileCategory {
  if (entry.kind === "dir") return "folder";
  if (entry.kind === "symlink") return "link";
  return BY_EXTENSION.find(([, pattern]) => pattern.test(entry.name))?.[0] ?? "other";
}

export const CATEGORY_LABEL: Record<FileCategory, string> = {
  folder: "Folder",
  image: "Image",
  video: "Video",
  audio: "Audio",
  pdf: "PDF",
  code: "Code",
  archive: "Archive",
  text: "Text",
  link: "Link",
  other: "File",
};

export type SortKey = "name" | "size" | "modified" | "kind";
export interface Sort {
  key: SortKey;
  dir: "asc" | "desc";
}

const byName = (a: BrowserEntry, b: BrowserEntry) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

/** Folders first, then the chosen column; ties fall back to the name. */
export function sortEntries(entries: readonly BrowserEntry[], sort: Sort): BrowserEntry[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  const isDir = (e: BrowserEntry) => (e.kind === "dir" ? 0 : 1);
  const value = (a: BrowserEntry, b: BrowserEntry): number => {
    if (sort.key === "size") return (a.size ?? 0) - (b.size ?? 0);
    if (sort.key === "modified") return Date.parse(a.modifiedAt ?? "") - Date.parse(b.modifiedAt ?? "") || 0;
    if (sort.key === "kind")
      return CATEGORY_LABEL[categoryOf(a)].localeCompare(CATEGORY_LABEL[categoryOf(b)]);
    return byName(a, b);
  };
  return [...entries].sort((a, b) => isDir(a) - isDir(b) || sign * value(a, b) || byName(a, b));
}

export function filterEntries(entries: readonly BrowserEntry[], filter: string): BrowserEntry[] {
  const needle = filter.trim().toLowerCase();
  return needle ? entries.filter((e) => e.name.toLowerCase().includes(needle)) : [...entries];
}

export type ViewMode = "grid" | "list";

const VIEW_KEY = (surface: string) => `turnpanel.fileBrowser.view.${surface}`;

/** The grid or list choice, remembered per surface in this browser (the default when storage is blocked). */
export function useViewMode(
  surface: string,
  fallback: ViewMode = "grid",
): [ViewMode, (next: ViewMode) => void] {
  const [mode, setMode] = useState<ViewMode>(() => {
    try {
      const saved = window.localStorage.getItem(VIEW_KEY(surface));
      return saved === "grid" || saved === "list" ? saved : fallback;
    } catch {
      return fallback;
    }
  });
  const choose = useCallback(
    (next: ViewMode) => {
      setMode(next);
      try {
        window.localStorage.setItem(VIEW_KEY(surface), next);
      } catch {
        // Storage is blocked; the choice lasts until the page closes.
      }
    },
    [surface],
  );
  return [mode, choose];
}

/**
 * The folders visited in this session, for Back and Forward. `current` is where the browser is now (undefined
 * until it is known); going somewhere new drops what was ahead. `navigate` takes the browser to a folder.
 */
export function useFolderHistory(current: string | undefined, navigate: (path: string) => void) {
  const trail = useRef<{ stack: string[]; at: number }>({ stack: [], at: -1 });
  const [, render] = useState(0);
  useEffect(() => {
    const t = trail.current;
    if (current === undefined || t.stack[t.at] === current) return;
    t.stack = [...t.stack.slice(0, t.at + 1), current];
    t.at = t.stack.length - 1;
    render((n) => n + 1);
  }, [current]);
  const step = (by: -1 | 1) => {
    const t = trail.current;
    const to = t.stack[t.at + by];
    if (to === undefined) return;
    t.at += by;
    render((n) => n + 1);
    navigate(to);
  };
  return {
    canBack: trail.current.at > 0,
    canForward: trail.current.at < trail.current.stack.length - 1,
    back: () => step(-1),
    forward: () => step(1),
  };
}
export type FolderHistory = ReturnType<typeof useFolderHistory>;
