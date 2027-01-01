import { ClockIcon, MagnifyingGlassIcon } from "@heroicons/react/24/outline";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { field } from "./button";
import { EMOJI_GROUPS, type EmojiEntry } from "./emoji-data";
import { searchEmoji } from "./emoji-search";
import { SKIN_TONES, type SkinToneId, supportsSkinTone, withSkinTone } from "./emoji-text";

/**
 * The in-app emoji picker (v1's EmojiPicker, with recents and arrow-key movement added). The whole standard
 * set is 1,900+ glyphs, so only one group renders at a time, or all search hits.
 */

const RECENT_KEY = "turnpanel.ui.recent-emoji";
const TONE_KEY = "turnpanel.ui.emoji-skin-tone";
const RECENT_MAX = 24;
const RECENT_ID = "recent";

const NAMES = new Map<string, string>(
  EMOJI_GROUPS.flatMap((g) => g.emojis.map((e) => [e[0], e[1]] as const)),
);

/** The name of an emoji as listed, or of its default-tone form when it carries a skin tone. */
const nameOf = (char: string): string => NAMES.get(char) ?? NAMES.get(withSkinTone(char, "")) ?? char;

export function readSkinTone(): SkinToneId {
  try {
    const raw = window.localStorage.getItem(TONE_KEY);
    return SKIN_TONES.find((t) => t.id === raw)?.id ?? "default";
  } catch {
    return "default";
  }
}

function rememberSkinTone(id: SkinToneId): void {
  try {
    window.localStorage.setItem(TONE_KEY, id);
  } catch {
    // Not remembered; the choice still applies while the picker is open.
  }
}

export function readRecentEmoji(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
    return Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

function rememberEmoji(char: string): void {
  try {
    const next = [char, ...readRecentEmoji().filter((c) => c !== char)].slice(0, RECENT_MAX);
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Not remembered; the pick itself still works.
  }
}

const tab = (active: boolean) =>
  `h-8 w-8 rounded-sm text-[15px] leading-none transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${
    active ? "bg-splash/12" : "hover:bg-wash"
  }`;

export function EmojiPicker({
  value,
  onSelect,
  ariaLabel = "Emoji picker",
}: {
  /** The current emoji, highlighted in the grid. */
  value: string;
  onSelect: (emoji: string) => void;
  ariaLabel?: string;
}) {
  const [query, setQuery] = useState("");
  const [recent, setRecent] = useState(readRecentEmoji);
  const [toneId, setToneId] = useState(readSkinTone);
  const modifier = SKIN_TONES.find((t) => t.id === toneId)?.modifier ?? "";
  const [groupId, setGroupId] = useState(() =>
    readRecentEmoji().length > 0 ? RECENT_ID : (EMOJI_GROUPS[0]?.id ?? ""),
  );
  const grid = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);

  const trimmed = query.trim().toLowerCase();
  const results = useMemo(() => {
    if (!trimmed) {
      if (groupId === RECENT_ID && recent.length > 0)
        return { emojis: recent.map((c): EmojiEntry => [c, nameOf(c)]), toned: false };
      const group = EMOJI_GROUPS.find((g) => g.id === groupId) ?? EMOJI_GROUPS[0];
      return { emojis: group?.emojis ?? [], toned: true };
    }
    return { emojis: searchEmoji(trimmed), toned: true };
  }, [trimmed, groupId, recent]);

  const shown = ([char, name]: EmojiEntry): string =>
    results.toned ? withSkinTone(char, modifier, name) : char;

  const pick = (char: string) => {
    rememberEmoji(char);
    setRecent(readRecentEmoji());
    onSelect(char);
  };

  const cells = () =>
    Array.from(grid.current?.querySelectorAll<HTMLButtonElement>("button[data-emoji]") ?? []);
  const moveFocus = (e: KeyboardEvent<HTMLFieldSetElement>) => {
    const all = cells();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    let to = at;
    if (e.key === "ArrowRight") to = Math.min(all.length - 1, at + 1);
    else if (e.key === "ArrowLeft") {
      if (at === 0) {
        searchBox.current?.focus();
        e.preventDefault();
        return;
      }
      to = at - 1;
    } else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = all.length - 1;
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const here = all[at] as HTMLButtonElement;
      const dir = e.key === "ArrowDown" ? 1 : -1;
      // The wrapped grid's column count is how many cells share the first row.
      const cols = all.filter((c) => c.offsetTop === (all[0] as HTMLButtonElement).offsetTop).length || 1;
      to = at + dir * cols;
      if (to < 0 || to >= all.length) to = at;
      if (to === at && dir === -1) {
        searchBox.current?.focus();
        e.preventDefault();
        return;
      }
      void here;
    } else return;
    e.preventDefault();
    all[to]?.focus();
  };

  return (
    <fieldset
      aria-label={ariaLabel}
      onKeyDown={moveFocus}
      className="m-0 flex min-w-0 flex-col gap-2 rounded-md border-0 bg-well p-3"
    >
      <div className="relative">
        <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-muted" />
        <input
          ref={searchBox}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              const first = results.emojis[0];
              if (first) pick(shown(first));
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              e.stopPropagation();
              cells()[0]?.focus();
            }
          }}
          placeholder="Search emoji"
          aria-label="Search emoji"
          className={`${field} !bg-sheet pl-9`}
        />
      </div>

      <div className="flex flex-wrap gap-1" role="tablist">
        {recent.length > 0 ? (
          <button
            type="button"
            role="tab"
            aria-selected={!trimmed && groupId === RECENT_ID}
            title="Recent"
            aria-label="Recent"
            onClick={() => {
              setQuery("");
              setGroupId(RECENT_ID);
            }}
            className={`${tab(!trimmed && groupId === RECENT_ID)} flex items-center justify-center`}
          >
            <ClockIcon className="size-4 text-ink-muted" aria-hidden="true" />
          </button>
        ) : null}
        {EMOJI_GROUPS.map((group) => {
          const active = !trimmed && group.id === groupId;
          return (
            <button
              key={group.id}
              type="button"
              role="tab"
              aria-selected={active}
              title={group.label}
              aria-label={group.label}
              onClick={() => {
                setQuery("");
                setGroupId(group.id);
              }}
              className={tab(active)}
            >
              {group.emojis[0]?.[0] ?? "•"}
            </button>
          );
        })}
      </div>

      {!trimmed || results.emojis.some(([char, name]) => supportsSkinTone(char, name)) ? (
        <div className="flex items-center gap-1">
          {SKIN_TONES.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-pressed={t.id === toneId}
              aria-label={`${t.label} skin tone`}
              title={`${t.label} skin tone`}
              onClick={() => {
                setToneId(t.id);
                rememberSkinTone(t.id);
              }}
              className={`h-7 w-7 rounded-sm text-[15px] leading-none transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${
                t.id === toneId ? "bg-splash/12" : "hover:bg-wash"
              }`}
            >
              {withSkinTone("\u{1F44B}", t.modifier)}
            </button>
          ))}
        </div>
      ) : null}
      <div ref={grid} className="h-[200px] overflow-y-auto">
        {results.emojis.length === 0 ? (
          <p className="px-1 py-2 text-micro text-ink-subtle">No emoji match &ldquo;{query.trim()}&rdquo;.</p>
        ) : (
          <div className="flex flex-wrap gap-1">
            {results.emojis.map((entry) => {
              const [, name] = entry;
              const char = shown(entry);
              return (
                <button
                  key={`${char}-${name}`}
                  type="button"
                  data-emoji=""
                  title={name}
                  aria-label={name}
                  onClick={() => pick(char)}
                  className={`h-9 w-9 rounded-sm text-[18px] leading-none transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${
                    value.trim() === char ? "bg-splash/12" : "hover:bg-wash"
                  }`}
                >
                  {char}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </fieldset>
  );
}
