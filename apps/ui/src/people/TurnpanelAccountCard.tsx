import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { useTool, useToolMutation } from "../api/hooks";
import { LinkTurnPanel, TurnPanelMark, turnpanelErrorWords, useSignInMethods } from "../auth/turnpanel";
import { Button } from "../design/button";
import { ConfirmDialog } from "../design/kit";

/**
 * The TurnPanel account linked to a person, for Sign in with TurnPanel (identity.md section 3.1). Your own: Link
 * (which leaves for TurnPanel's site and comes back here) or Unlink. An admin on someone else's profile sees
 * the link, if there is one, and can remove it.
 */
export function TurnpanelAccountCard({ personId, self }: { personId: string; self: boolean }) {
  const client = useQueryClient();
  const [params] = useSearchParams();
  const [confirm, setConfirm] = useState(false);
  const link = useTool("people.turnpanelLink", self ? {} : { personId });
  const unlink = useToolMutation("people.turnpanelUnlink", {
    onSuccess: () => {
      setConfirm(false);
      void client.invalidateQueries({ queryKey: ["tool", "people.turnpanelLink"] });
    },
  });
  const methods = useSignInMethods();
  if (link.isError || !link.data) return null;
  const l = link.data;
  // Someone else's profile has nothing to say until there is a link to remove, and yours has nothing to offer
  // until the workspace has TurnPanel sign-in on.
  if (!l.linked && (!self || !methods.data?.turnpanel)) return null;
  const problem = self ? turnpanelErrorWords(params.get("turnpanel_error"), "link") : undefined;

  return (
    <section
      aria-labelledby="profile-turnpanel"
      className="flex flex-col gap-3 rounded-md bg-well p-4 [&_.bg-well]:!bg-sheet"
    >
      <div>
        <h2 id="profile-turnpanel" className="font-display text-h3 font-semibold">
          TurnPanel account
        </h2>
        <p className="mt-1 max-w-[60ch] text-micro text-ink-subtle">
          {self
            ? "Link your TurnPanel account to sign in to this organization with it, from anywhere. Only an account you link here can sign in as you."
            : "The TurnPanel account this person signs in with. Removing it stops that way in; they can link it again."}
        </p>
      </div>
      <div className="flex min-h-12 flex-wrap items-center gap-3 rounded-sm px-1 py-2">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-well text-ink">
          <TurnPanelMark className="size-5" />
        </span>
        <div className="flex min-w-0 flex-1 basis-48 flex-col">
          <span className="text-ui font-semibold text-ink">TurnPanel</span>
          <span className="break-words text-micro text-ink-subtle">
            {l.linked ? `Linked to ${l.email ?? "a TurnPanel account"}` : "Not linked"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {l.linked ? (
            <Button
              size="sm"
              variant="ghost"
              className="!text-error-ink"
              aria-label={self ? "Unlink TurnPanel account" : "Remove TurnPanel account link"}
              onClick={() => setConfirm(true)}
            >
              {self ? "Unlink" : "Remove"}
            </Button>
          ) : (
            <LinkTurnPanel personId={personId}>
              Link <span className="sr-only">TurnPanel account</span>
            </LinkTurnPanel>
          )}
        </div>
      </div>
      {problem ? (
        <p role="alert" className="text-micro text-error-ink">
          {problem}
        </p>
      ) : null}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={self ? "Unlink your TurnPanel account?" : "Remove this TurnPanel account link?"}
        confirmLabel={self ? "Unlink" : "Remove"}
        danger
        pending={unlink.isPending}
        error={unlink.error}
        onConfirm={() => unlink.mutate(self ? {} : { personId })}
      >
        <p>
          {self
            ? "You will no longer be able to sign in with TurnPanel. Your password, passkeys and emailed codes are not affected."
            : "They will no longer be able to sign in with TurnPanel. Their other ways in are not affected."}
        </p>
      </ConfirmDialog>
    </section>
  );
}
