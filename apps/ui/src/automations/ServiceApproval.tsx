import type { serviceTools } from "@turnpanel/api";
import { useState } from "react";
import { useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { ConfirmDialog } from "../design/kit";
import { commandLine } from "./service-words";

export function ServiceApproval({
  spaceId,
  service,
  refresh,
  label = "Allow to run as me",
}: {
  spaceId: string;
  service: serviceTools.ServiceView;
  refresh: () => void;
  label?: string;
}) {
  const [review, setReview] = useState<serviceTools.ServiceView>();
  const consent = useToolMutation("services.consent", {
    space: spaceId,
    onSuccess: () => {
      setReview(undefined);
      refresh();
    },
    onError: refresh,
  });
  const s = review ?? service;
  return (
    <>
      <Button
        variant="primary"
        onClick={() => {
          consent.reset();
          setReview(service);
        }}
      >
        {label}
      </Button>
      <ConfirmDialog
        open={!!review}
        onOpenChange={(open) => {
          if (!open) setReview(undefined);
        }}
        title={`Allow "${s.name}" to run as you?`}
        confirmLabel="Allow to run as me"
        pending={consent.isPending}
        error={consent.error}
        onConfirm={() => consent.mutate({ id: s.id, grant: true, revision: s.authorization.revision })}
      >
        <p>
          This service will run under your space user and use your TurnPanel permissions after you sign out.
          Jobs it starts can use your saved harness sign-ins.
        </p>
        <p>
          Review the command and files it runs. You can withdraw this authorization from the service page.
        </p>
        <code className="block whitespace-pre-wrap break-words">{commandLine(s.definition.command)}</code>
      </ConfirmDialog>
    </>
  );
}
