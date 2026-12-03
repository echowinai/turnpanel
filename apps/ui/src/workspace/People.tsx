import {
  ArrowPathIcon,
  ClipboardDocumentIcon,
  EnvelopeIcon,
  TrashIcon,
  UserCircleIcon,
  UserIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { SpaceRole } from "@turnpanel/api";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { useSignInMethods } from "../auth/turnpanel";
import { PersonAvatar } from "../design/avatar";
import { Button, field } from "../design/button";
import { copyText } from "../design/clipboard";
import { Highlight } from "../design/Highlight";
import {
  Callout,
  Check,
  Chip,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  Labeled,
  ListRow,
  Loaded,
  Outcome,
  Page,
  Select,
} from "../design/kit";
import { SearchField } from "../design/search-field";
import { Segmented } from "../design/segmented";
import { Time } from "../design/time";
import { NeedsServerNotice } from "../people/NeedsServer";
import { personPath } from "../people/PersonLink";
import { ROLE_OPTIONS, ROLE_WORDS, SPACE_ROLE_OPTIONS } from "../people/roles";
import { useShellSpaces } from "../shell/context";
import { CopyField } from "./CopyField";

type InviteOutcome = { link: string | null; emailed: boolean; expiresAt: string };

/** What an invitation did: emailed, or a single-use link for the admin to share. */
function InviteResult({
  result,
  email,
  onDone,
}: {
  result: InviteOutcome;
  email: string;
  onDone: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <p role="status" className="text-body">
        {result.emailed
          ? `An invitation was emailed to ${email}.`
          : "It wasn't emailed (email isn't set up, or sending failed), so share this link yourself."}
      </p>
      {result.link ? <CopyField label="Invitation link" value={result.link} /> : null}
      <p className="text-micro text-ink-subtle">
        The link works once and expires {new Date(result.expiresAt).toLocaleString()}.
      </p>
      <div className="flex justify-end">
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

function Invite({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { spaces } = useShellSpaces();
  const client = useQueryClient();
  const invite = useToolMutation("people.invite");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "auditor" | "member">("member");
  const [picked, setPicked] = useState<Record<string, SpaceRole>>({});
  const regular = spaces.filter((s) => s.kind === "regular");
  const result = invite.data;
  // Every way out (Done, Cancel, Escape, the close button) goes through here, so the next open starts on the form.
  // A sent invitation also clears the form; a cancelled one keeps what was typed.
  const close = () => {
    onOpenChange(false);
    if (result) {
      setEmail("");
      setRole("member");
      setPicked({});
    }
    invite.reset();
  };
  return (
    <FormDialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())} title="Invite someone">
      {result ? (
        <InviteResult result={result} email={email} onDone={close} />
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            invite.mutate(
              { email, role, spaces: Object.entries(picked).map(([spaceId, r]) => ({ spaceId, role: r })) },
              {
                onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("people.invites", null) }),
              },
            );
          }}
        >
          <Labeled label="Email">
            <input
              className={field}
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              placeholder="priya@example.org"
            />
          </Labeled>
          <Labeled
            label="Organization role"
            hint="Admins manage people, nodes and models. Auditors read the audit log."
          >
            <Select label="Organization role" value={role} onValueChange={setRole} options={ROLE_OPTIONS} />
          </Labeled>
          {regular.length > 0 ? (
            <fieldset className="flex flex-col gap-1">
              <legend className="mb-2 text-ui font-medium text-ink-muted">Spaces they join</legend>
              {regular.map((s) => (
                <div key={s.id} className="flex min-h-10 items-center gap-3">
                  <Check
                    className="flex-1"
                    label={s.name}
                    checked={s.id in picked}
                    onCheckedChange={(on) =>
                      setPicked((p) => {
                        const next = { ...p };
                        if (on) next[s.id] = "member";
                        else delete next[s.id];
                        return next;
                      })
                    }
                  />
                  {s.id in picked ? (
                    <div className="w-32 shrink-0">
                      <Select
                        size="sm"
                        label={`Role in ${s.name}`}
                        value={picked[s.id] as SpaceRole}
                        onValueChange={(r) => setPicked((p) => ({ ...p, [s.id]: r }))}
                        options={SPACE_ROLE_OPTIONS}
                      />
                    </div>
                  ) : null}
                </div>
              ))}
            </fieldset>
          ) : null}
          <Outcome error={invite.error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={invite.isPending}>
              {invite.isPending ? "Inviting" : "Invite"}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

type Filter = "all" | "admins" | "auditors" | "members" | "pending" | "removed";

function ServerPeoplePage() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const me = useSession().data;
  const can = useCan();
  const people = useTool("people.list", { includeRemoved: true });
  const invites = useTool("people.invites", {});
  const refresh = () => {
    void client.invalidateQueries({ queryKey: toolKey("people.list", null) });
    void client.invalidateQueries({ queryKey: toolKey("people.invites", null) });
  };
  const setRole = useToolMutation("people.setRole", { onSuccess: refresh });
  const remove = useToolMutation("people.remove", { onSuccess: refresh });
  const resend = useToolMutation("people.resendInvite", { onSuccess: refresh });
  const revoke = useToolMutation("people.revokeInvite", { onSuccess: refresh });
  const [inviting, setInviting] = useState(false);
  // `?invite=1` (the people.invite action, actions.md) opens the Invite dialog once, then leaves the address.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (params.get("invite") !== "1") return;
    setInviting(true);
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("invite");
        return next;
      },
      { replace: true },
    );
  }, [params, setParams]);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const [revoking, setRevoking] = useState<{ id: string; email: string } | null>(null);
  const [resent, setResent] = useState<{ email: string; result: InviteOutcome } | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");

  const everyone = people.data?.items ?? [];
  const active = everyone.filter((p) => !p.removedAt);
  const removed = everyone.filter((p) => p.removedAt);
  const pending = invites.data?.items ?? [];
  const needle = query.trim().toLowerCase();
  const matches = (...texts: string[]) => !needle || texts.some((t) => t.toLowerCase().includes(needle));

  const shown = (filter === "removed" ? removed : active).filter((p) => {
    if (filter === "admins" && p.role !== "owner" && p.role !== "admin") return false;
    if (filter === "auditors" && p.role !== "auditor") return false;
    if (filter === "members" && p.role !== "member") return false;
    return matches(p.name, p.email ?? "");
  });
  const shownInvites = pending.filter((i) => matches(i.email));

  if (!can("people.list"))
    return (
      <Page title="People">
        <Callout tone="info">Only organization admins can see and manage people.</Callout>
      </Page>
    );

  const resendInvite = (id: string, email: string) =>
    resend.mutate({ inviteId: id }, { onSuccess: (result) => setResent({ email, result }) });

  const segments = [
    { id: "all" as const, label: "All", count: active.length },
    {
      id: "admins" as const,
      label: "Admins",
      count: active.filter((p) => p.role === "owner" || p.role === "admin").length,
    },
    { id: "auditors" as const, label: "Auditors", count: active.filter((p) => p.role === "auditor").length },
    { id: "members" as const, label: "Members", count: active.filter((p) => p.role === "member").length },
    { id: "pending" as const, label: "Invited", count: pending.length },
    ...(removed.length > 0 ? [{ id: "removed" as const, label: "Removed", count: removed.length }] : []),
  ];

  const showPeople = filter !== "pending";
  const showInvites = filter === "pending" || filter === "all";
  const nothingMatches =
    needle !== "" && (!showPeople || shown.length === 0) && (!showInvites || shownInvites.length === 0);

  return (
    <Page
      title="People"
      actions={
        can("people.invite") ? (
          <Button variant="primary" onClick={() => setInviting(true)}>
            Invite
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3">
        <SearchField
          label="Search people"
          placeholder="Search by name or email"
          value={query}
          onChange={setQuery}
          hint={needle ? `${shown.length + (showInvites ? shownInvites.length : 0)} found` : undefined}
        />
        <Segmented label="Show" kind="filter" segments={segments} value={filter} onChange={setFilter} />
      </div>
      <Loaded
        query={people}
        label="Loading people"
        isEmpty={(d) => d.items.filter((p) => !p.removedAt).length === 0 && pending.length === 0}
        empty={
          <EmptyState title="Only you so far">
            Invite people by email, or share a link if email isn't set up.
          </EmptyState>
        }
      >
        {() => (
          <div className="flex flex-col gap-6">
            {showInvites && shownInvites.length > 0 ? (
              <section aria-label="Invited" className="flex flex-col gap-1">
                <h2 className="px-3 text-micro font-semibold uppercase tracking-wide text-ink-subtle">
                  Invited
                </h2>
                <ul aria-label="Pending invitations" className="flex flex-col">
                  {shownInvites.map((i) => (
                    <ListRow
                      key={i.id}
                      menuLabel={`${i.email} invitation actions`}
                      menu={() => [
                        {
                          kind: "action",
                          id: "resend",
                          label: "Resend",
                          icon: ArrowPathIcon,
                          onSelect: () => resendInvite(i.id, i.email),
                        },
                        {
                          kind: "action",
                          id: "copy",
                          label: "Copy email",
                          icon: ClipboardDocumentIcon,
                          onSelect: () => void copyText(i.email, "Email"),
                        },
                        { kind: "separator" },
                        {
                          kind: "action",
                          id: "revoke",
                          label: "Revoke",
                          icon: TrashIcon,
                          tone: "danger",
                          onSelect: () => setRevoking({ id: i.id, email: i.email }),
                        },
                      ]}
                      stackTrailing
                      leading={
                        <span
                          aria-hidden="true"
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-well text-ink-subtle"
                        >
                          <EnvelopeIcon className="size-4" />
                        </span>
                      }
                      title={<Highlight text={i.email} query={query} />}
                      detail={`${ROLE_WORDS[i.role] ?? i.role}${i.spaceCount > 0 ? `, ${i.spaceCount} ${i.spaceCount === 1 ? "space" : "spaces"}` : ""}. Invited by ${i.invitedBy}`}
                      trailing={
                        <>
                          {i.expired ? <Chip tone="warning">Expired</Chip> : <Time iso={i.expiresAt} />}
                          <Button
                            size="sm"
                            aria-label={`Resend invitation to ${i.email}`}
                            disabled={resend.isPending}
                            onClick={() => resendInvite(i.id, i.email)}
                          >
                            Resend
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Revoke invitation to ${i.email}`}
                            onClick={() => setRevoking({ id: i.id, email: i.email })}
                          >
                            Revoke
                          </Button>
                        </>
                      }
                    />
                  ))}
                </ul>
              </section>
            ) : null}

            {showPeople && shown.length > 0 ? (
              <ul aria-label="People" className="flex flex-col">
                {shown.map((p) => {
                  const name = p.name || p.email || "You";
                  const own = p.id === me?.id;
                  const manageable = !p.removedAt && p.role !== "owner" && !own;
                  return (
                    <ListRow
                      key={p.id}
                      menuLabel={`${name} actions`}
                      menu={() => [
                        {
                          kind: "action",
                          id: "profile",
                          label: "Open profile",
                          icon: UserCircleIcon,
                          onSelect: () => navigate(personPath(p.id)),
                        },
                        !!p.email && {
                          kind: "action",
                          id: "copy",
                          label: "Copy email",
                          icon: ClipboardDocumentIcon,
                          onSelect: () => void copyText(p.email ?? "", "Email"),
                        },
                        manageable && {
                          kind: "submenu",
                          id: "role",
                          label: "Change role",
                          icon: UserIcon,
                          items: ROLE_OPTIONS.map((r) => ({
                            kind: "action" as const,
                            id: `role-${r.value}`,
                            label: r.label,
                            checked: p.role === r.value,
                            onSelect: () => setRole.mutate({ personId: p.id, role: r.value }),
                          })),
                        },
                        manageable && can("people.remove") && { kind: "separator" },
                        manageable &&
                          can("people.remove") && {
                            kind: "action",
                            id: "remove",
                            label: "Remove",
                            icon: TrashIcon,
                            tone: "danger",
                            onSelect: () => setRemoving({ id: p.id, name }),
                          },
                      ]}
                      stackTrailing
                      leading={<PersonAvatar name={name} id={p.id} image={p.image} />}
                      title={
                        <Link
                          to={personPath(p.id)}
                          className="hover:underline focus-visible:outline-2 focus-visible:outline-primary"
                        >
                          <Highlight text={name} query={query} />
                        </Link>
                      }
                      detail={p.name && p.email ? <Highlight text={p.email} query={query} /> : undefined}
                      trailing={
                        p.removedAt ? (
                          <Chip>Removed</Chip>
                        ) : (
                          <>
                            <span className="w-32 text-right max-sm:hidden">
                              <Time iso={p.createdAt} />
                            </span>
                            {p.role === "owner" || own ? (
                              <Chip tone="splash">
                                {ROLE_WORDS[p.role]}
                                {own ? ", you" : ""}
                              </Chip>
                            ) : (
                              <>
                                <div className="w-32 shrink-0">
                                  <Select
                                    size="sm"
                                    label={`Role of ${name}`}
                                    value={p.role as "admin" | "auditor" | "member"}
                                    disabled={setRole.isPending}
                                    onValueChange={(role) => setRole.mutate({ personId: p.id, role })}
                                    options={ROLE_OPTIONS}
                                  />
                                </div>
                                {can("people.remove") ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    aria-label={`Remove ${name}`}
                                    onClick={() => setRemoving({ id: p.id, name })}
                                  >
                                    Remove
                                  </Button>
                                ) : null}
                              </>
                            )}
                          </>
                        )
                      }
                    />
                  );
                })}
              </ul>
            ) : null}

            {nothingMatches ? (
              <p role="status" className="text-ui text-ink-muted">
                No one matches "{query.trim()}".
              </p>
            ) : filter === "pending" && pending.length === 0 ? (
              <EmptyState title="No pending invitations">Everyone you invited has joined.</EmptyState>
            ) : null}
          </div>
        )}
      </Loaded>
      <Outcome error={setRole.error ?? resend.error ?? revoke.error} />
      <Invite open={inviting} onOpenChange={setInviting} />
      <FormDialog
        open={resent !== null}
        onOpenChange={(o) => !o && setResent(null)}
        title="Invitation sent again"
      >
        {resent ? (
          <InviteResult result={resent.result} email={resent.email} onDone={() => setResent(null)} />
        ) : null}
      </FormDialog>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke the invitation to ${revoking?.email ?? "this person"}?`}
        confirmLabel="Revoke"
        danger
        pending={revoke.isPending}
        error={revoke.error}
        onConfirm={() =>
          revoking && revoke.mutate({ inviteId: revoking.id }, { onSuccess: () => setRevoking(null) })
        }
      >
        <p>Its link stops working at once. You can invite them again later.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove ${removing?.name ?? "this person"}?`}
        confirmLabel="Remove"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() =>
          removing && remove.mutate({ personId: removing.id }, { onSuccess: () => setRemoving(null) })
        }
      >
        <p>
          Their sessions and API keys end at once and they leave every space. Automations that run as them
          pause. Their history is kept.
        </p>
      </ConfirmDialog>
    </Page>
  );
}

/** Settings > People: the lists and invitations of a Server organization, or in Personal why there are none. */
export function PeoplePage() {
  const methods = useSignInMethods();
  if (methods.isPending) return null;
  if (methods.data?.personal)
    return (
      <Page title="People">
        <NeedsServerNotice />
      </Page>
    );
  return <ServerPeoplePage />;
}
