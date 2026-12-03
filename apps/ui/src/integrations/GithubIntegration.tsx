import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { ConfirmDialog, Group } from "../design/kit";
import { GithubMark, GithubSignInDialog } from "../people/GithubAccountCard";
import { useSpace } from "../spaces/SpaceLayout";

export function GithubAccountSelection() {
  const space = useSpace();
  const can = useCan(space);
  const client = useQueryClient();
  const accounts = useTool("github.accounts", {});
  const selection = useTool("github.selection.get", {}, { space: space.id });
  const save = useToolMutation("github.selection.set", {
    space: space.id,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "github.selection.get", space.id] });
      void client.invalidateQueries({ queryKey: ["tool", "github.status", space.id] });
    },
  });
  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-ui text-ink-muted">
        GitHub account for this space
        <select
          aria-label="GitHub account for this space"
          className={field}
          disabled={!selection.data || save.isPending}
          value={selection.data?.shared ? "shared" : (selection.data?.accountId ?? "")}
          onChange={(e) => save.mutate({ accountId: e.target.value || null, shared: false })}
        >
          <option value="">Default (your account or the shared space account)</option>
          {selection.data?.shared ? <option value="shared">Shared space account</option> : null}
          {accounts.data?.items.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name ?? a.login} · {a.host}
            </option>
          ))}
        </select>
      </label>
      <p className="text-micro text-ink-subtle">
        Applies to your next git or gh command, including running jobs. Other members keep their own
        selection.
      </p>
      {can("github.selection.set", { shared: true }) ? (
        <details className="text-micro text-ink-subtle">
          <summary className="cursor-pointer">Shared bot account (admin)</summary>
          <p className="my-2">
            Publishing one of your accounts allows members without a personal selection to use it in this
            space.
          </p>
          <select
            aria-label="Publish shared GitHub account"
            className={field}
            value=""
            disabled={save.isPending}
            onChange={(e) => {
              if (e.target.value) save.mutate({ accountId: e.target.value, shared: true });
            }}
          >
            <option value="">Choose an account to share</option>
            {accounts.data?.items.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name ?? a.login}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="ghost"
            disabled={save.isPending}
            onClick={() => save.mutate({ accountId: null, shared: true })}
          >
            Stop sharing
          </Button>
        </details>
      ) : null}
      {save.error || selection.error ? (
        <p role="alert" className="text-micro text-error-ink">
          {save.error?.message ?? selection.error?.message}
        </p>
      ) : null}
    </div>
  );
}

export function GithubIntegration() {
  const space = useSpace();
  const client = useQueryClient();
  const accounts = useTool("github.accounts", {});
  const [dialog, setDialog] = useState<{ kind: "add" | "reconnect"; id?: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState("");
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["tool", "github.accounts"] });
    void client.invalidateQueries({ queryKey: ["tool", "accounts.list"] });
  };
  const update = useToolMutation("accounts.update", {
    onSuccess: () => {
      setRenaming(null);
      refresh();
    },
  });
  const remove = useToolMutation("accounts.remove", {
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
  });
  const switchAccount = useToolMutation("accounts.switch", { onSuccess: refresh });
  const busy = update.isPending || remove.isPending || switchAccount.isPending;
  return (
    <Group title="GitHub">
      <p className="text-ui text-ink-muted">
        Connect accounts for git and GitHub CLI, then choose which this space uses.
      </p>
      {accounts.isPending ? (
        <p role="status" className="text-ui text-ink-muted">
          Loading GitHub accounts
        </p>
      ) : null}
      {accounts.error ? (
        <p role="alert" className="text-ui text-error-ink">
          {accounts.error.message}
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {accounts.data?.items.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-3 rounded-md bg-well p-3">
            {a.avatarUrl ? (
              <img src={a.avatarUrl} alt="" className="size-9 rounded-full" referrerPolicy="no-referrer" />
            ) : (
              <GithubMark className="size-9" />
            )}
            <div className="min-w-0 flex-1 basis-48">
              <p className="text-ui font-semibold">{a.name ?? a.login}</p>
              <p className="text-micro text-ink-subtle">
                {a.login} · {a.host} · {a.method === "device" ? "Device sign-in" : "Token"} ·{" "}
                {a.expiresAt && new Date(a.expiresAt).getTime() < Date.now() ? "Expired" : "Connected"}
                {a.active ? " · Default" : ""}
              </p>
              <p className="text-micro text-ink-subtle">
                {a.scopes
                  ? `Scopes: ${a.scopes.join(", ") || "none"}`
                  : "Permissions: check repository access on GitHub"}
              </p>
              {renaming === a.id ? (
                <form
                  className="mt-2 flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    update.mutate({ service: "github", accountId: a.id, name: name.trim() || null });
                  }}
                >
                  <input
                    aria-label="Account name"
                    className={field}
                    maxLength={60}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <Button type="submit" size="sm" disabled={busy}>
                    Save
                  </Button>
                  <Button size="sm" onClick={() => setRenaming(null)}>
                    Cancel
                  </Button>
                </form>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-1">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setRenaming(a.id);
                  setName(a.name ?? "");
                }}
              >
                Rename
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setDialog({ kind: "reconnect", id: a.id })}
              >
                Reconnect
              </Button>
              {!a.active ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => switchAccount.mutate({ service: "github", accountId: a.id })}
                >
                  Make default
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(a.id)}>
                Remove
              </Button>
              {a.method === "token" && accounts.data?.deviceAvailable ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDialog({ kind: "reconnect", id: a.id })}
                >
                  Switch to device sign-in
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      <Button variant="tonal" onClick={() => setDialog({ kind: "add" })}>
        {accounts.data?.items.length ? "Add account" : "Connect GitHub"}
      </Button>
      <GithubAccountSelection />
      {remove.error || update.error || switchAccount.error ? (
        <p role="alert" className="text-ui text-error-ink">
          {remove.error?.message ?? update.error?.message ?? switchAccount.error?.message}
        </p>
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title="Remove GitHub account?"
        confirmLabel="Remove account"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          if (removing) remove.mutate({ service: "github", accountId: removing });
        }}
      >
        <p>
          Spaces that explicitly use this account will need another selection. Shared spaces return to each
          member's default. You can reconnect later.
        </p>
      </ConfirmDialog>
      <GithubSignInDialog
        preferToken={accounts.data?.deviceAvailable === false}
        open={dialog !== null}
        addAccount={dialog?.kind === "add"}
        accountId={dialog?.id}
        spaceId={space.id}
        onOpenChange={(open) => {
          if (!open) {
            setDialog(null);
            refresh();
          }
        }}
      />
    </Group>
  );
}
