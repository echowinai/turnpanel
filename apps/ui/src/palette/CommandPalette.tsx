import {
  ArrowRightIcon,
  BoltIcon,
  ChatBubbleLeftRightIcon,
  CommandLineIcon,
  DocumentIcon,
  MagnifyingGlassIcon,
  RectangleGroupIcon,
  SparklesIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import { Dialog } from "radix-ui";
import { useEffect, useId, useMemo, useState } from "react";
import { floatLayer } from "../design/button";
import { StatusDot } from "../design/status-dot";
import {
  createPaletteSearch,
  idleGroup,
  type PaletteGroup,
  type PaletteItem,
  type PaletteResult,
} from "./filter";
import type { FuzzyMatch } from "./fuzzy";

const GROUP_ICON: Record<PaletteGroup, typeof BoltIcon> = {
  Spaces: RectangleGroupIcon,
  Jobs: ChatBubbleLeftRightIcon,
  Apps: Squares2X2Icon,
  Files: DocumentIcon,
  Terminals: CommandLineIcon,
  Skills: SparklesIcon,
  Pages: ArrowRightIcon,
  Actions: BoltIcon,
};

/** The text with the characters that matched marked, so the person sees why a row is there. */
function Highlight({ text, match }: { text: string; match: FuzzyMatch | null }) {
  if (!match || match.ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of match.ranges) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <mark key={start} className="rounded-xs bg-splash/18 text-ink">
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly PaletteItem[];
  onSelect: (item: PaletteItem) => void;
  rank?: ReturnType<typeof createPaletteSearch>;
  /** Search includes message text. Go and space search use the local catalogue. */
  mode?: "search" | "go" | "spaces";
  /** Tells the owner what is typed, so it can ask the server too. */
  onQueryChange?: (query: string) => void;
  /** The owner is waiting on the server for job text matches. */
  searching?: boolean;
  onInputFocus?: () => void;
}

const PLACEHOLDER = {
  search: "Search items and conversations",
  go: "Go to an item or action",
  spaces: "Search spaces",
} as const;

/** Fuzzy navigation, with conversation message matches in Cmd/Ctrl+K. Enter opens the highlighted result. */
export function CommandPalette({
  open,
  onOpenChange,
  items,
  onSelect,
  rank,
  mode = "search",
  onQueryChange,
  searching,
  onInputFocus,
}: CommandPaletteProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal container={document.body}>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          className={`${floatLayer} prism-sheet fixed left-1/2 top-[12vh] z-50 flex max-h-[70vh] w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-lg p-2 max-sm:bottom-0 max-sm:left-0 max-sm:top-auto max-sm:w-full max-sm:translate-x-0 max-sm:rounded-b-none`}
        >
          <Dialog.Title className="sr-only">
            {mode === "spaces" ? "Search spaces" : mode === "go" ? "Go to" : "Search"}
          </Dialog.Title>
          <PaletteBody
            items={items}
            rank={rank}
            onSelect={onSelect}
            onQueryChange={onQueryChange}
            searching={searching}
            onInputFocus={onInputFocus}
            mode={mode}
            placeholder={PLACEHOLDER[mode]}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PaletteBody({
  items,
  rank,
  onSelect,
  onQueryChange,
  searching,
  mode,
  placeholder,
  onInputFocus,
}: {
  searching?: boolean;
  onInputFocus?: () => void;
  mode: "search" | "go" | "spaces";
  items: readonly PaletteItem[];
  onSelect: (item: PaletteItem) => void;
  onQueryChange?: (query: string) => void;
  placeholder: string;
  rank: CommandPaletteProps["rank"];
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string>();
  const listId = useId();
  const search = useMemo(() => rank ?? createPaletteSearch(items), [items, rank]);
  const found = useMemo(() => search(query), [search, query]);
  const results = found.map((r) => r.item);
  const groups = new Map<string | undefined, PaletteResult[]>();
  for (const result of found) {
    const group = query.trim() ? undefined : idleGroup(result.item.group);
    const groupResults = groups.get(group);
    if (groupResults) groupResults.push(result);
    else groups.set(group, [result]);
  }
  const resultIndex = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < results.length; i++) {
      const item = results[i];
      if (item) map.set(item.id, i);
    }
    return map;
  }, [results]);
  const current = active ? (resultIndex.get(active) ?? 0) : 0;
  const optionId = (item: PaletteItem) => `${listId}-${item.id}`;
  const currentId = results[current]?.id;
  // Keep the highlighted row in view while arrowing through a long list.
  useEffect(() => {
    if (currentId) document.getElementById(`${listId}-${currentId}`)?.scrollIntoView?.({ block: "nearest" });
  }, [currentId, listId]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(results[current + 1]?.id ?? currentId);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(results[current - 1]?.id ?? currentId);
    } else if (e.key === "Enter") {
      const item = results[current];
      if (item) {
        e.preventDefault();
        onSelect(item);
      }
    }
  };

  return (
    <>
      <div className="flex items-center gap-3 px-3">
        <MagnifyingGlassIcon aria-hidden="true" className="size-5 shrink-0 text-ink-subtle" />
        <input
          // biome-ignore lint/a11y/noAutofocus: the palette exists to be typed into
          autoFocus
          role="combobox"
          aria-label={placeholder}
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={results[current] ? optionId(results[current]) : undefined}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            onQueryChange?.(e.target.value);
            setActive(undefined);
          }}
          onFocus={onInputFocus}
          onKeyDown={onKeyDown}
          className="h-12 min-w-0 grow bg-transparent text-body text-ink outline-none placeholder:text-ink-subtle"
        />
        <kbd className="rounded-xs bg-well px-1 py-0.5 font-mono text-micro text-ink-subtle">ESC</kbd>
      </div>
      <div id={listId} role="listbox" aria-label="Results" className="mt-1 min-h-0 overflow-y-auto">
        {results.length === 0 ? (
          <p className="px-3 py-4 text-ui text-ink-muted">Nothing matches "{query}".</p>
        ) : (
          Array.from(groups, ([group, groupResults]) => {
            const rows = groupResults.map(({ item, label }) => (
              <div
                key={item.id}
                id={optionId(item)}
                role="option"
                tabIndex={-1}
                aria-selected={results[current]?.id === item.id}
                onClick={() => onSelect(item)}
                onKeyDown={(e) => e.key === "Enter" && onSelect(item)}
                onMouseEnter={() => {
                  const idx = resultIndex.get(item.id);
                  if (idx !== undefined && idx !== current) setActive(item.id);
                }}
                className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-sm border px-3 py-1.5 text-ui coarse:min-h-12 ${
                  results[current]?.id === item.id
                    ? "border-[color-mix(in_oklab,var(--color-sky)_36%,transparent)] bg-[linear-gradient(90deg,color-mix(in_oklab,var(--color-sky)_14%,transparent),color-mix(in_oklab,var(--color-indigo)_7%,transparent))]"
                    : "border-transparent"
                }`}
              >
                <span
                  aria-hidden="true"
                  className="flex size-8 shrink-0 items-center justify-center rounded-xs bg-well text-ink-muted [&>svg]:size-4"
                >
                  {(() => {
                    const Icon =
                      item.group === "Actions" && item.shortcut ? CommandLineIcon : GROUP_ICON[item.group];
                    return <Icon />;
                  })()}
                </span>
                <span className="min-w-0 grow">
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 shrink-0 truncate font-medium text-ink">
                      <Highlight text={item.label} match={label} />
                    </span>
                    {item.hint ? <span className="min-w-0 truncate text-ink-subtle">{item.hint}</span> : null}
                  </span>
                  {item.snippet ? (
                    <span className="mt-0.5 block truncate text-micro text-ink-muted">{item.snippet}</span>
                  ) : null}
                </span>
                {item.status ? (
                  <span
                    role="status"
                    className="ml-auto flex shrink-0 items-center gap-2 rounded-full bg-well px-2 py-1 font-mono text-micro text-ink-muted"
                  >
                    <StatusDot look={item.status.look} small />
                    {item.status.label}
                  </span>
                ) : null}
                {item.shortcut ? (
                  <kbd className="ml-auto rounded-xs bg-well px-2 font-mono text-micro text-ink-subtle">
                    {item.shortcut}
                  </kbd>
                ) : null}
              </div>
            ));
            return group ? (
              // biome-ignore lint/a11y/useSemanticElements: a listbox group is not a form fieldset
              <div key={group} role="group" aria-label={group}>
                <p aria-hidden="true" className="px-3 pb-1 pt-3 text-micro font-semibold text-ink-subtle">
                  {group}
                </p>
                {rows}
              </div>
            ) : (
              rows
            );
          })
        )}
        {searching ? (
          <p className="px-3 py-2 font-mono text-micro text-ink-muted">Searching job text</p>
        ) : null}
      </div>
      <div className="mt-1 flex items-center gap-4 rounded-sm bg-well px-3 py-2 font-mono text-micro text-ink-muted">
        <span>↑↓ navigate</span>
        <span>↵ open</span>
        <span className="ml-auto">
          {mode === "go" ? "go to" : mode === "search" ? "includes conversation messages" : "switch spaces"}
        </span>
      </div>
    </>
  );
}
