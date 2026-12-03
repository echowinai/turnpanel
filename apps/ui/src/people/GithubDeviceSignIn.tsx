import { useEffect, useRef, useState } from "react";
import { useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { buttonLinkClass } from "../design/link-button";

/** The device code is not a token. Polling and secret storage happen exclusively on the server. */
export function GithubDeviceSignIn({
  spaceId,
  newAccount,
  accountId,
  onSignedIn,
}: {
  spaceId: string;
  newAccount: boolean;
  accountId?: string;
  onSignedIn: () => void;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  const mounted = useRef(true);
  const attemptId = useRef<string | null>(null);
  const cancel = useToolMutation("github.cancelConnect", { space: spaceId });
  const start = useToolMutation("github.connect", {
    space: spaceId,
    onSuccess: (state) => {
      attemptId.current = state.id;
      if (!mounted.current) cancel.mutate({ id: state.id });
    },
  });
  const read = useTool(
    "github.connectStatus",
    { id: start.data?.id ?? "" },
    {
      space: spaceId,
      enabled: Boolean(start.data),
      refetchInterval: (q) => (q.state.data?.status === "pending" || !q.state.data ? 1000 : false),
    },
  );
  const started = useRef(false);
  useEffect(() => {
    if (!started.current) {
      started.current = true;
      start.mutate({ newAccount, ...(accountId ? { accountId } : {}) });
    }
  }, [accountId, newAccount, start.mutate]);
  const state = read.data ?? start.data;
  const notified = useRef(false);
  useEffect(() => {
    if (state?.status === "approved" && !notified.current) {
      notified.current = true;
      onSignedIn();
    }
  }, [state?.status, onSignedIn]);
  // Cancelling the dialog stops the server's attempt, including an in-flight start.
  const latestCancel = useRef(cancel.mutate);
  latestCancel.current = cancel.mutate;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (attemptId.current) latestCancel.current({ id: attemptId.current });
    };
  }, []);
  return (
    <div className="flex flex-col gap-4">
      <p className="text-ui text-ink-muted">
        Approve access on GitHub for private repositories (repo), Actions (workflow), organization membership
        (read:org), and gists (gist). You authorize GitHub CLI. TurnPanel keeps its credentials securely for
        your accounts.
      </p>
      {state?.status === "pending" ? (
        <>
          <p className="text-micro text-ink-subtle">Enter this one-time code on GitHub:</p>
          <output aria-label="GitHub one-time code" className="font-mono text-h1 tracking-widest text-ink">
            {state.userCode}
          </output>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() =>
                void writeClipboard(state.userCode).then(
                  () => setCopyStatus("Code copied"),
                  () => setCopyStatus("Could not copy. Select the code and copy it manually."),
                )
              }
            >
              Copy code
            </Button>
            <a
              href={state.verificationUri}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonLinkClass("primary")}
            >
              Open GitHub
            </a>
          </div>
          <p role="status" className="min-h-5 text-micro text-ink-subtle">
            {copyStatus}
          </p>
          <p role="status" className="text-micro text-ink-subtle">
            Waiting for approval. Sign-in times out at {new Date(state.expiresAt).toLocaleTimeString()}.
          </p>
        </>
      ) : state?.status === "approved" ? (
        <p role="status">Connected as {state.login}. Running jobs can use this account now.</p>
      ) : (
        <>
          {state?.message ? (
            <p role="alert" className="text-ui text-error-ink">
              {state.message}
            </p>
          ) : null}
          <Button
            variant="primary"
            disabled={start.isPending}
            onClick={() => {
              notified.current = false;
              start.mutate({ newAccount, ...(accountId ? { accountId } : {}) });
            }}
          >
            {start.isPending ? "Requesting code" : state ? "Try again" : "Connect GitHub"}
          </Button>
        </>
      )}
      {start.error || read.error ? (
        <p role="alert" className="text-ui text-error-ink">
          {start.error?.message ?? read.error?.message}
        </p>
      ) : null}
    </div>
  );
}
