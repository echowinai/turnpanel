import { EllipsisHorizontalIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, IconButton } from "../design/button";
import { useRowMenu } from "../design/row-menu";
import { StatusDot } from "../design/status-dot";
import { HarnessSignInButton, HarnessSignInDialog, type SignInHarness } from "../harnesses/HarnessLogin";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { SavedAccounts } from "./SavedAccounts";

type HarnessAccount = ToolOutput<"harnesses.accounts">["items"][number];

/** One line in words: who the harness knows this person as, or that they are not signed in. */
export function accountWords(a: HarnessAccount): string {
  if (a.accountScope === "space") return "Signed in per space, from each space's Tools page";
  if (a.state === "signed_in") {
    if (a.method === "api_key") return "Signed in with an API key";
    return a.accountLabel ? `Signed in as ${a.accountLabel}` : "Signed in";
  }
  if (a.state === "pending") return "Signing in";
  return "Not signed in";
}

/** Whether the person can keep several accounts with this harness: a sign-in TurnPanel keeps for every space. */
function takesSeveral(a: HarnessAccount): boolean {
  return a.accountScope === "person" && a.state === "signed_in" && a.method === "sign_in";
}

const signInHarness = (a: HarnessAccount): SignInHarness => ({
  id: a.harness,
  label: a.label,
  loginFlow: a.loginFlow as SignInHarness["loginFlow"],
  accountScope: a.accountScope,
});

/** One harness: its mark, name and state in words, Sign in while it needs one, and a menu for the rest. */
function HarnessRow({
  account: a,
  self,
  busy,
  onSignInAgain,
  onSignOut,
  children,
}: {
  account: HarnessAccount;
  self: boolean;
  busy: boolean;
  onSignInAgain: () => void;
  onSignOut: () => void;
  children?: ReactNode;
}) {
  const signedIn = a.state === "signed_in";
  const person = a.accountScope === "person";
  const canSignIn = self && person && Boolean(a.signInSpace);
  const menu = useRowMenu(
    `${a.label} actions`,
    () => [
      { kind: "action", id: "again", label: "Sign in again", onSelect: onSignInAgain },
      { kind: "separator" },
      { kind: "action", id: "out", label: "Sign out", tone: "danger", onSelect: onSignOut },
    ],
    self && canSignIn && signedIn,
  );
  const detail =
    self && person && !a.signInSpace && !signedIn
      ? `Install ${a.label} in a space to sign in`
      : accountWords(a);
  return (
    <li {...menu.props} className="flex flex-col gap-1 rounded-sm bg-sheet p-2">
      <div className="flex min-h-11 items-center gap-3 px-1">
        <HarnessLogo id={a.harness} label={a.label} className="size-5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-ui font-semibold text-ink">{a.label}</div>
          <div className="flex min-w-0 items-center gap-1.5 text-micro text-ink-subtle">
            {person ? <StatusDot look={signedIn ? "ok" : "off"} small /> : null}
            <span className="truncate" title={detail}>
              {detail}
            </span>
          </div>
        </div>
        {canSignIn && !signedIn && a.signInSpace ? (
          <HarnessSignInButton
            size="sm"
            variant="tonal"
            label="Sign in"
            aria-label={`Sign in to ${a.label}`}
            spaceId={a.signInSpace.id}
            spaceName={a.signInSpace.name}
            harness={signInHarness(a)}
            login={{ state: a.state, accountLabel: a.accountLabel, apiKey: a.method === "api_key" }}
          />
        ) : null}
        {self && canSignIn && signedIn ? (
          <IconButton
            label={`More for ${a.label}`}
            className="!size-8 coarse:!size-11"
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              menu.openAt({ x: box.left, y: box.bottom });
            }}
          >
            <EllipsisHorizontalIcon aria-hidden="true" className="size-5" />
          </IconButton>
        ) : null}
        {/* Signed in without a space to sign in again from (or an API key): Sign out is the one thing to do. */}
        {self && person && signedIn && !canSignIn ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Sign out of ${a.label}`}
            disabled={busy}
            onClick={onSignOut}
          >
            Sign out
          </Button>
        ) : null}
        {!self && person && signedIn ? (
          <Button
            size="sm"
            variant="ghost"
            className="!text-error-ink"
            aria-label={`Remove ${a.label} sign-in`}
            disabled={busy}
            onClick={onSignOut}
          >
            Remove
          </Button>
        ) : null}
      </div>
      {children ? <div className="pl-7">{children}</div> : null}
      {menu.menu}
    </li>
  );
}

/**
 * A person's harness accounts. Their own: sign in, sign out, and their several accounts with one. An admin looking
 * at someone else's sees the state only (never an account name) and can remove a sign-in.
 */
export function HarnessAccountsCard({ personId, self }: { personId: string; self: boolean }) {
  const client = useQueryClient();
  const input = self ? {} : { personId };
  const accounts = useTool("harnesses.accounts", input);
  const logout = useToolMutation("harnesses.logout", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "harnesses.accounts"] });
      void client.invalidateQueries({ queryKey: ["tool", "harnesses.list"] });
    },
  });
  const [dialog, setDialog] = useState<{ account: HarnessAccount; add: boolean } | null>(null);
  const items = accounts.data?.items.filter((a) => a.loginFlow !== "none") ?? [];
  if (accounts.isError || items.length === 0) return null;

  return (
    <section
      aria-labelledby="profile-accounts"
      className="flex flex-col gap-3 rounded-md bg-well p-4 [&_.bg-well]:!bg-sheet"
    >
      <div>
        <h2 id="profile-accounts" className="font-display text-h3 font-semibold">
          Harness accounts
        </h2>
        <p className="mt-1 max-w-[60ch] text-micro text-ink-subtle">
          {self
            ? "Sign in once for every space. TurnPanel keeps the sign-in and never shows it."
            : "Whether they are signed in. Account names stay theirs."}
        </p>
      </div>
      <ul aria-label="Harness accounts" className="flex flex-col gap-1">
        {items.map((a) => (
          <HarnessRow
            key={a.harness}
            account={a}
            self={self}
            busy={logout.isPending}
            onSignInAgain={() => setDialog({ account: a, add: false })}
            onSignOut={() => logout.mutate({ harness: a.harness, ...(self ? {} : { personId }) })}
          >
            {self && a.signInSpace && takesSeveral(a) ? (
              <SavedAccounts
                service={a.harness}
                label={a.label}
                onAdd={() => setDialog({ account: a, add: true })}
                onSignInAgain={() => setDialog({ account: a, add: false })}
              />
            ) : null}
          </HarnessRow>
        ))}
      </ul>
      {dialog?.account.signInSpace ? (
        <HarnessSignInDialog
          open
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
          spaceId={dialog.account.signInSpace.id}
          spaceName={dialog.account.signInSpace.name}
          harness={signInHarness(dialog.account)}
          fresh={!dialog.add}
          addAccount={dialog.add}
          login={{
            state: dialog.account.state,
            accountLabel: dialog.account.accountLabel,
            apiKey: !dialog.add && dialog.account.method === "api_key",
          }}
        />
      ) : null}
      {logout.error ? (
        <p role="alert" className="text-micro text-error-ink">
          {logout.error.message}
        </p>
      ) : null}
    </section>
  );
}
