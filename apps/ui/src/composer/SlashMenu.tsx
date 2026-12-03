import { type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  needsArguments,
  recentSlash,
  rememberSlash,
  resolveSlash,
  type SlashCommand,
  type SlashSuggestion,
  slashArguments,
  slashMenu,
  slashMenuQuery,
  slashSuggestions,
  sourceLabel,
} from "./slash";

/** One row of the open list: a command while its name is typed, a value while its argument is. */
type Row =
  | { kind: "command"; id: string; group: string; command: SlashCommand }
  | { kind: "value"; id: string; command: SlashCommand; suggestion: SlashSuggestion };

export interface SlashMenuState {
  /** Handles a key while the list is open; true when it did, so the field does nothing else with it. */
  onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean;
  /**
   * Runs a TurnPanel command, or asks once before sending an unknown "/word" as text. True when the message was
   * handled here and isn't to be sent.
   */
  intercept(text: string): Promise<boolean>;
  /** The field's combobox attributes. */
  inputProps: {
    role: "combobox" | undefined;
    "aria-expanded": true | undefined;
    "aria-controls": string | undefined;
    "aria-activedescendant": string | undefined;
    "aria-autocomplete": "list" | undefined;
  };
  /** The list over the field, or null. */
  overlay: ReactNode;
  /** Opens the menu as if "/" had just been typed. */
  open(): void;
  /** The person typed: a menu they closed may open again. */
  typed(): void;
}

/**
 * The "/" menu's state and list (composer/slash.ts): an ARIA combobox on the field with a listbox above it, moved
 * through with the arrows, completed with Tab, chosen with Enter or a click or tap, and closed with Escape.
 */
export function useSlashMenu(o: {
  text: string;
  setText(text: string): void;
  commands: readonly SlashCommand[];
  /** The harness has said which commands it has, so an unknown "/word" is worth asking about. */
  known: boolean;
  harnessLabel: string;
  /** Sends a harness command as the message. */
  send(text: string): Promise<void>;
  announce(text: string): void;
  note(text: string | null): void;
  fail(text: string): void;
  focus(): void;
  /** Clears the field and its saved draft after a command ran here. */
  clear(): void;
}): SlashMenuState {
  const { text, commands, harnessLabel } = o;
  const listId = useId();
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [recent, setRecent] = useState<string[]>(() => recentSlash());
  /** The command picked from the list, so its own source runs even where another has the same name. */
  const [chosen, setChosen] = useState<SlashCommand | null>(null);
  /** An unknown "/word" message already warned about once: Enter again sends it. */
  const [warned, setWarned] = useState<string | null>(null);

  const query = slashMenuQuery(text);
  const argState = useMemo(() => slashArguments(text, commands, chosen), [text, commands, chosen]);
  const rows = useMemo<Row[]>(() => {
    if (dismissed || commands.length === 0) return [];
    if (query !== null) {
      return slashMenu(commands, query, recent, harnessLabel).flatMap((g) =>
        g.items.map((command) => ({
          kind: "command" as const,
          id: `${listId}-${g.id}-${command.key}`,
          group: g.id,
          command,
        })),
      );
    }
    if (argState && !argState.command.disabled) {
      return slashSuggestions(argState.command, argState.args)
        .slice(0, 50)
        .map((suggestion) => ({
          kind: "value" as const,
          id: `${listId}-value-${suggestion.value}`,
          command: argState.command,
          suggestion,
        }));
    }
    return [];
  }, [dismissed, commands, query, recent, harnessLabel, argState, listId]);
  const groups = useMemo(
    () => (query !== null && !dismissed ? slashMenu(commands, query, recent, harnessLabel) : []),
    [query, dismissed, commands, recent, harnessLabel],
  );
  // The hint shows while an argument is typed for a command that says what it takes.
  const hint = !dismissed && argState?.command.argumentHint && query === null ? argState.command : null;
  const open = rows.length > 0 || hint !== null;

  useEffect(() => {
    setIndex((i) => Math.min(i, Math.max(rows.length - 1, 0)));
  }, [rows.length]);
  useEffect(() => {
    if (chosen && !text.toLowerCase().startsWith(`/${chosen.name.toLowerCase()}`)) setChosen(null);
    if (warned !== null && text !== warned) setWarned(null);
  }, [text, chosen, warned]);

  const { announce } = o;
  const listCount = rows.length;
  const listKind = rows[0]?.kind;
  useEffect(() => {
    if (!open) return;
    if (listKind === "command") announce(`${listCount} command${listCount === 1 ? "" : "s"}`);
    else if (listKind === "value") announce(`${listCount} suggestion${listCount === 1 ? "" : "s"}`);
  }, [open, listKind, listCount, announce]);

  const remember = (c: SlashCommand) => setRecent(rememberSlash(c.key));

  /** Runs a command now: TurnPanel's here, the harness's as the message. */
  const run = async (c: SlashCommand, args: string) => {
    if (c.disabled) {
      o.fail(`/${c.name}: ${c.disabled}`);
      return;
    }
    remember(c);
    setChosen(null);
    setIndex(0);
    if (c.run) {
      o.clear();
      try {
        await c.run(args);
      } catch (e) {
        o.fail(e instanceof Error ? e.message : `/${c.name} didn't work.`);
      }
      return;
    }
    await o.send(`/${c.name}${args ? ` ${args}` : ""}`);
  };

  /** Picks a command from the list: one that needs or offers an argument waits for it, the rest run. */
  const pick = (c: SlashCommand) => {
    if (c.disabled) {
      o.fail(`/${c.name}: ${c.disabled}`);
      return;
    }
    setChosen(c);
    if (needsArguments(c) || (c.suggestions?.length ?? 0) > 0) {
      o.setText(`/${c.name} `);
      setIndex(0);
      o.focus();
      if (c.argumentHint) announce(`/${c.name} ${c.argumentHint}`);
      return;
    }
    void run(c, "");
  };

  const choose = (row: Row) => {
    if (row.kind === "command") pick(row.command);
    else void run(row.command, row.suggestion.value);
  };

  const complete = (row: Row) => {
    if (row.kind === "command") {
      setChosen(row.command);
      o.setText(`/${row.command.name} `);
    } else o.setText(`/${row.command.name} ${row.suggestion.value}`);
    setIndex(0);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.key === "Escape" && open) {
      e.preventDefault();
      setDismissed(true);
      return true;
    }
    if (rows.length === 0) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const dir = e.key === "ArrowDown" ? 1 : -1;
      setIndex((i) => (i + dir + rows.length) % rows.length);
      return true;
    }
    const row = rows[index] ?? rows[0];
    if (!row) return false;
    if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      complete(row);
      return true;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      choose(row);
      return true;
    }
    return false;
  };

  const intercept = async (message: string): Promise<boolean> => {
    const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(message.trim());
    if (!m?.[1]) return false;
    const name = m[1];
    const args = (m[2] ?? "").trim();
    const c =
      chosen && chosen.name.toLowerCase() === name.toLowerCase() ? chosen : resolveSlash(commands, name);
    if (c?.run || c?.disabled) {
      await run(c, args);
      return true;
    }
    if (c) {
      remember(c);
      return false;
    }
    if (!o.known || warned === message) return false;
    // Not a command anyone here knows: a path or a word, most likely. Say so once, quietly.
    setWarned(message);
    o.note(`/${name} isn't a command here. Press Enter again to send it as text.`);
    return true;
  };

  const active = rows[index];
  // Commands under a heading per group when there is more than one; values in one list.
  const sections =
    rows[0]?.kind === "command" && groups.length > 1
      ? groups.map((g) => ({
          id: g.id,
          label: g.label,
          rows: rows.filter((r) => r.kind === "command" && r.group === g.id),
        }))
      : [{ id: "all", label: undefined, rows }];
  const option = (row: Row) => {
    const i = rows.indexOf(row);
    const selected = i === index;
    const c = row.command;
    const disabled = row.kind === "command" && c.disabled !== undefined;
    return (
      <div
        key={row.id}
        id={row.id}
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-disabled={disabled ? true : undefined}
        title={row.kind === "command" ? (c.disabled ?? c.description) : row.suggestion.description}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => choose(row)}
        onKeyDown={(e) => e.key === "Enter" && choose(row)}
        onMouseEnter={() => setIndex(i)}
        className={`flex min-h-9 w-full cursor-pointer items-center gap-3 rounded-sm px-3 py-1.5 text-left transition-colors duration-[140ms] pointer-coarse:min-h-11 ${
          selected ? "bg-splash/10" : "hover:bg-wash"
        } ${disabled ? "opacity-50" : ""}`}
      >
        {row.kind === "command" ? (
          <>
            <span className={`shrink-0 font-mono text-ui ${selected ? "text-splash-ink" : "text-ink"}`}>
              /{c.name}
            </span>
            {c.argumentHint ? (
              <span className="hidden shrink-0 font-mono text-micro text-ink-subtle sm:inline">
                {c.argumentHint}
              </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-micro text-ink-subtle">{c.description}</span>
            <span className="shrink-0 rounded-full bg-wash px-2 py-0.5 text-micro text-ink-muted">
              {sourceLabel(c.source, harnessLabel)}
            </span>
          </>
        ) : (
          <>
            <span className={`shrink-0 text-ui ${selected ? "text-splash-ink" : "text-ink"}`}>
              {row.suggestion.label ?? row.suggestion.value}
            </span>
            {row.suggestion.label && row.suggestion.label !== row.suggestion.value ? (
              <span className="shrink-0 font-mono text-micro text-ink-subtle">{row.suggestion.value}</span>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-micro text-ink-subtle">
              {row.suggestion.description}
            </span>
          </>
        )}
      </div>
    );
  };
  const overlay = open ? (
    <div className="composer-fade-in absolute bottom-full left-0 right-0 z-20 mb-2 rounded-md bg-sheet p-1.5 shadow-float dark:bg-well">
      {hint ? (
        <div className="px-3 pb-1.5 pt-1">
          <p className="truncate font-mono text-ui text-ink">
            /{hint.name} <span className="text-ink-subtle">{hint.argumentHint}</span>
          </p>
          {hint.description ? (
            <p className="truncate text-micro text-ink-subtle">{hint.description}</p>
          ) : null}
        </div>
      ) : (
        // Keys only mean something with a keyboard; a touch screen goes straight to the list.
        <div className="flex items-center justify-end gap-3 px-3 pb-1 pt-1 pointer-coarse:hidden">
          <span className="truncate text-micro text-ink-subtle">
            ↑↓ · Tab to complete · Enter to run · Esc to close
          </span>
        </div>
      )}
      {rows.length > 0 ? (
        <div
          id={listId}
          className="max-h-[min(20rem,45vh)] overflow-y-auto"
          role="listbox"
          aria-label={rows[0]?.kind === "value" ? `Values for /${rows[0].command.name}` : "Commands"}
        >
          {sections.map((section) =>
            section.label ? (
              // biome-ignore lint/a11y/useSemanticElements: a listbox group is not a form fieldset
              <div key={section.id} role="group" aria-label={section.label}>
                <p aria-hidden="true" className="px-3 pb-1 pt-2 text-micro font-semibold text-ink-subtle">
                  {section.label}
                </p>
                {section.rows.map(option)}
              </div>
            ) : (
              section.rows.map(option)
            ),
          )}
        </div>
      ) : null}
    </div>
  ) : null;

  const { setText, focus } = o;
  const openMenu = useCallback(() => {
    setDismissed(false);
    setText("/");
    focus();
  }, [setText, focus]);

  return {
    onKeyDown,
    intercept,
    // A combobox while its list is open; otherwise the plain text field it is.
    inputProps: {
      role: rows.length > 0 ? "combobox" : undefined,
      "aria-expanded": rows.length > 0 ? true : undefined,
      "aria-controls": rows.length > 0 ? listId : undefined,
      "aria-activedescendant": rows.length > 0 ? active?.id : undefined,
      "aria-autocomplete": rows.length > 0 ? "list" : undefined,
    },
    overlay,
    open: openMenu,
    typed: () => setDismissed(false),
  };
}
