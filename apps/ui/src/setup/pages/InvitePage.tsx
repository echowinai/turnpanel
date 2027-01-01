import { ClipboardDocumentIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useApi, useTool } from "../../api/hooks";
import { Button, field, IconButton } from "../../design/button";
import { writeClipboard } from "../../design/clipboard";
import { pluralise } from "../../design/format";
import { Labeled, Select } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { toast } from "../../design/toast";
import { useSetup } from "../context";

type Role = "admin" | "member";
interface Row {
  email: string;
  role: Role;
}
interface Sent {
  email: string;
  emailed: boolean;
  link: string | null;
  error?: string;
}

const EMAIL = /^[^\s@<>;]+@[^\s@<>;]+\.[^\s@<>;]+$/;

/** Addresses typed or pasted together: split on commas or lines, each once. */
export function parseEmails(text: string): { valid: string[]; invalid: string[] } {
  const parts = [
    ...new Set(
      text
        .split(/[,\r\n]+/)
        .map((p) =>
          p
            .trim()
            .replace(/^[^<>@]*<([^<>]+)>$/, "$1")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ];
  return { valid: parts.filter((p) => EMAIL.test(p)), invalid: parts.filter((p) => !EMAIL.test(p)) };
}

/**
 * "Invite your team" (screens.md section 3): several addresses at once, each with its role (member or admin), the
 * spaces they join, then the invitations still waiting. Without email set up, each invitation is a link to copy and
 * share. An address already invited and waiting is not invited twice, so going back or reloading sends nothing new.
 */
export function InvitePage() {
  const { advance, back, isLast, skipCost, firstSpace } = useSetup();
  const api = useApi();
  const client = useQueryClient();
  const people = useTool("people.list", {});
  const invites = useTool("people.invites", {});
  const spaces = useTool("spaces.list", {});
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [joins, setJoins] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Sent[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const others = Math.max(0, (people.data?.items.length ?? 1) - 1);
  const pending = (invites.data?.items ?? []).filter((i) => !i.expired);
  const regular = (spaces.data?.items ?? []).filter((s) => s.kind === "regular" || s.kind === "local");
  // The first space is ticked until the person changes the choice.
  const chosen = joins ?? (firstSpace ? [firstSpace.id] : []);
  const waitingFor = new Set(pending.map((i) => i.email.toLowerCase()));

  const addRows = () => {
    const { valid, invalid } = parseEmails(text);
    if (invalid.length) {
      setNote("Check the email address in each entry. Separate addresses with commas or new lines.");
      return;
    }
    const known = new Set(rows.map((r) => r.email));
    const fresh = valid.filter((e) => !known.has(e) && !waitingFor.has(e));
    const already = valid.filter((e) => waitingFor.has(e));
    setRows((r) => [...r, ...fresh.map((email) => ({ email, role: "member" as Role }))]);
    setText("");
    setNote(already.length ? `Already invited: ${already.join(", ")}` : null);
  };

  const send = async () => {
    setBusy(true);
    const results: Sent[] = [];
    for (const row of rows) {
      try {
        const r = await api.callTool("people.invite", {
          email: row.email,
          role: row.role,
          spaces: chosen.map((spaceId) => ({ spaceId, role: "member" as const })),
        });
        results.push({ email: row.email, emailed: r.emailed, link: r.link });
      } catch (e) {
        results.push({
          email: row.email,
          emailed: false,
          link: null,
          error: e instanceof Error ? e.message : "It wasn't sent.",
        });
      }
    }
    setSent((s) => [...s, ...results]);
    // What failed stays in the list to try again; what went out leaves it.
    setRows((r) => r.filter((row) => results.some((x) => x.email === row.email && x.error)));
    void client.invalidateQueries({ queryKey: ["tool", "people.invites"] });
    setBusy(false);
  };

  const copy = (link: string) =>
    void writeClipboard(link).then(
      () => toast({ title: "Invitation link copied", tone: "success" }),
      () => toast({ title: "Couldn't copy", body: link, tone: "error" }),
    );

  const anyone = others > 0 || pending.length > 0 || sent.some((s) => !s.error);

  return (
    <>
      <StepHeading
        title="Invite your team"
        intro="Invitations are emailed, or made into links to share when email isn't set up. Working alone? Skip this."
      />
      {others > 0 ? (
        <Rise>
          <OutcomeBlock
            tone="info"
            title={`${pluralise(others, "other person", "other people")} already in the organization`}
          />
        </Rise>
      ) : null}
      <Rise>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            addRows();
          }}
        >
          <Labeled label="Email addresses" hint="Paste several at once, separated by commas or new lines.">
            <textarea
              className={`${field} h-auto min-h-16 py-3`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="priya@example.org, sam@example.org"
              disabled={busy}
            />
          </Labeled>
          <Button type="submit" variant="neutral" className="self-start" disabled={busy || !text.trim()}>
            Add to the list
          </Button>
          {note ? (
            <p role="status" className="text-ui text-ink-muted">
              {note}
            </p>
          ) : null}
        </form>
      </Rise>
      {rows.length > 0 ? (
        <Rise className="flex flex-col gap-3">
          <ul aria-label="To invite" className="flex flex-col gap-2">
            {rows.map((row) => (
              <li
                key={row.email}
                className="flex min-w-0 flex-wrap items-center gap-2 rounded-sm bg-well px-3 py-2"
              >
                <span className="min-w-0 flex-1 basis-40 text-ui text-ink [overflow-wrap:anywhere]">
                  {row.email}
                </span>
                <Select
                  label={`Role for ${row.email}`}
                  value={row.role}
                  onValueChange={(role: Role) =>
                    setRows((all) => all.map((r) => (r.email === row.email ? { ...r, role } : r)))
                  }
                  options={[
                    { value: "member", label: "Member" },
                    { value: "admin", label: "Admin" },
                  ]}
                />
                <IconButton
                  label={`Don't invite ${row.email}`}
                  onClick={() => setRows((all) => all.filter((r) => r.email !== row.email))}
                >
                  <XMarkIcon aria-hidden="true" className="size-4" />
                </IconButton>
              </li>
            ))}
          </ul>
          {regular.length > 0 ? (
            <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
              <legend className="mb-1 text-ui font-medium text-ink-muted">They join these spaces</legend>
              {regular.map((s) => (
                <label key={s.id} className="flex items-center gap-2 text-ui text-ink">
                  <input
                    type="checkbox"
                    checked={chosen.includes(s.id)}
                    onChange={(e) =>
                      setJoins(e.target.checked ? [...chosen, s.id] : chosen.filter((id) => id !== s.id))
                    }
                  />
                  <span aria-hidden="true">{s.icon}</span>
                  {s.name}
                </label>
              ))}
            </fieldset>
          ) : null}
          <Button variant="tonal" className="self-start" disabled={busy} onClick={() => void send()}>
            {busy ? "Inviting" : `Send ${pluralise(rows.length, "invitation", "invitations")}`}
          </Button>
        </Rise>
      ) : null}
      {sent.length > 0 ? (
        <Rise>
          <ul aria-label="Invitations sent" className="flex flex-col gap-2">
            {sent.map((s) => (
              <li key={s.email}>
                <OutcomeBlock tone={s.error ? "danger" : "success"} title={s.email}>
                  {s.error ? (
                    s.error
                  ) : s.emailed ? (
                    "Invitation emailed."
                  ) : s.link ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 font-mono text-micro [overflow-wrap:anywhere]">
                        {s.link}
                      </span>
                      <Button size="sm" variant="neutral" onClick={() => copy(s.link as string)}>
                        <ClipboardDocumentIcon aria-hidden="true" className="size-4" />
                        Copy link
                      </Button>
                    </span>
                  ) : (
                    "Invited."
                  )}
                </OutcomeBlock>
              </li>
            ))}
          </ul>
        </Rise>
      ) : null}
      {pending.length > 0 ? (
        <Rise>
          <section aria-label="Waiting to join" className="flex flex-col gap-1.5">
            <p className="text-ui font-semibold text-ink-subtle">Waiting to join</p>
            <ul className="flex flex-col gap-1">
              {pending.map((i) => (
                <li key={i.id} className="flex flex-wrap justify-between gap-2 text-ui text-ink-muted">
                  <span className="[overflow-wrap:anywhere]">{i.email}</span>
                  <span>{i.role === "admin" ? "Admin" : i.role === "auditor" ? "Auditor" : "Member"}</span>
                </li>
              ))}
            </ul>
          </section>
        </Rise>
      ) : null}
      <StepFooter
        onBack={() => back("invite")}
        onSkip={() => advance("invite", "skipped")}
        skipLabel="Skip, I work alone"
        skipNote={skipCost("invite")}
        primary={
          <Button variant="primary" disabled={!anyone || busy} onClick={() => advance("invite", "done")}>
            {isLast("invite") ? "Finish" : "Continue"}
          </Button>
        }
      />
    </>
  );
}
