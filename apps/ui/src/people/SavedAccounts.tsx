import { EllipsisHorizontalIcon, PlusIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field, IconButton } from "../design/button";
import { Check, Switch } from "../design/controls";
import { useRowMenu } from "../design/row-menu";
import { ActiveBadge, refreshAccountViews } from "../harnesses/accounts-live";

type Account = ToolOutput<"accounts.list">["items"][number];

/** What an account goes by: the person's name for it, who the service knows it as, or its place in the list. */
export function savedAccountName(a: Pick<Account, "name" | "accountLabel" | "position">): string {
  return a.name ?? a.accountLabel ?? `Account ${a.position + 1}`;
}

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function RenameForm({
  account,
  onSave,
  onCancel,
  busy,
}: {
  account: Account;
  onSave: (name: string | null) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [value, setValue] = useState(account.name ?? "");
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSave(value.trim() || null);
  };
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
      <label htmlFor={id} className="sr-only">
        Name for {savedAccountName(account)}
      </label>
      <input
        id={id}
        className={`${field} h-8 max-w-56 coarse:h-11`}
        value={value}
        maxLength={60}
        placeholder={account.accountLabel ?? `Account ${account.position + 1}`}
        onChange={(e) => setValue(e.target.value)}
        // biome-ignore lint/a11y/noAutofocus: the field appears because the person asked to rename.
        autoFocus
      />
      <Button size="sm" type="submit" variant="tonal" disabled={busy}>
        Save
      </Button>
      <Button size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

/** One saved account: its name (Active on the one in use) and what matters about it, Use, and a menu for the rest. */
function AccountRow({
  account: a,
  index,
  count,
  rotationOn,
  busy,
  renaming,
  onRename,
  onRenamed,
  onCancelRename,
  onSwitch,
  onSignInAgain,
  onMove,
  onRotation,
  onRemove,
}: {
  account: Account;
  index: number;
  count: number;
  rotationOn: boolean;
  busy: boolean;
  renaming: boolean;
  onRename: () => void;
  onRenamed: (name: string | null) => void;
  onCancelRename: () => void;
  onSwitch: () => void;
  onSignInAgain: () => void;
  onMove: (position: number) => void;
  onRotation: (rotation: boolean) => void;
  onRemove: () => void;
}) {
  const name = savedAccountName(a);
  const now = new Date().toISOString();
  const out = a.limitedUntil && a.limitedUntil > now ? a.limitedUntil : null;
  const menu = useRowMenu(`${name} actions`, () => [
    { kind: "action", id: "again", label: "Sign in again", onSelect: onSignInAgain },
    { kind: "action", id: "rename", label: "Rename", onSelect: onRename },
    index > 0 && { kind: "action", id: "up", label: "Move up", onSelect: () => onMove(index - 1) },
    index < count - 1 && {
      kind: "action",
      id: "down",
      label: "Move down",
      onSelect: () => onMove(index + 1),
    },
    rotationOn && {
      kind: "action",
      id: "rotation",
      label: a.rotation ? "Leave out of automatic switching" : "Include in automatic switching",
      onSelect: () => onRotation(!a.rotation),
    },
    { kind: "separator" },
    { kind: "action", id: "remove", label: "Remove", tone: "danger", onSelect: onRemove },
  ]);
  // What matters about it, in as few words as possible: who the service knows it as, then any state.
  const detail = [
    a.name && a.accountLabel ? a.accountLabel : null,
    out ? `Out of usage until about ${time(out)}` : null,
    a.billsExtra ? "Bills extra usage" : null,
    rotationOn && !a.rotation ? "Not switched to" : null,
  ].filter(Boolean);
  return (
    <li
      {...menu.props}
      aria-current={a.active ? "true" : undefined}
      className="flex min-h-11 items-center gap-2.5 rounded-sm px-2 py-1.5 hover:bg-wash coarse:min-h-14"
    >
      {renaming ? (
        <div className="min-w-0 flex-1">
          <RenameForm account={a} busy={busy} onCancel={onCancelRename} onSave={onRenamed} />
        </div>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              {/* A long address truncates, whole on hover. */}
              <span className="min-w-0 truncate text-ui font-medium text-ink" title={name}>
                {name}
              </span>
              {a.active ? <ActiveBadge /> : null}
            </div>
            {detail.length ? (
              <div
                className={`truncate text-micro ${out ? "text-warning-ink" : "text-ink-subtle"}`}
                title={detail.join(" · ")}
              >
                {detail.join(" · ")}
              </div>
            ) : null}
          </div>
          {a.active ? null : (
            <Button size="sm" variant="ghost" aria-label={`Use ${name}`} disabled={busy} onClick={onSwitch}>
              Use
            </Button>
          )}
          <IconButton
            label={`More for ${name}`}
            className="!size-8 coarse:!size-11"
            disabled={busy}
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              menu.openAt({ x: box.left, y: box.bottom });
            }}
          >
            <EllipsisHorizontalIcon aria-hidden="true" className="size-5" />
          </IconButton>
        </>
      )}
      {menu.menu}
    </li>
  );
}

/**
 * A person's several accounts with one harness or GitHub (harnesses.md §6, "Several accounts"): which is in use,
 * switching, naming, ordering, removing, signing one in again, and automatic switching when one runs out. Shown
 * under the service's row on the person's own profile; the parent sets its indent. With one account it offers only
 * to add another.
 */
export function SavedAccounts({
  service,
  label,
  onAdd,
  onSignInAgain,
}: {
  service: string;
  label: string;
  /** Opens the sign-in that adds an account. */
  onAdd: () => void;
  /** Opens the sign-in that replaces the account in use (the one just switched to). */
  onSignInAgain: () => void;
}) {
  const client = useQueryClient();
  const list = useTool("accounts.list", { service });
  const refresh = () => refreshAccountViews(client);
  const switchTo = useToolMutation("accounts.switch", { onSuccess: refresh });
  const update = useToolMutation("accounts.update", { onSuccess: refresh });
  const remove = useToolMutation("accounts.remove", { onSuccess: refresh });
  const rotation = useToolMutation("accounts.setRotation", { onSuccess: refresh });
  const [renaming, setRenaming] = useState<string | null>(null);
  const busy = switchTo.isPending || update.isPending || remove.isPending || rotation.isPending;
  const error = switchTo.error ?? update.error ?? remove.error ?? rotation.error;

  const data = list.data;
  if (!data) return null;
  const items = data.items;
  const several = items.length > 1;

  return (
    <div className="flex flex-col gap-1">
      {several ? (
        <ul aria-label={`${label} accounts`} className="flex flex-col">
          {items.map((a, i) => (
            <AccountRow
              key={a.id}
              account={a}
              index={i}
              count={items.length}
              rotationOn={data.rotation}
              busy={busy}
              renaming={renaming === a.id}
              onRename={() => setRenaming(a.id)}
              onCancelRename={() => setRenaming(null)}
              onRenamed={(value) =>
                update.mutate(
                  { service, accountId: a.id, name: value },
                  { onSuccess: () => setRenaming(null) },
                )
              }
              onSwitch={() => switchTo.mutate({ service, accountId: a.id })}
              onSignInAgain={() =>
                a.active
                  ? onSignInAgain()
                  : switchTo.mutate({ service, accountId: a.id }, { onSuccess: () => onSignInAgain() })
              }
              onMove={(position) => update.mutate({ service, accountId: a.id, position })}
              onRotation={(value) => update.mutate({ service, accountId: a.id, rotation: value })}
              onRemove={() => remove.mutate({ service, accountId: a.id })}
            />
          ))}
        </ul>
      ) : null}
      {several ? (
        <div className="flex flex-col gap-2 rounded-sm px-2 py-2">
          <div className="flex items-center gap-3">
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-ui text-ink">Switch automatically when one runs out</span>
              <span className="text-micro text-ink-subtle">
                Moves to the next account in this order, never in the middle of something unsafe to repeat.
              </span>
            </div>
            <Switch
              label={`Switch ${label} accounts automatically`}
              checked={data.rotation}
              disabled={busy}
              onCheckedChange={(enabled) => rotation.mutate({ service, enabled })}
            />
          </div>
          {data.rotation && service !== "github" ? (
            <Check
              label="Also switch to accounts that bill extra usage"
              checked={data.allowPaidUsage}
              disabled={busy}
              onCheckedChange={(allowPaidUsage) =>
                rotation.mutate({ service, enabled: true, allowPaidUsage })
              }
            />
          ) : null}
        </div>
      ) : null}
      <div>
        <Button size="sm" variant="ghost" aria-label={`Add another ${label} account`} onClick={onAdd}>
          <PlusIcon aria-hidden="true" className="size-4" />
          Add account
        </Button>
      </div>
      {error ? (
        <p role="alert" className="px-2 text-micro text-error-ink">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}
