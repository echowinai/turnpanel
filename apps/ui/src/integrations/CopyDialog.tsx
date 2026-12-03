import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { Check, Chip, FormDialog, Loaded, Outcome, type Tone } from "../design/kit";
import { SpaceGlyph } from "../rail/SpaceTile";
import type { Connection } from "./model";

/** The spaces the person administers, other than the one they are in: where a copy may go. */
export function useCopyTargets(spaceId: string, enabled: boolean) {
  const spaces = useTool("spaces.list", {}, { enabled });
  const items = (spaces.data?.items ?? []).filter(
    (s) => s.id !== spaceId && s.role === "admin" && !s.archivedAt,
  );
  return { spaces, items };
}

/** The list of spaces as checkboxes. */
export function SpaceChoices({
  spaces,
  items,
  picked,
  onChange,
}: {
  spaces: ReturnType<typeof useCopyTargets>["spaces"];
  items: Space[];
  picked: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-ui font-medium text-ink-muted">Copy to</legend>
      <Loaded
        query={spaces}
        label="Loading spaces"
        isEmpty={() => items.length === 0}
        empty="You don't administer any other space."
      >
        {() => (
          <div className="flex flex-col gap-2">
            {items.map((s) => (
              <Check
                key={s.id}
                label={
                  <span className="inline-flex items-center gap-2">
                    <SpaceGlyph space={s} size="sm" />
                    {s.name}
                  </span>
                }
                checked={picked.includes(s.id)}
                onCheckedChange={(on) => onChange(on ? [...picked, s.id] : picked.filter((x) => x !== s.id))}
              />
            ))}
          </div>
        )}
      </Loaded>
    </fieldset>
  );
}

export const toggle = (list: string[], id: string, on: boolean) =>
  on ? [...list, id] : list.filter((x) => x !== id);

const OUTCOME_WORDS: Record<string, { label: string; tone: Tone }> = {
  copied: { label: "Copied", tone: "success" },
  replaced: { label: "Replaced", tone: "success" },
  needs_sign_in: { label: "Needs sign-in", tone: "warning" },
  skipped: { label: "Skipped", tone: "neutral" },
};

/** What each copy did, one row per item and space, with the server's note. */
export function CopyResults({
  results,
  spaceName,
  onDone,
}: {
  results: { spaceId: string; name: string; status: string; note: string | null }[];
  spaceName: (id: string) => string;
  onDone: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <ul aria-label="Results" className="flex flex-col gap-2">
        {results.map((r) => {
          const word = OUTCOME_WORDS[r.status] ?? { label: r.status, tone: "neutral" as const };
          return (
            <li key={`${r.spaceId}/${r.name}/${r.status}/${r.note ?? ""}`} className="flex flex-col gap-0.5">
              <span className="flex flex-wrap items-center gap-2 text-ui text-ink">
                <span className="font-mono">{r.name}</span>
                <span className="text-ink-muted">in {spaceName(r.spaceId)}</span>
                <Chip tone={word.tone}>{word.label}</Chip>
              </span>
              {r.note ? <span className="text-micro text-ink-muted">{r.note}</span> : null}
            </li>
          );
        })}
      </ul>
      <div className="flex justify-end">
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

/** The form around a copy: the items to pick (when there is a choice), the spaces, and the buttons. */
export function CopyShell({
  open,
  onOpenChange,
  title,
  intro,
  extra,
  error,
  pending,
  canCopy,
  results,
  spaceName,
  onCopy,
  onClosed,
  children,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  intro: ReactNode;
  /** Below the space list, such as a "replace" checkbox. */
  extra?: ReactNode;
  error: Error | null;
  pending: boolean;
  canCopy: boolean;
  results: { spaceId: string; name: string; status: string; note: string | null }[] | null;
  spaceName: (id: string) => string;
  onCopy: () => void;
  /** Called when the dialog closes, to reset what was picked. */
  onClosed: () => void;
  /** The item and space pickers. */
  children: ReactNode;
}) {
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) onClosed();
  };
  return (
    <FormDialog open={open} onOpenChange={close} title={title}>
      {results ? (
        <CopyResults results={results} spaceName={spaceName} onDone={() => close(false)} />
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            onCopy();
          }}
        >
          <p className="text-ui text-ink-muted">{intro}</p>
          {children}
          {extra}
          <Outcome error={error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!canCopy || pending}>
              {pending ? "Copying" : "Copy"}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

/**
 * Copies connections of this space to other spaces the person administers (integrations.md section 5). With
 * one connection offered it is that one; with several, the person ticks which.
 */
export function CopyDialog({
  open,
  onOpenChange,
  space,
  connections,
  initial = [],
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  space: Pick<Space, "id" | "name">;
  /** The connections that may be copied: the space's own, with no link to another space. */
  connections: Connection[];
  /** The ones ticked when the dialog opens. */
  initial?: string[];
}) {
  const client = useQueryClient();
  const { spaces, items } = useCopyTargets(space.id, open);
  const [ids, setIds] = useState<string[]>(initial);
  const [to, setTo] = useState<string[]>([]);
  const copy = useToolMutation("integrations.copy", {
    space: space.id,
    onSuccess: () => {
      for (const id of to) void client.invalidateQueries({ queryKey: toolKey("integrations.list", id) });
    },
  });
  const several = connections.length > 1 || initial.length === 0;
  return (
    <CopyShell
      open={open}
      onOpenChange={onOpenChange}
      title="Copy to other spaces"
      intro="The settings, key and secret headers are copied. A connection that signs in with OAuth has to sign in again in each space."
      error={copy.error}
      pending={copy.isPending}
      canCopy={ids.length > 0 && to.length > 0}
      results={copy.data?.results ?? null}
      spaceName={(id) => items.find((s) => s.id === id)?.name ?? id}
      onCopy={() => copy.mutate({ connectionIds: ids, toSpaces: to })}
      onClosed={() => {
        copy.reset();
        setIds(initial);
        setTo([]);
      }}
    >
      {several ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-ui font-medium text-ink-muted">Connections</legend>
          {connections.map((c) => (
            <Check
              key={c.id}
              label={c.name}
              checked={ids.includes(c.id)}
              onCheckedChange={(on) => setIds(toggle(ids, c.id, on))}
            />
          ))}
        </fieldset>
      ) : null}
      <SpaceChoices spaces={spaces} items={items} picked={to} onChange={setTo} />
    </CopyShell>
  );
}
