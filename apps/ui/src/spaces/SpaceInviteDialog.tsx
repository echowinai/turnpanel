import { XMarkIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { Space, SpaceRole } from "@turnpanel/api";
import { type KeyboardEvent, useId, useMemo, useRef, useState } from "react";
import { toolKey, useApi, useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { PersonAvatar } from "../design/avatar";
import { Button, field } from "../design/button";
import { FormDialog, Labeled, Select } from "../design/kit";
import { SPACE_ROLE_OPTIONS } from "../people/roles";
import { CopyField } from "../workspace/CopyField";
import { emailsIn } from "./SpaceInvite";

/** One person to invite: someone already in the organization, or an email address. */
type Entry =
  | { kind: "person"; personId: string; name: string; email: string | null }
  | { kind: "email"; email: string };

/** What happened to one entry once Invite ran. */
type Result =
  | { key: string; label: string; state: "added" }
  | { key: string; label: string; state: "emailed" }
  | { key: string; label: string; state: "link"; link: string }
  | { key: string; label: string; state: "failed"; message: string };

const keyOf = (e: Entry) => (e.kind === "person" ? `p:${e.personId}` : `e:${e.email.toLowerCase()}`);

/**
 * Invite people to one space, as quickly as possible: type or paste email addresses or pick people already in
 * the organization, choose their role here, Invite. Someone in the organization joins the space at once
 * (`space.members.set`); anyone else gets an organization invitation that brings them into this space
 * (`people.invite` with the space), emailed, or as a single-use link to share when email isn't set up.
 */
export function SpaceInviteDialog({
  space,
  open,
  onOpenChange,
}: {
  space: Space;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const api = useApi();
  const client = useQueryClient();
  const me = useSession().data;
  const people = useTool("people.list", {});
  const members = useTool("space.members.list", {}, { space: space.id });
  const [entries, setEntries] = useState<Entry[]>([]);
  const [text, setText] = useState("");
  const [role, setRole] = useState<SpaceRole>("member");
  const [active, setActive] = useState(0);
  const [pending, setPending] = useState(false);
  const [results, setResults] = useState<Result[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  const inSpace = useMemo(() => new Set((members.data?.items ?? []).map((m) => m.personId)), [members.data]);
  const org = useMemo(() => (people.data?.items ?? []).filter((p) => !p.removedAt), [people.data]);
  const chosen = new Set(entries.map(keyOf));
  const needle = text.trim().toLowerCase();
  // People in the organization who aren't here yet, matching what is typed (all of them while nothing is).
  const suggestions = org
    .filter((p) => p.id !== me?.id && !inSpace.has(p.id) && !chosen.has(`p:${p.id}`))
    .filter(
      (p) =>
        !needle || p.name.toLowerCase().includes(needle) || (p.email ?? "").toLowerCase().includes(needle),
    )
    .slice(0, 6);

  const add = (next: Entry[]) =>
    setEntries((current) => {
      const have = new Set(current.map(keyOf));
      return [...current, ...next.filter((e) => !have.has(keyOf(e)))];
    });
  // An address that belongs to someone in the organization is that person, so they are added rather than invited.
  const entryForEmail = (email: string): Entry => {
    const person = org.find((p) => p.email?.toLowerCase() === email.toLowerCase());
    return person
      ? { kind: "person", personId: person.id, name: person.name || email, email: person.email }
      : { kind: "email", email };
  };
  const takeTyped = (): Entry[] => {
    const { emails, rest } = emailsIn(text);
    const found = emails.map(entryForEmail);
    add(found);
    setText(rest);
    setActive(0);
    return found;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && suggestions.length) {
      event.preventDefault();
      setActive((a) => (a + 1) % suggestions.length);
    } else if (event.key === "ArrowUp" && suggestions.length) {
      event.preventDefault();
      setActive((a) => (a - 1 + suggestions.length) % suggestions.length);
    } else if (event.key === "Enter" || event.key === "," || event.key === ";" || event.key === "Tab") {
      if (emailsIn(text).emails.length) {
        event.preventDefault();
        takeTyped();
      } else if (event.key === "Enter" && needle && suggestions[active]) {
        event.preventDefault();
        pick(suggestions[active]);
      }
    } else if (event.key === "Backspace" && !text && entries.length) {
      setEntries((current) => current.slice(0, -1));
    }
  };
  const pick = (p: { id: string; name: string; email: string | null }) => {
    add([{ kind: "person", personId: p.id, name: p.name || p.email || "Someone", email: p.email }]);
    setText("");
    setActive(0);
    input.current?.focus();
  };

  const invite = async () => {
    const all = [...entries, ...takeTyped().filter((e) => !chosen.has(keyOf(e)))];
    if (all.length === 0) return;
    setPending(true);
    const out: Result[] = [];
    for (const entry of all) {
      const key = keyOf(entry);
      const label = entry.kind === "person" ? entry.name : entry.email;
      try {
        if (entry.kind === "person") {
          await api.callTool("space.members.set", { personId: entry.personId, role }, { space: space.id });
          out.push({ key, label, state: "added" });
        } else {
          const sent = await api.callTool("people.invite", {
            email: entry.email,
            role: "member",
            spaces: [{ spaceId: space.id, role }],
          });
          out.push(
            sent.link && !sent.emailed
              ? { key, label, state: "link", link: sent.link }
              : { key, label, state: "emailed" },
          );
        }
      } catch (e) {
        out.push({ key, label, state: "failed", message: e instanceof Error ? e.message : String(e) });
      }
    }
    setPending(false);
    setResults(out);
    // Nothing that failed is lost: it stays in the list for another try.
    const failed = new Set(out.filter((r) => r.state === "failed").map((r) => r.key));
    setEntries(all.filter((e) => failed.has(keyOf(e))));
    void client.invalidateQueries({ queryKey: toolKey("space.members.list", space.id) });
    void client.invalidateQueries({ queryKey: toolKey("people.inSpace", space.id) });
    void client.invalidateQueries({ queryKey: toolKey("people.invites", null) });
  };

  const close = () => onOpenChange(false);
  const typedEmails = emailsIn(text).emails.length;
  const ready = entries.length + typedEmails > 0;

  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => (o ? onOpenChange(true) : close())}
      title={`Invite people to ${space.name}`}
      onEscapeKeyDown={(event) => {
        // Escape first clears what is typed, then closes.
        if (text) {
          event.preventDefault();
          setText("");
        }
      }}
    >
      {results?.every((r) => r.state !== "failed") ? (
        <div className="flex flex-col gap-4" data-space-invite-results="">
          <InviteResults results={results} space={space} />
          <div className="flex justify-end gap-2">
            <Button variant="neutral" onClick={() => setResults(null)}>
              Invite more
            </Button>
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void invite();
          }}
        >
          {results ? <InviteResults results={results} space={space} /> : null}
          <Labeled label="Who" hint="Email addresses, or the names of people already in your organization.">
            {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: a click anywhere in the box focuses its input, which the keyboard reaches directly */}
            <div
              className={`${field} flex h-auto min-h-10 flex-wrap items-center gap-1 py-1.5`}
              onClick={() => input.current?.focus()}
            >
              {entries.map((e) => (
                <span
                  key={keyOf(e)}
                  data-invite-entry={e.kind}
                  className="inline-flex max-w-full items-center gap-1 rounded-full bg-wash py-0.5 pr-1 pl-2 text-micro text-ink"
                >
                  <span className="truncate">{e.kind === "person" ? e.name : e.email}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${e.kind === "person" ? e.name : e.email}`}
                    onClick={() => setEntries((current) => current.filter((c) => keyOf(c) !== keyOf(e)))}
                    className="rounded-full p-0.5 text-ink-muted hover:bg-sheet hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40"
                  >
                    <XMarkIcon aria-hidden="true" className="size-3" />
                  </button>
                </span>
              ))}
              <input
                ref={input}
                // biome-ignore lint/a11y/noAutofocus: the dialog opens to type who to invite
                autoFocus
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setActive(0);
                }}
                onKeyDown={onKeyDown}
                onPaste={(e) => {
                  const pasted = e.clipboardData.getData("text");
                  if (emailsIn(pasted).emails.length > 1) {
                    e.preventDefault();
                    const { emails, rest } = emailsIn(pasted);
                    add(emails.map(entryForEmail));
                    setText(rest);
                  }
                }}
                role="combobox"
                aria-expanded={suggestions.length > 0}
                aria-label="Email addresses or names"
                aria-autocomplete="list"
                aria-controls={suggestions.length ? listId : undefined}
                aria-activedescendant={needle && suggestions[active] ? `${listId}-${active}` : undefined}
                placeholder={entries.length ? "" : "priya@example.org, Sam…"}
                className="min-w-32 flex-1 bg-transparent py-0.5 text-ui text-ink placeholder:text-ink-subtle focus:outline-none"
              />
            </div>
          </Labeled>
          {suggestions.length ? (
            <div>
              <p className="mb-1 text-micro text-ink-subtle">In your organization</p>
              <div
                id={listId}
                role="listbox"
                aria-label="People in your organization"
                className="flex flex-col"
              >
                {suggestions.map((p, i) => (
                  <div
                    key={p.id}
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={Boolean(needle) && i === active}
                    data-invite-suggestion={p.id}
                    onClick={() => pick(p)}
                    onKeyDown={(e) => e.key === "Enter" && pick(p)}
                    tabIndex={-1}
                    className={`flex min-h-10 cursor-pointer items-center gap-3 rounded-sm px-2 py-1 hover:bg-wash ${
                      needle && i === active ? "bg-wash" : ""
                    }`}
                  >
                    <PersonAvatar name={p.name || p.email || "?"} id={p.id} image={p.image} size="sm" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui text-ink">{p.name || p.email}</span>
                      {p.email && p.name ? (
                        <span className="block truncate text-micro text-ink-subtle">{p.email}</span>
                      ) : null}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <Labeled
            label="Their role in this space"
            hint="Viewers can read, members can work, admins manage the space."
          >
            <Select<SpaceRole>
              label="Their role in this space"
              value={role}
              onValueChange={setRole}
              options={SPACE_ROLE_OPTIONS}
            />
          </Labeled>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!ready || pending}>
              {pending ? "Inviting…" : "Invite"}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

/** One line per person: added, emailed, a link to share, or why it failed. */
function InviteResults({ results, space }: { results: Result[]; space: Space }) {
  return (
    <ul role="status" aria-label="Invitations" className="flex flex-col gap-3">
      {results.map((r) => (
        <li key={r.key} data-invite-result={r.state} className="flex flex-col gap-1.5">
          <p className={`text-ui ${r.state === "failed" ? "text-error-ink" : "text-ink"}`}>
            <span className="font-medium">{r.label}</span>
            {r.state === "added"
              ? ` is now in ${space.name}.`
              : r.state === "emailed"
                ? " was emailed an invitation."
                : r.state === "link"
                  ? " couldn't be emailed. Share this link with them; it works once."
                  : `: ${r.message}`}
          </p>
          {r.state === "link" ? <CopyField label={`Invitation link for ${r.label}`} value={r.link} /> : null}
        </li>
      ))}
    </ul>
  );
}
