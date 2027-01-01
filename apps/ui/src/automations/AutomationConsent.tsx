import { useQueryClient } from "@tanstack/react-query";
import type { automationTools } from "@turnpanel/api";
import { Link } from "react-router";
import { toolKey, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { Outcome } from "../design/kit";
import { jobPath } from "./words";

type View = automationTools.AutomationView;

export function needsMyConsent(a: View, shortId: string | undefined) {
  return !!shortId && a.runAs === shortId && a.consented === false;
}

export function AutomationConsent({
  automation: a,
  spaceId,
  onDismiss,
}: {
  automation: View;
  spaceId: string;
  onDismiss?: () => void;
}) {
  const client = useQueryClient();
  const consent = useToolMutation("automations.consent", {
    space: spaceId,
    onSettled: async () => {
      void client.invalidateQueries({ queryKey: toolKey("director.overview", null) });
      await client.invalidateQueries({ queryKey: toolKey("automations.list", spaceId) });
    },
  });
  const decide = (grant: boolean) =>
    consent.mutate({
      id: a.id,
      grant,
      ...(a.consentRevision ? { revision: a.consentRevision } : {}),
    });
  const action = a.definition?.action;
  return (
    <div className="grid min-w-0 gap-2 rounded-md bg-wash p-3 text-ui">
      <p className="text-warning-ink">
        This automation would use your sign-ins and personal secrets in this space on every run.
      </p>
      {action ? (
        <details key={a.consentRevision}>
          <summary className="cursor-pointer font-medium">Review schedule and action</summary>
          <p className="my-1 text-ink-muted">{a.triggerSummary}</p>
          {action.type === "job" ? (
            <>
              {action.job_id ? (
                <Link className="underline" to={jobPath(spaceId, action.job_id)}>
                  Continues an existing job
                </Link>
              ) : (
                <p>Starts a new job</p>
              )}
              <p className="text-micro text-ink-muted">
                {[action.harness, action.model, action.permission_mode, action.workdir]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <p className="mt-1 whitespace-pre-wrap rounded-sm bg-sheet p-2 [overflow-wrap:anywhere]">
                {action.instruction}
              </p>
            </>
          ) : (
            <p className="font-mono [overflow-wrap:anywhere]">
              {[action.program, ...action.args.map((arg) => JSON.stringify(arg))].join(" ")}
            </p>
          )}
        </details>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="tonal" disabled={consent.isPending} onClick={() => decide(true)}>
          Allow to run as me
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={consent.isPending}
          onClick={onDismiss ?? (() => decide(false))}
        >
          {onDismiss ? "Not now" : "Decline"}
        </Button>
      </div>
      {consent.error ? <Outcome error={consent.error} /> : null}
      {consent.isSuccess && !consent.variables.grant ? (
        <p role="status">Declined. This automation cannot run as you.</p>
      ) : null}
    </div>
  );
}
