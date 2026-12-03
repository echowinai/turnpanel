import { ArrowTopRightOnSquareIcon, CheckIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { Dialog } from "radix-ui";
import { type FormEvent, useId, useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { useSession } from "../auth/session";
import { Button, field, floatLayer, IconButton } from "../design/button";
import { buttonLinkClass } from "../design/link-button";
import { StatusDot } from "../design/status-dot";
import { Actions, Step, Steps } from "../harnesses/HarnessLogin";
import { readLastSpace } from "../spaces/resume";
import { GithubDeviceSignIn } from "./GithubDeviceSignIn";
import { SavedAccounts } from "./SavedAccounts";

type GithubAccount = ToolOutput<"github.account">;

/** GitHub's page for a new classic token, with the scopes `gh auth login` asks for (and `workflow`) already ticked. */
export const CLASSIC_TOKEN_URL =
  "https://github.com/settings/tokens/new?description=TurnPanel&scopes=repo,read:org,gist,workflow";
/** GitHub's page for a new fine-grained token. */
export const FINE_GRAINED_TOKEN_URL = "https://github.com/settings/personal-access-tokens/new";

/** GitHub's mark. */
export function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className} fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** One line in words: who GitHub knows this person as, or that they are not signed in. */
export function githubWords(a: GithubAccount): string {
  if (!a.signedIn) return a.unavailable ?? "Not signed in";
  return a.login ? `Signed in as ${a.login}` : "Signed in";
}

function Done({ login, onClose }: { login: string; onClose: () => void }) {
  return (
    <div className="pop-in flex flex-col gap-5">
      <div role="status" className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--color-accent)_16%,var(--color-sheet))] text-accent-deep">
          <CheckIcon aria-hidden="true" className="size-5" />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-body font-semibold text-ink">You're signed in</p>
          <p className="break-words text-ui text-ink-muted">
            As <span className="font-medium text-ink">{login}</span>. Jobs use it for git and gh, including
            jobs already running.
          </p>
        </div>
      </div>
      <Actions>
        <Button variant="primary" onClick={onClose} autoFocus>
          Done
        </Button>
      </Actions>
    </div>
  );
}

/** How to make a personal access token, then a box for it. GitHub checks the token before it is kept. */
function TokenSteps({
  onSignedIn,
  onClose,
  newAccount = false,
  accountId,
}: {
  onSignedIn: () => void;
  onClose: () => void;
  /** Keep the token beside the account in use rather than replacing it. */
  newAccount?: boolean;
  accountId?: string;
}) {
  const save = useToolMutation("github.useToken");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();

  if (save.data) return <Done login={save.data.login} onClose={onClose} />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = value.trim();
    const problem = !trimmed
      ? "Paste your GitHub token."
      : /\s/.test(trimmed)
        ? "A token has no spaces in it. Copy only the token."
        : trimmed.length < 20
          ? "That token is too short. Copy the whole token."
          : null;
    setError(problem);
    if (problem) return;
    save.mutate(
      { token: trimmed, ...(newAccount ? { newAccount: true } : {}), ...(accountId ? { accountId } : {}) },
      { onSuccess: onSignedIn },
    );
  };

  return (
    <form noValidate className="fade-in flex flex-col gap-5" onSubmit={submit}>
      <Steps>
        <Step n={1} title="Make a token on GitHub">
          <a
            href={CLASSIC_TOKEN_URL}
            target="_blank"
            rel="noreferrer noopener"
            className={`${buttonLinkClass("primary")} self-start coarse:h-11`}
          >
            Open GitHub
            <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
          </a>
          <p className="text-micro text-ink-subtle">
            The page opens with the scopes jobs need already ticked: repo, read:org, gist and workflow. Choose
            when it expires, then press Generate token at the bottom.
          </p>
          <details className="text-micro text-ink-subtle">
            <summary className="cursor-pointer font-medium text-ink-muted">
              Rather use a fine-grained token?
            </summary>
            <p className="mt-1">
              Open{" "}
              <a
                href={FINE_GRAINED_TOKEN_URL}
                target="_blank"
                rel="noreferrer noopener"
                className="font-medium text-splash-ink underline"
              >
                fine-grained tokens
              </a>
              , pick the owner and the repositories jobs may use, and give Contents and Pull requests read and
              write (and Workflows to change Actions files). An organization may have to approve it first.
            </p>
          </details>
        </Step>
        <Step n={2} title="Copy the token">
          <p className="text-micro text-ink-subtle">
            GitHub shows it only once. It starts with ghp_ (or github_pat_ for a fine-grained one).
          </p>
        </Step>
        <Step n={3} title="Paste it here">
          <label htmlFor={fieldId} className="sr-only">
            Personal access token
          </label>
          <input
            id={fieldId}
            type="password"
            className={`${field} font-mono coarse:h-11`}
            value={value}
            placeholder="ghp_…"
            onChange={(e) => {
              setValue(e.target.value);
              if (error) setError(null);
            }}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error || save.error ? true : undefined}
            aria-describedby={`${fieldId}-hint`}
            disabled={save.isPending}
          />
          {error || save.error ? (
            <p id={`${fieldId}-hint`} role="alert" className="text-micro text-error-ink">
              {error ?? save.error?.message}
            </p>
          ) : (
            <p id={`${fieldId}-hint`} className="text-micro text-ink-subtle">
              TurnPanel checks it with GitHub and keeps it as your own GH_TOKEN secret. Nobody can see it.
            </p>
          )}
        </Step>
      </Steps>
      <Actions>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {save.isPending ? "Checking" : "Save token"}
        </Button>
      </Actions>
    </form>
  );
}

/** Signing in to GitHub with a personal access token. */
export function GithubSignInDialog({
  open,
  onOpenChange,
  addAccount = false,
  preferToken = false,
  spaceId,
  accountId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Add another account, kept beside the one in use. */
  addAccount?: boolean;
  preferToken?: boolean;
  spaceId?: string;
  accountId?: string;
}) {
  const client = useQueryClient();
  const [attempt, setAttempt] = useState(0);
  const [tokenMode, setTokenMode] = useState<boolean | null>(null);
  const useToken = tokenMode ?? preferToken;
  const change = (next: boolean) => {
    // The next opening starts fresh.
    if (!next) {
      setAttempt((a) => a + 1);
      setTokenMode(null);
    }
    onOpenChange(next);
  };
  const signedIn = () => {
    void client.invalidateQueries({ queryKey: toolKey("github.account", null) });
    void client.invalidateQueries({ queryKey: ["tool", "accounts.list"] });
    void client.invalidateQueries({ queryKey: ["tool", "github.accounts"] });
  };

  return (
    <Dialog.Root open={open} onOpenChange={change}>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          className={`${floatLayer} pop-in fixed left-1/2 top-[12vh] z-50 flex max-h-[80vh] w-[min(30rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-5 overflow-y-auto rounded-lg p-6 focus:outline-none max-sm:bottom-0 max-sm:left-0 max-sm:top-auto max-sm:max-h-[88vh] max-sm:w-full max-sm:translate-x-0 max-sm:rounded-b-none max-sm:px-4 max-sm:pb-[calc(1.5rem+var(--safe-bottom))]`}
        >
          <div aria-hidden="true" className="mx-auto -mt-3 h-1 w-10 rounded-full bg-line sm:hidden" />
          <div className="flex items-start gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-md bg-well text-ink">
              <GithubMark className="size-6" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-0.5">
              <Dialog.Title className="font-display text-h3 font-semibold text-ink">
                {addAccount ? "Add a GitHub account" : "Sign in to GitHub"}
              </Dialog.Title>
              <Dialog.Description className="text-ui text-ink-muted">
                {useToken
                  ? "Enter a personal access token for git and gh. TurnPanel stores it securely."
                  : "For git and gh in your jobs. Approve on GitHub without copying a token."}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <IconButton label="Close" className="-mr-2 -mt-2 shrink-0 coarse:size-11">
                <XMarkIcon aria-hidden="true" className="size-5" />
              </IconButton>
            </Dialog.Close>
          </div>
          {spaceId && !useToken ? (
            <GithubDeviceSignIn
              key={attempt}
              spaceId={spaceId}
              newAccount={addAccount}
              accountId={accountId}
              onSignedIn={signedIn}
            />
          ) : (
            <TokenSteps
              key={attempt}
              onSignedIn={signedIn}
              onClose={() => change(false)}
              newAccount={addAccount}
              accountId={accountId}
            />
          )}
          {spaceId ? (
            <Button
              variant="ghost"
              size="sm"
              className="self-start text-ink-subtle"
              onClick={() => setTokenMode(!useToken)}
            >
              {useToken ? "Use device sign-in" : "Use a personal access token instead"}
            </Button>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * A person's GitHub account (secrets.md §6). Their own: sign in, sign out. An admin looking at someone else's sees
 * whether they are signed in (never as whom) and can remove it.
 */
export function GithubAccountCard({ personId, self }: { personId: string; self: boolean }) {
  const client = useQueryClient();
  const account = useTool("github.account", self ? {} : { personId });
  const signOut = useToolMutation("github.signOut", {
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "github.account"] }),
  });
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const a = account.data;
  if (account.isError || !a || (!self && !a.signedIn)) return null;
  const canSignIn = self && !a.unavailable;

  return (
    <section
      aria-labelledby="profile-github"
      className="flex flex-col gap-3 rounded-md bg-well p-4 [&_.bg-well]:!bg-sheet"
    >
      <div>
        <h2 id="profile-github" className="font-display text-h3 font-semibold">
          GitHub
        </h2>
        <p className="mt-1 max-w-[60ch] text-micro text-ink-subtle">
          {self
            ? "Sign in once and git and gh in your jobs and terminals, in any space, act as you. TurnPanel keeps the token as your own GH_TOKEN secret and never shows it."
            : "Whether they are signed in to GitHub. The account is theirs alone."}
        </p>
      </div>
      <div className="flex min-h-12 flex-wrap items-center gap-3 rounded-sm px-1 py-2">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-well text-ink">
          <GithubMark className="size-5" />
        </span>
        <div className="flex min-w-0 flex-1 basis-48 flex-col">
          <span className="text-ui font-semibold text-ink">{a.name ?? "GitHub"}</span>
          <span className="flex items-center gap-1.5 break-words text-micro text-ink-subtle">
            <StatusDot look={a.signedIn ? "ok" : "off"} small />
            {githubWords(a)}
          </span>
          {self && a.signedIn && (
            <span className="text-micro text-ink-subtle">
              {a.scopes === null
                ? "Permissions: check the token’s repository access on GitHub."
                : `Scopes: ${a.scopes.join(", ") || "none"}`}
              {a.expiresAt ? ` Expires: ${a.expiresAt}.` : " GitHub did not report an expiry."}
              {a.warnings.map((warning) => (
                <span key={warning} className="block">
                  {warning}
                </span>
              ))}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canSignIn ? (
            <Button
              size="sm"
              variant={a.signedIn ? "ghost" : "tonal"}
              aria-label={a.signedIn ? "Sign in to GitHub again" : "Sign in to GitHub"}
              onClick={() => {
                setAdding(false);
                setOpen(true);
              }}
            >
              {a.signedIn ? "Sign in again" : "Sign in"}
            </Button>
          ) : null}
          {a.signedIn ? (
            <Button
              size="sm"
              variant="ghost"
              className="!text-error-ink"
              aria-label={self ? "Sign out of GitHub" : "Remove GitHub sign-in"}
              disabled={signOut.isPending}
              onClick={() => signOut.mutate(self ? {} : { personId })}
            >
              {self ? "Sign out" : "Remove"}
            </Button>
          ) : null}
        </div>
      </div>
      {canSignIn && a.signedIn ? (
        <div className="pl-12 max-sm:pl-1">
          <SavedAccounts
            service="github"
            label="GitHub"
            onAdd={() => {
              setAdding(true);
              setOpen(true);
            }}
            onSignInAgain={() => {
              setAdding(false);
              setOpen(true);
            }}
          />
        </div>
      ) : null}
      {signOut.error ? (
        <p role="alert" className="text-micro text-error-ink">
          {signOut.error.message}
        </p>
      ) : null}
      {canSignIn ? (
        <GithubSignInDialog
          open={open}
          addAccount={adding}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setAdding(false);
          }}
        />
      ) : null}
    </section>
  );
}

/** The former profile location points to GitHub on the space's Integrations page. */
export function GithubIntegrationsLink() {
  const spaces = useTool("spaces.list", {});
  const me = useSession().data;
  const route = useParams();
  const selectedId = route.spaceId ?? (me ? readLastSpace(me.id) : null);
  const space = spaces.data?.items.find((item) => item.id === selectedId) ?? spaces.data?.items[0];
  return space ? (
    <Link to={`/spaces/${space.id}/settings/integrations`} className="text-ui text-splash-ink underline">
      Manage GitHub accounts in Integrations
    </Link>
  ) : (
    <p className="text-ui text-ink-muted">Open a space to manage GitHub in Integrations.</p>
  );
}

export function GithubSettingsRedirect() {
  const spaces = useTool("spaces.list", {});
  const me = useSession().data;
  const route = useParams();
  const selectedId = route.spaceId ?? (me ? readLastSpace(me.id) : null);
  const space = spaces.data?.items.find((item) => item.id === selectedId) ?? spaces.data?.items[0];
  if (space) return <Navigate to={`/spaces/${space.id}/settings/integrations`} replace />;
  return (
    <p className="text-ui text-ink-muted">
      {spaces.isPending ? "Loading spaces" : "Open a space to manage GitHub in Integrations."}
    </p>
  );
}
