/** The folders a person chose lately in one space, newest first, kept in this browser (v1's recent folders). */
const MAX = 6;
const key = (spaceId: string) => `turnpanel.recent-folders.${spaceId}`;

const store = (): Storage | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export function readRecentFolders(spaceId: string): string[] {
  try {
    const parsed: unknown = JSON.parse(store()?.getItem(key(spaceId)) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((p): p is string => typeof p === "string").slice(0, MAX)
      : [];
  } catch {
    return [];
  }
}

export function rememberFolder(spaceId: string, path: string): string[] {
  const next = [path, ...readRecentFolders(spaceId).filter((p) => p !== path)].slice(0, MAX);
  try {
    store()?.setItem(key(spaceId), JSON.stringify(next));
  } catch {
    // Remembering is a convenience; the choice itself already took effect.
  }
  return next;
}
