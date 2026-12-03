import { useQueryClient } from "@tanstack/react-query";
import type { integrationTools, Space } from "@turnpanel/api";
import { useState } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { FormDialog, Labeled, Loaded, Outcome, Select } from "../design/kit";
import { toast } from "../design/toast";
import { SpaceGlyph } from "../rail/SpaceTile";

/** A request from the source, or a grant created by an admin of both spaces. */
export function LinkSpaceDialog({
  open,
  onOpenChange,
  space,
  direction,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** The space the dialog was opened from. */
  space: Pick<Space, "id" | "name">;
  direction: "reach" | "give";
}) {
  const client = useQueryClient();
  const spaces = useTool("spaces.list", {}, { enabled: open });
  const [picked, setPicked] = useState<string | null>(null);
  const [policy, setPolicy] = useState<Policy | undefined>();
  const others = (spaces.data?.items ?? []).filter(
    (s) => s.id !== space.id && !s.archivedAt && (direction === "reach" || s.role === "admin"),
  );
  const chosen = others.find((s) => s.id === picked);
  // The space whose jobs get the tools, and the one they reach.
  const from = direction === "reach" ? space : chosen;
  const to = direction === "reach" ? chosen : space;
  const approveHere = direction === "give" || chosen?.role === "admin";
  const catalogue = useTool(
    "integrations.spaceGrants",
    {},
    {
      space: to?.id ?? space.id,
      enabled: open && !!to && approveHere,
    },
  );
  const link = useToolMutation("integrations.linkSpace", {
    space: from?.id ?? space.id,
    onSuccess: () => {
      for (const id of [from?.id, to?.id]) {
        if (id) void client.invalidateQueries({ queryKey: toolKey("integrations.spaceGrants", id) });
      }
    },
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      link.reset();
      setPicked(null);
      setPolicy(undefined);
    }
  };
  return (
    <FormDialog
      open={open}
      onOpenChange={close}
      title={
        direction === "reach" ? `Link a space to ${space.name}` : `Give another space access to ${space.name}`
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!from || !to || (approveHere && !policy)) return;
          link.mutate(
            { spaceId: to.id, ...(approveHere && { policy }) },
            {
              onSuccess: () => {
                toast({
                  title: approveHere ? `${from.name} can now call tools in ${to.name}` : "Access requested",
                  tone: "success",
                });
                close(false);
              },
            },
          );
        }}
      >
        <p className="text-ui text-ink-muted">
          {direction === "reach"
            ? `Every job in ${space.name} can call the tools the destination approves.`
            : `Every job in the chosen space can call the tools you grant.`}
        </p>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-ui font-medium text-ink-muted">
            {direction === "reach" ? "Space to reach" : "Space that gets access"}
          </legend>
          <Loaded
            query={spaces}
            label="Loading spaces"
            isEmpty={() => others.length === 0}
            empty="You have no other spaces to link."
          >
            {() => (
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {others.map((s) => (
                  <label
                    key={s.id}
                    className={`flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md border px-2.5 py-2 text-ui transition-colors has-[:focus-visible]:shadow-[0_0_0_2px_var(--color-splash)] ${
                      picked === s.id ? "border-splash bg-splash/10 text-ink" : "border-line hover:bg-wash"
                    }`}
                  >
                    <input
                      type="radio"
                      name="linked-space"
                      value={s.id}
                      checked={picked === s.id}
                      onChange={() => {
                        setPicked(s.id);
                        setPolicy(undefined);
                      }}
                      className="sr-only"
                    />
                    <SpaceGlyph space={s} size="sm" />
                    <span className="min-w-0 flex-1 truncate font-medium">{s.name}</span>
                  </label>
                ))}
              </div>
            )}
          </Loaded>
        </fieldset>
        {chosen && approveHere ? (
          <>
            <Outcome error={catalogue.error} />
            {catalogue.data ? (
              <ToolGrantPicker tools={catalogue.data.tools} policy={policy} onChange={setPolicy} />
            ) : null}
          </>
        ) : null}
        <Outcome error={link.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!chosen || link.isPending || (approveHere && !policy)}
          >
            {approveHere ? "Grant access" : "Request access"}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

type Policy = integrationTools.SpaceToolPolicy;

function ToolGrantPicker({
  tools,
  policy,
  onChange,
}: {
  tools: { name: string; description: string }[];
  policy: Policy | undefined;
  onChange: (policy: Policy | undefined) => void;
}) {
  const selected = policy?.mode === "selected" ? policy.tools : [];
  return (
    <div className="flex flex-col gap-2">
      <Labeled label="Tool access">
        <Select
          label="Tool access"
          value={policy?.mode ?? "selected"}
          onValueChange={(mode) => onChange(mode === "all" ? { mode: "all" } : undefined)}
          options={[
            { value: "selected", label: "Selected tools" },
            { value: "all", label: "All exposed tools, including future tools" },
          ]}
        />
      </Labeled>
      {policy?.mode !== "all" ? (
        <fieldset className="flex max-h-56 flex-col gap-1 overflow-auto">
          <legend className="text-ui font-medium">Exposed tools</legend>
          {tools.length === 0 ? (
            <p className="text-ui text-ink-muted">This space exposes no app tools yet.</p>
          ) : null}
          {tools.map((tool) => (
            <label key={tool.name} className="flex items-start gap-2 rounded-md px-1 py-1 text-ui">
              <input
                type="checkbox"
                checked={selected.includes(tool.name)}
                onChange={(event) => {
                  const names = event.target.checked
                    ? [...selected, tool.name]
                    : selected.filter((name) => name !== tool.name);
                  onChange(names.length ? { mode: "selected", tools: names } : undefined);
                }}
              />
              <span className="min-w-0 break-words">
                <span className="block font-medium">{tool.name}</span>
                <span className="text-ink-muted">{tool.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}

export function SpaceGrantList({ space }: { space: Pick<Space, "id" | "name"> }) {
  const client = useQueryClient();
  const grants = useTool("integrations.spaceGrants", {}, { space: space.id, refetchInterval: 5000 });
  const [editing, setEditing] = useState<string>();
  const [policy, setPolicy] = useState<Policy>();
  const change = useToolMutation("integrations.setSpaceGrant", {
    space: space.id,
    onSuccess: (_data, input) => {
      const item = grants.data?.items.find((grant) => grant.id === input.id);
      for (const id of [space.id, item?.source.id, item?.destination.id]) {
        if (id) void client.invalidateQueries({ queryKey: toolKey("integrations.spaceGrants", id) });
      }
      setEditing(undefined);
    },
  });
  const current = grants.data?.items.find((grant) => grant.id === editing);
  return (
    <div className="flex flex-col gap-2">
      <Outcome error={grants.error ?? change.error} />
      {grants.data?.items.map((grant) => {
        const incoming = grant.destination.id === space.id;
        return (
          <div
            key={grant.id}
            className="flex flex-wrap items-center gap-2 rounded-md border border-line px-3 py-2 text-ui"
          >
            <div className="min-w-0 flex-1">
              <div className="font-medium">
                {grant.source.name} → {grant.destination.name}
              </div>
              <div className="text-ink-muted">
                {grant.policy?.mode === "all"
                  ? "All exposed tools, including future tools"
                  : grant.policy
                    ? `${grant.policy.tools.length} selected tools`
                    : "Awaiting destination approval"}
              </div>
            </div>
            {incoming ? (
              <Button
                size="sm"
                variant="neutral"
                onClick={() => {
                  change.reset();
                  const currentPolicy = grant.policy;
                  if (currentPolicy?.mode === "selected") {
                    const active = currentPolicy.tools.filter((name) =>
                      grants.data?.tools.some((tool) => tool.name === name),
                    );
                    setPolicy(active.length ? { mode: "selected", tools: active } : undefined);
                  } else {
                    setPolicy(currentPolicy ?? undefined);
                  }
                  setEditing(grant.id);
                }}
              >
                {grant.policy ? "Edit access" : "Review request"}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={change.isPending}
              onClick={() => change.mutate({ id: grant.id, policy: null })}
            >
              {grant.policy ? "Revoke" : incoming ? "Decline" : "Cancel request"}
            </Button>
          </div>
        );
      })}
      <FormDialog
        open={!!current}
        onOpenChange={(open) => {
          if (!open) setEditing(undefined);
        }}
        title={`Tool access for ${current?.source.name ?? "source space"}`}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (current && policy) change.mutate({ id: current.id, policy });
          }}
        >
          <p className="text-ui text-ink-muted">
            Every job in the source space can call the tools you approve.
          </p>
          <ToolGrantPicker tools={grants.data?.tools ?? []} policy={policy} onChange={setPolicy} />
          <Outcome error={change.error} />
          <Button type="submit" variant="primary" disabled={!policy || change.isPending}>
            Save access
          </Button>
        </form>
      </FormDialog>
    </div>
  );
}
