import { ArrowTopRightOnSquareIcon, CheckIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { HARNESS_CATALOGUE, type HarnessCatalogueEntry } from "@turnpanel/api";
import { Dialog } from "radix-ui";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button, type ButtonProps, field, floatLayer, IconButton } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { Callout, RadioGroup } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { StatusDot } from "../design/status-dot";
import { savedAccountName } from "../people/SavedAccounts";
import { ActiveBadge, refreshAccountViews } from "./accounts-live";
import { HarnessLogo } from "./HarnessLogo";
import { accountWhere, type HarnessInfo, myLogin } from "./harness";

/**
 * Signing in to a harness (screens.md §4, §5; harnesses.md §6): one dialog, a bottom sheet on phones, with the
 * harness's mark, name and the account it signs in with, then the steps its own sign-in needs. Device-code
 * flows show the code to copy and the page to enter it on; copy-code flows the page and a box for the code it
 * gives back; local-callback flows say where the page returns to; API-key harnesses take a key as the
 * person's own secret. It checks with `harnesses.loginStatus` every few seconds until the harness says yes.
 */

/**
 * What the dialog needs of a harness: a `harnesses.list` row fits, and so does a row of the person's
 * `harnesses.accounts` (which has no per-member `logins`; `login` carries the state then).
 */
export type SignInHarness = Pick<HarnessInfo, "id" | "label" | "loginFlow"> & {
  accountScope?: "person" | "space" | undefined;
  logins?: HarnessInfo["logins"] | undefined;
};

/** The person's current sign-in, for callers that don't hand over the list row. */
export type CurrentLogin = { state: string; accountLabel: string | null; apiKey?: boolean | undefined };

const usesKey = (login: CurrentLogin | { accountLabel: string | null } | undefined): boolean | undefined =>
  login && "apiKey" in login ? login.apiKey : undefined;

const catalogueEntry = (id: string): HarnessCatalogueEntry | undefined =>
  HARNESS_CATALOGUE.find((h) => h.id === id);

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** "14:05" until `at`, or null once it has passed. */
function useCountdown(at: string | null | undefined): { left: string | null; over: boolean } {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!at) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [at]);
  if (!at) return { left: null, over: false };
  const ms = Date.parse(at) - now;
  if (!Number.isFinite(ms)) return { left: null, over: false };
  if (ms <= 0) return { left: null, over: true };
  const s = Math.ceil(ms / 1000);
  return { left: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`, over: false };
}

/** One numbered step: the number in a well circle, a short title, and what to do under it. */
export function Step({ n, title, children }: { n: number; title: string; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-well font-display text-micro font-semibold tabular-nums text-ink-muted"
      >
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
        <p className="text-ui font-semibold text-ink">{title}</p>
        {children}
      </div>
    </li>
  );
}

export function Steps({ children }: { children: ReactNode }) {
  return <ol className="m-0 flex list-none flex-col gap-5 p-0">{children}</ol>;
}

/** The sign-in page as a real link, so it opens in a new tab even where pop-ups are blocked. */
function OpenPage({ url, onOpen, primary = true }: { url: string; onOpen?: () => void; primary?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <a
        href={url}
        target="_blank"
        rel="noreferrer noopener"
        onClick={onOpen}
        className={`${buttonLinkClass(primary ? "primary" : "neutral")} coarse:h-11`}
      >
        Open sign-in page
        <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
      </a>
      <span className="truncate font-mono text-micro text-ink-subtle">{hostOf(url)}</span>
    </div>
  );
}

/** The device code, big enough to read across a desk, with Copy beside it. */
function CodeBox({ code }: { code: string }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2 rounded-md bg-well p-2 pl-4">
        <output
          aria-label="Your code"
          className="min-w-0 flex-1 select-all truncate font-mono text-[1.5rem] font-semibold leading-tight tracking-[0.12em] text-ink"
        >
          {code}
        </output>
        <Button
          size="sm"
          className="!bg-sheet"
          onClick={() =>
            void writeClipboard(code).then(
              () => setCopied("yes"),
              () => setCopied("no"),
            )
          }
        >
          {copied === "yes" ? (
            <>
              <CheckIcon aria-hidden="true" className="size-4" />
              Copied
            </>
          ) : (
            "Copy"
          )}
        </Button>
      </div>
      {copied === "no" ? (
        <p role="alert" className="text-micro text-error-ink">
          Your browser blocked copying. Select the code and copy it yourself.
        </p>
      ) : null}
    </div>
  );
}

/** The quiet line under the steps while the harness waits: a working ring, the words, and the time left. */
function Waiting({ words, left }: { words: string; left: string | null }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md bg-well px-4 py-3">
      <p role="status" className="flex items-center gap-2 text-ui text-ink-muted">
        <StatusDot look="running" small />
        {words}
      </p>
      {left ? (
        <p className="font-mono text-micro tabular-nums text-ink-subtle">
          <span className="font-sans">Expires in </span>
          {left}
        </p>
      ) : null}
    </div>
  );
}

function Done({
  harness,
  account,
  onClose,
  onStartJob,
}: {
  harness: SignInHarness;
  account: string | null;
  onClose: () => void;
  onStartJob?: (() => void) | undefined;
}) {
  const where = harness.accountScope === "space" ? "in this space" : "in every space";
  return (
    <div className="pop-in flex flex-col gap-5">
      <div role="status" className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--color-accent)_16%,var(--color-sheet))] text-accent-deep">
          <CheckIcon aria-hidden="true" className="size-5" />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-body font-semibold text-ink">You're signed in</p>
          {account ? (
            <p className="break-words text-ui text-ink-muted">
              As <span className="font-medium text-ink">{account}</span>. {harness.label} can start jobs for
              you {where} now.
            </p>
          ) : (
            <p className="text-ui text-ink-muted">
              {harness.label} can start jobs for you {where} now.
            </p>
          )}
        </div>
      </div>
      <Actions>
        {onStartJob ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            <Button variant="primary" onClick={onStartJob} autoFocus>
              Start a job
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={onClose} autoFocus>
            Done
          </Button>
        )}
      </Actions>
    </div>
  );
}

export function Actions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2 max-sm:[&>*]:flex-1">{children}</div>;
}

function Failed({
  title,
  message,
  onRetry,
  onClose,
  tone = "danger",
}: {
  tone?: "danger" | "warning";
  title: string;
  message: string;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <div className="fade-in flex flex-col gap-5">
      <Callout tone={tone} role="alert" title={title}>
        <span className="whitespace-pre-wrap break-words">{message}</span>
      </Callout>
      <Actions>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button variant="primary" onClick={onRetry} autoFocus>
          Try again
        </Button>
      </Actions>
    </div>
  );
}

/** A code from a sign-in page is one unbroken string; spaces inside mean part of the page came with it. */
export function codeProblem(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed) return "Paste the code from the sign-in page.";
  if (/\s/.test(trimmed)) return "That isn't a single code. Copy only the code the page shows.";
  if (trimmed.length < 6) return "That code is too short. Copy the whole code.";
  return null;
}

/** A browser sign-in: device code, copy code or local callback. Starts as soon as it mounts. */
function BrowserFlow({
  spaceId,
  harness,
  entry,
  onSignedIn,
  onRetry,
  onClose,
  onStartJob,
  onUseKey,
  newAccount = false,
}: {
  spaceId: string;
  harness: SignInHarness;
  entry: HarnessCatalogueEntry | undefined;
  /** Add the account beside the one in use rather than replacing it. */
  newAccount?: boolean;
  onSignedIn: (account: string | null) => void;
  onRetry: () => void;
  onClose: () => void;
  onStartJob?: (() => void) | undefined;
  /** Offered when the harness also takes an API key (Codex): switches the dialog to the key form. */
  onUseKey?: (() => void) | undefined;
}) {
  const start = useToolMutation("harnesses.login", { space: spaceId });
  const finish = useToolMutation("harnesses.login", { space: spaceId });
  const begun = useRef(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const codeId = useId();
  const started = start.data;
  const loginId = started?.loginId;
  const countdown = useCountdown(started?.expiresAt);

  useEffect(() => {
    if (begun.current) return;
    begun.current = true;
    start.mutate({ harness: harness.id, ...(newAccount ? { newAccount: true } : {}) });
  }, [start, harness.id, newAccount]);

  const finished = finish.data?.state;
  const status = useTool(
    "harnesses.loginStatus",
    { harness: harness.id, ...(loginId ? { loginId } : {}) },
    {
      space: spaceId,
      enabled: Boolean(loginId) && finished !== "signed_out" && !countdown.over,
      refetchInterval: (q) => (q.state.data?.state === "pending" || !q.state.data ? 3000 : false),
      refetchOnWindowFocus: "always",
      staleTime: 0,
      gcTime: 0,
      retry: false,
    },
  );
  const done = status.data?.state === "signed_in" || finished === "signed_in";
  const account = status.data?.accountLabel ?? null;

  const reported = useRef(false);
  useEffect(() => {
    if (!done || reported.current) return;
    reported.current = true;
    onSignedIn(account);
  }, [done, account, onSignedIn]);

  // Coming back from the sign-in page with a code: the box is where it goes.
  useEffect(() => {
    if (!opened || started?.flow !== "copy_code") return;
    const onFocus = () => codeInput.current?.focus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [opened, started?.flow]);

  if (start.isError) {
    return (
      <Failed
        title={`${harness.label} couldn't start its sign-in`}
        message={start.error.message}
        onRetry={onRetry}
        onClose={onClose}
      />
    );
  }
  if (!started) {
    return (
      <div key="starting" className="fade-in flex flex-col gap-1 rounded-md bg-well px-4 py-3">
        <p role="status" className="flex items-center gap-2 text-ui text-ink">
          <StatusDot look="running" small />
          Starting {harness.label}'s sign-in
        </p>
        <p className="pl-[18px] text-micro text-ink-subtle">This takes a few seconds.</p>
      </div>
    );
  }
  if (done) return <Done harness={harness} account={account} onClose={onClose} onStartJob={onStartJob} />;

  const ended =
    finished === "signed_out"
      ? (finish.data?.instructions ?? "")
      : status.data?.state === "signed_out"
        ? (status.data.message ?? "The sign-in ended without signing you in.")
        : null;
  if (ended !== null) {
    return <Failed title="The sign-in didn't finish" message={ended} onRetry={onRetry} onClose={onClose} />;
  }
  if (countdown.over) {
    return (
      <Failed
        tone="warning"
        title="This sign-in expired"
        message={`Start again for a new ${started.userCode ? "code" : "link"}.`}
        onRetry={onRetry}
        onClose={onClose}
      />
    );
  }

  const withAccount = entry?.login.account ?? `your ${harness.label} account`;
  const url = started.url;
  const checkMessage = status.data?.message ?? null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem = codeProblem(code);
    setCodeError(problem);
    if (problem) {
      codeInput.current?.focus();
      return;
    }
    finish.mutate(
      { harness: harness.id, loginId: started.loginId, code: code.trim() },
      {
        onSuccess: (out) => {
          if (out.state === "signed_in") void status.refetch();
          if (out.state === "pending") {
            setCodeError(`${harness.label} didn't accept that code. Check it and paste it again.`);
            codeInput.current?.select();
          }
        },
      },
    );
  };

  return (
    <div key="waiting" className="fade-in flex flex-col gap-5">
      {started.flow === "device_code" ? (
        started.userCode ? (
          <Steps>
            <Step n={1} title="Copy your code">
              <CodeBox code={started.userCode} />
            </Step>
            <Step n={2} title="Enter it on the sign-in page">
              <p className="text-ui text-ink-muted">Sign in with {withAccount}, then enter the code.</p>
              {url ? <OpenPage url={url} /> : null}
            </Step>
          </Steps>
        ) : (
          <Steps>
            <Step n={1} title="Open the sign-in page">
              {url ? <OpenPage url={url} /> : null}
            </Step>
            <Step n={2} title={`Sign in with ${withAccount}`}>
              <p className="text-ui text-ink-muted">This window updates by itself when you're done.</p>
            </Step>
          </Steps>
        )
      ) : started.flow === "copy_code" ? (
        <Steps>
          <Step n={1} title="Open the sign-in page">
            <p className="text-ui text-ink-muted">Sign in with {withAccount}.</p>
            {url ? <OpenPage url={url} onOpen={() => setOpened(true)} primary={!opened} /> : null}
          </Step>
          <Step n={2} title="Paste the code it shows">
            <form noValidate className="flex flex-col gap-2" onSubmit={submit}>
              <label htmlFor={codeId} className="sr-only">
                Code from the sign-in page
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id={codeId}
                  ref={codeInput}
                  className={`${field} font-mono coarse:h-11`}
                  value={code}
                  placeholder="Paste the code here"
                  onChange={(e) => {
                    setCode(e.target.value);
                    if (codeError) setCodeError(null);
                  }}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={codeError ? true : undefined}
                  aria-describedby={codeError ? `${codeId}-error` : undefined}
                  disabled={finish.isPending}
                />
                <Button
                  type="submit"
                  variant={opened ? "primary" : "neutral"}
                  disabled={finish.isPending}
                  className="shrink-0 coarse:h-11"
                >
                  {finish.isPending ? "Checking code" : "Finish sign-in"}
                </Button>
              </div>
              {codeError || finish.error ? (
                <p id={`${codeId}-error`} role="alert" className="text-micro text-error-ink">
                  {codeError ?? finish.error?.message}
                </p>
              ) : null}
            </form>
          </Step>
        </Steps>
      ) : (
        <Steps>
          <Step n={1} title="Open the sign-in page">
            <p className="text-ui text-ink-muted">Sign in with {withAccount}.</p>
            {url ? <OpenPage url={url} /> : null}
          </Step>
          <Step n={2} title="Let it come back here">
            {started.callbackReachable === false ? (
              <Callout tone="warning">{started.instructions}</Callout>
            ) : (
              <p className="text-ui text-ink-muted">
                When you're done, the page sends your browser to{" "}
                {started.callbackPort ? (
                  <span className="font-mono text-micro text-ink">localhost:{started.callbackPort}</span>
                ) : (
                  "this machine"
                )}{" "}
                to finish. Keep this window open; it updates by itself.
              </p>
            )}
          </Step>
        </Steps>
      )}
      {checkMessage ? <Callout tone="warning">{checkMessage}</Callout> : null}
      {onUseKey ? (
        <p className="text-micro text-ink-subtle">
          <button type="button" onClick={onUseKey} className="font-medium text-splash-ink hover:underline">
            Use an API key instead
          </button>
        </p>
      ) : null}
      <Waiting
        words={
          finish.isPending
            ? `Checking the code with ${harness.label}`
            : started.flow === "copy_code"
              ? "Waiting for your code"
              : "Waiting for you to finish"
        }
        left={countdown.left}
      />
    </div>
  );
}

/** An API-key harness: the key goes in as the person's own secret, sent only to the provider's hosts. */
function KeyFlow({
  spaceId,
  harness,
  entry,
  onSignedIn,
  onClose,
  onStartJob,
}: {
  spaceId: string;
  harness: SignInHarness;
  entry: HarnessCatalogueEntry | undefined;
  onSignedIn: (account: string | null) => void;
  onClose: () => void;
  onStartJob?: (() => void) | undefined;
}) {
  const keys = entry?.login.apiKeys ?? [];
  const [provider, setProvider] = useState(keys[0]?.env ?? "");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const save = useToolMutation("secrets.set", { space: spaceId });
  const check = useTool(
    "harnesses.loginStatus",
    { harness: harness.id },
    { space: spaceId, enabled: false, retry: false, gcTime: 0 },
  );
  const fieldId = useId();
  const key = keys.find((k) => k.env === provider) ?? keys[0];

  if (done) return <Done harness={harness} account={null} onClose={onClose} onStartJob={onStartJob} />;

  if (!key) {
    return (
      <div className="flex flex-col gap-5">
        <p className="text-ui text-ink-muted">
          {harness.label} signs in with an API key. Add the key as one of your own secrets, then check again.
        </p>
        <Actions>
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </Actions>
      </div>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = value.trim();
    const problem = !trimmed
      ? `Paste your ${key.label} API key.`
      : /\s/.test(trimmed)
        ? "A key has no spaces in it. Copy only the key."
        : trimmed.length < 12
          ? "That key is too short. Copy the whole key."
          : null;
    setError(problem);
    setNote(null);
    if (problem) return;
    try {
      await save.mutateAsync({
        name: key.env,
        owner: "person_workspace",
        value: trimmed,
        binding: { mode: "proxy", hosts: key.hosts as [string, ...string[]], placeholderEnv: key.env },
      });
    } catch {
      return;
    }
    setValue("");
    const result = await check.refetch();
    if (result.data?.state === "signed_in") {
      setDone(true);
      onSignedIn(null);
    } else {
      setNote(
        result.error?.message ??
          `Your key is saved, but ${harness.label} doesn't see it yet. It is used when your next job starts.`,
      );
    }
  };

  return (
    <form noValidate className="fade-in flex flex-col gap-5" onSubmit={(e) => void submit(e)}>
      {keys.length > 1 ? (
        <div className="flex flex-col gap-2">
          <p className="text-ui font-medium text-ink-muted">Provider</p>
          <RadioGroup
            label="Provider"
            variant="segmented"
            value={key.env}
            onValueChange={(v) => {
              setProvider(v);
              setError(null);
            }}
            options={keys.map((k) => ({ value: k.env, label: k.label }))}
            className="self-start"
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-2">
        <label htmlFor={fieldId} className="text-ui font-medium text-ink-muted">
          {key.label} API key
        </label>
        <input
          id={fieldId}
          type="password"
          className={`${field} font-mono coarse:h-11`}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${fieldId}-hint`}
          disabled={save.isPending || check.isFetching}
        />
        {error || save.error ? (
          <p id={`${fieldId}-hint`} role="alert" className="text-micro text-error-ink">
            {error ?? save.error?.message}
          </p>
        ) : (
          <p id={`${fieldId}-hint`} className="text-micro text-ink-subtle">
            Make one at{" "}
            <a
              href={key.keyUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="font-medium text-splash-ink underline"
            >
              {hostOf(key.keyUrl)}
            </a>
            . It's saved as your own secret for every space and only sent to {key.hosts.join(", ")}.
          </p>
        )}
      </div>
      {note ? <Callout tone="warning">{note}</Callout> : null}
      <Actions>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={save.isPending || check.isFetching}>
          {save.isPending ? "Saving" : check.isFetching ? "Checking" : "Save key"}
        </Button>
      </Actions>
    </form>
  );
}

/**
 * The person's accounts with the harness, when they keep more than one (harnesses.md §6, "Several accounts"): the
 * one in use marked Active, and Use on the others. Nothing shows with one account.
 */
function AccountChoices({ harness }: { harness: SignInHarness }) {
  const client = useQueryClient();
  const list = useTool("accounts.list", { service: harness.id });
  const switchTo = useToolMutation("accounts.switch", { onSuccess: () => refreshAccountViews(client) });
  const items = list.data?.items ?? [];
  if (items.length < 2) return null;
  return (
    <div className="flex flex-col gap-2">
      <ul aria-label={`Your ${harness.label} accounts`} className="flex flex-col gap-1">
        {items.map((a) => {
          const name = savedAccountName(a);
          return (
            <li
              key={a.id}
              aria-current={a.active ? "true" : undefined}
              className="flex min-h-10 items-center gap-2 rounded-sm bg-well px-3 py-1.5"
            >
              <span className="min-w-0 flex-1 truncate text-ui text-ink" title={name}>
                {name}
              </span>
              {a.active ? (
                <ActiveBadge />
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Use ${name}`}
                  disabled={switchTo.isPending}
                  onClick={() => switchTo.mutate({ service: harness.id, accountId: a.id })}
                >
                  Use
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {switchTo.error ? (
        <p role="alert" className="text-micro text-error-ink">
          {switchTo.error.message}
        </p>
      ) : null}
    </div>
  );
}

/** The person is already signed in: say as whom, and offer to sign in again with another account. */
function SignedIn({
  harness,
  spaceId,
  account,
  apiKey,
  onAgain,
  onClose,
  onSignedOut,
}: {
  harness: SignInHarness;
  spaceId: string;
  account: string | null;
  apiKey: boolean;
  onAgain: () => void;
  onClose: () => void;
  onSignedOut: () => void;
}) {
  const logout = useToolMutation("harnesses.logout", { onSuccess: onSignedOut });
  const bySpace = harness.accountScope === "space";
  return (
    <div className="fade-in flex flex-col gap-5">
      <div className="flex items-center gap-3 rounded-md bg-well px-4 py-3">
        <StatusDot look="ok" small />
        <p className="min-w-0 truncate text-ui text-ink" title={account ?? undefined}>
          {account ? (
            <>
              Signed in as <span className="font-medium">{account}</span>
            </>
          ) : (
            "Signed in"
          )}
        </p>
      </div>
      {!apiKey && !bySpace ? <AccountChoices harness={harness} /> : null}
      <p className="text-micro text-ink-subtle">
        {apiKey
          ? "A new key replaces the one you saved."
          : `Signing in again replaces this account for ${harness.label} ${accountWhere(harness)}.`}
      </p>
      {logout.error ? (
        <p role="alert" className="text-micro text-error-ink">
          {logout.error.message}
        </p>
      ) : null}
      {harness.id === "claude-code" ? (
        <p className="text-micro text-ink-subtle">
          Signing out: TurnPanel forgets the token. To revoke it, remove it from your Claude account's
          settings.
        </p>
      ) : null}
      <Actions>
        <Button
          variant="ghost"
          className="mr-auto !text-error-ink max-sm:mr-0"
          disabled={logout.isPending}
          onClick={() => logout.mutate({ harness: harness.id, ...(bySpace ? { spaceId } : {}) })}
        >
          {logout.isPending ? "Signing out" : "Sign out"}
        </Button>
        <Button variant="ghost" onClick={onAgain}>
          {apiKey ? "Change key" : "Sign in again"}
        </Button>
        <Button variant="primary" onClick={onClose} autoFocus>
          Done
        </Button>
      </Actions>
    </div>
  );
}

/**
 * The sign-in dialog for one harness. `onStartJob`, when given, is offered once the person is signed in;
 * otherwise the success view just closes.
 */
export function HarnessSignInDialog({
  open,
  onOpenChange,
  spaceId,
  spaceName,
  harness,
  onSignedIn,
  onStartJob,
  fresh = false,
  addAccount = false,
  login,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  spaceName?: string | undefined;
  harness: SignInHarness;
  /** The person's current sign-in when `harness` is not a `harnesses.list` row (the Accounts list). */
  login?: CurrentLogin | undefined;
  /** Always start a sign-in, even when the last check said signed in (the harness has since said otherwise). */
  fresh?: boolean;
  /** Sign in to another account, kept beside the one in use (harnesses.md §6, "Several accounts"). */
  addAccount?: boolean;
  onSignedIn?: (() => void) | undefined;
  onStartJob?: (() => void) | undefined;
}) {
  const client = useQueryClient();
  const me = useSession().data;
  const entry = catalogueEntry(harness.id);
  const mine = login ?? (me && harness.logins ? myLogin(harness as HarnessInfo, me.id) : undefined);
  const [useKey, setUseKey] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [again, setAgain] = useState(false);
  const [justSignedIn, setJustSignedIn] = useState(false);
  // Closing ends what the dialog showed: the next opening starts a fresh attempt, or the signed-in view.
  const change = (next: boolean) => {
    if (!next) {
      // Read the sign-in again on the way out: the list may have been fetched while the last check was running.
      if (justSignedIn) refreshAfterSignIn();
      setAgain(false);
      setUseKey(false);
      setJustSignedIn(false);
    }
    onOpenChange(next);
  };
  const close = () => change(false);

  // The model picker may still hold the answer from before the sign-in ("Sign in to see its models"), which
  // otherwise stays until it goes stale.
  const refreshAfterSignIn = () => {
    refreshAccountViews(client);
    void client.invalidateQueries({
      queryKey: toolKey("harnesses.models", spaceId, { harness: harness.id }),
    });
  };

  const signedIn = (_account: string | null) => {
    setJustSignedIn(true);
    refreshAfterSignIn();
    onSignedIn?.();
  };

  const alreadyIn = mine?.state === "signed_in" && !again && !justSignedIn && !fresh && !addAccount;
  const apiKey = !addAccount && (harness.loginFlow === "api_key" || useKey);
  const alsoKey = harness.loginFlow !== "api_key" && (entry?.login.apiKeys?.length ?? 0) > 0;
  const where =
    harness.accountScope === "space"
      ? spaceName
        ? `for you in ${spaceName}`
        : "for you in this space"
      : "for you in every space";
  const account = entry?.login.account;
  const signedOut = () => {
    refreshAfterSignIn();
    close();
  };
  const startJob = onStartJob
    ? () => {
        close();
        onStartJob();
      }
    : undefined;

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
              <HarnessLogo id={harness.id} label={harness.label} className="size-6" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-0.5">
              <Dialog.Title className="font-display text-h3 font-semibold text-ink">
                {alreadyIn || justSignedIn
                  ? harness.label
                  : addAccount
                    ? `Add a ${harness.label} account`
                    : `Sign in to ${harness.label}`}
              </Dialog.Title>
              <Dialog.Description className="text-ui text-ink-muted">
                {account ? `With ${account}, ${where}.` : `Your sign-in, ${where}.`}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <IconButton label="Close" className="-mr-2 -mt-2 shrink-0 coarse:size-11">
                <XMarkIcon aria-hidden="true" className="size-5" />
              </IconButton>
            </Dialog.Close>
          </div>
          {!me ? (
            <p role="status" className="sr-only">
              Loading
            </p>
          ) : harness.loginFlow === "none" ? (
            <>
              <p className="text-ui text-ink-muted">{harness.label} needs no sign-in.</p>
              <Actions>
                <Button variant="primary" onClick={close}>
                  Done
                </Button>
              </Actions>
            </>
          ) : alreadyIn ? (
            <SignedIn
              harness={harness}
              spaceId={spaceId}
              account={mine?.accountLabel ?? null}
              apiKey={usesKey(mine) ?? harness.loginFlow === "api_key"}
              onAgain={() => setAgain(true)}
              onClose={close}
              onSignedOut={signedOut}
            />
          ) : apiKey ? (
            <KeyFlow
              key={attempt}
              spaceId={spaceId}
              harness={harness}
              entry={entry}
              onSignedIn={signedIn}
              onClose={close}
              onStartJob={startJob}
            />
          ) : (
            <BrowserFlow
              key={attempt}
              spaceId={spaceId}
              harness={harness}
              entry={entry}
              onSignedIn={signedIn}
              onRetry={() => setAttempt((a) => a + 1)}
              onClose={close}
              onStartJob={startJob}
              onUseKey={alsoKey && !addAccount ? () => setUseKey(true) : undefined}
              newAccount={addAccount}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** "Sign in" for a harness, opening the dialog. Used by the Tools page, the new-job page and the job page. */
export function HarnessSignInButton({
  spaceId,
  spaceName,
  harness,
  label = "Sign in",
  login,
  onSignedIn,
  onStartJob,
  addAccount = false,
  ...button
}: {
  spaceId: string;
  spaceName?: string | undefined;
  harness: SignInHarness;
  label?: string;
  /** Sign in to another account, kept beside the one in use. */
  addAccount?: boolean;
  login?: CurrentLogin | undefined;
  onSignedIn?: (() => void) | undefined;
  onStartJob?: (() => void) | undefined;
} & Omit<ButtonProps, "onClick">) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="tonal" {...button} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <HarnessSignInDialog
        open={open}
        onOpenChange={setOpen}
        spaceId={spaceId}
        spaceName={spaceName}
        harness={harness}
        login={login}
        onSignedIn={onSignedIn}
        onStartJob={onStartJob}
        addAccount={addAccount}
      />
    </>
  );
}
