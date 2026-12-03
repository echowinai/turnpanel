import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { roleAllows } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { Callout, FormDialog, Loaded, Outcome, RadioGroup } from "../design/kit";

/**
 * Copies one skill, with all its files, into another space the person may add skills to (`skills.copy`).
 * A name the other space already uses is never overwritten without asking: the person picks replace or keep both.
 */
export function CopySkillDialog({
  open,
  onOpenChange,
  spaceId,
  skill,
  nativeId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  skill: string;
  nativeId?: string | undefined;
}) {
  const client = useQueryClient();
  const me = useSession().data;
  const spaces = useTool("spaces.list", {}, { enabled: open });
  const targets = (spaces.data?.items ?? []).filter(
    (s) => (nativeId || s.id !== spaceId) && !s.archivedAt && me && roleAllows("manage", me, s),
  );
  const [to, setTo] = useState(nativeId ? spaceId : "");
  const copy = useToolMutation("skills.copy", {
    space: spaceId,
    onSuccess: (r) => {
      if (r.status !== "conflict")
        void client.invalidateQueries({ queryKey: toolKey("skills.find", r.spaceId) });
    },
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setTo("");
      copy.reset();
    }
  };
  const spaceName = (id: string) => targets.find((s) => s.id === id)?.name ?? "the other space";
  const result = copy.data;
  const send = (onConflict: "ask" | "replace" | "keep_both") =>
    copy.mutate({ skill, toSpace: to, onConflict, ...(nativeId ? { nativeId } : {}) });

  return (
    <FormDialog
      open={open}
      onOpenChange={close}
      title={nativeId ? `Copy ${skill} to a space` : `Copy ${skill} to another space`}
    >
      {result && result.status !== "conflict" ? (
        <>
          <Callout tone="success" title={result.status === "replaced" ? "Replaced" : "Copied"}>
            {result.status === "replaced"
              ? `${result.name} in ${spaceName(result.spaceId)} now matches this one.`
              : `${spaceName(result.spaceId)} now has ${result.name}.`}{" "}
            It is a separate copy: changing it in one space leaves the other as it is.
          </Callout>
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => close(false)}>
              Done
            </Button>
          </div>
        </>
      ) : result?.status === "conflict" ? (
        <div className="flex flex-col gap-4">
          <Callout tone="warning" title="That name is taken">
            {spaceName(result.spaceId)} already has a skill called {result.name}. Nothing has been changed
            yet.
          </Callout>
          <Outcome error={copy.error} />
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={copy.isPending} onClick={() => send("replace")}>
              Replace theirs
            </Button>
            <Button variant="primary" disabled={copy.isPending} onClick={() => send("keep_both")}>
              Keep both, as {result.suggestedName}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            send("ask");
          }}
        >
          <p className="text-ui text-ink-muted">
            SKILL.md and every file with it are copied. Only spaces you can add skills to are listed.
          </p>
          <Loaded
            query={spaces}
            label="Loading spaces"
            isEmpty={() => targets.length === 0}
            empty="There's no space you can add skills to."
          >
            {() => (
              <RadioGroup
                label="Copy to"
                value={to}
                onValueChange={setTo}
                options={targets.map((s) => ({ value: s.id, label: s.name }))}
              />
            )}
          </Loaded>
          <Outcome error={copy.error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!targets.some((target) => target.id === to) || copy.isPending}
            >
              {copy.isPending ? "Copying" : "Copy"}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}
