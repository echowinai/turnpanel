import { useQueryClient } from "@tanstack/react-query";
import { type Space, spaceAppsEvent } from "@turnpanel/api";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { roleAllows } from "../api/capabilities";
import { toolKey, useStreamClient, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { formatBytes } from "../design/format";
import { Callout, FormDialog, Loaded, Meter, Outcome, RadioGroup } from "../design/kit";
import { SearchField } from "../design/search-field";
import { moveSidebarApp } from "../recents/app-pages";
import { spacePath } from "../spaces/sections";

export type TransferMode = "copy" | "move";
type Plan = ToolOutput<"apps.transferPlan">;
type Result = ToolOutput<"apps.copy">;

/** Past this many spaces the list gets a search field. */
const SEARCH_FROM = 7;

const DATA_OPTIONS = [
  {
    value: "data",
    label: "Bring the app's data",
    hint: "Its database rows, saved settings and people's own values go along, as they are now.",
  },
  {
    value: "empty",
    label: "App only, start empty",
    hint: "Its code, manifest, schema, migrations and icon go, with a fresh, empty database.",
  },
] as const;

/**
 * Copy or move an app to another space (apps.md section 3b): pick a space the person can install apps in, choose
 * whether its data goes along, see what will happen, then follow the copy with a way to cancel it.
 */
export function TransferAppDialog({
  open,
  onOpenChange,
  space,
  app,
  mode,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  space: Space;
  /** A draft has no data, so the data choice is left out. */
  app: { id: string; name: string; installed?: boolean };
  mode: TransferMode;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const me = useSession().data;
  const spaces = useTool("spaces.list", {}, { enabled: open });
  const [query, setQuery] = useState("");
  const [to, setTo] = useState("");
  const [data, setData] = useState<"data" | "empty">(mode === "move" ? "data" : "empty");
  const [transferId, setTransferId] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ step: string; done: number; total: number } | null>(null);

  const targets = useMemo(
    () =>
      (spaces.data?.items ?? []).filter(
        (s) => s.id !== space.id && !s.archivedAt && me && roleAllows("manage", me, s),
      ),
    [spaces.data, space.id, me],
  );
  const shown = targets.filter((s) => s.name.toLowerCase().includes(query.trim().toLowerCase()));
  const withData = data === "data";
  const plan = useTool(
    "apps.transferPlan",
    { appId: app.id, toSpace: to, mode, withData },
    { space: space.id, enabled: open && to !== "", staleTime: 0 },
  );
  const run = useToolMutation(mode === "copy" ? "apps.copy" : "apps.move", {
    space: space.id,
    onSuccess: (r) => {
      setTransferId(null);
      if (r.status === "copied" || r.status === "moved") {
        void client.invalidateQueries({ queryKey: toolKey("apps.list", space.id) });
        void client.invalidateQueries({ queryKey: toolKey("apps.list", r.spaceId) });
        void client.invalidateQueries({ queryKey: toolKey("apps.home", space.id) });
        void client.invalidateQueries({ queryKey: toolKey("apps.home", r.spaceId) });
        if (r.status === "moved" && me && r.appId) moveSidebarApp(me.id, r.appId, space.id, r.spaceId);
      }
    },
    onError: () => setTransferId(null),
  });
  const cancel = useToolMutation("apps.transferCancel", { space: space.id });

  // Progress for this run, on the space's apps topic.
  const stream = useStreamClient();
  useEffect(() => {
    if (!stream || !transferId) return;
    return stream.subscribe(`space:${space.id}:apps`, undefined, (raw) => {
      const e = spaceAppsEvent.safeParse(raw);
      if (!e.success || e.data.topic !== "app.transfer" || e.data.data.transferId !== transferId) return;
      const d = e.data.data as { step: string; done: number; total: number };
      setProgress({ step: d.step, done: d.done, total: d.total });
    });
  }, [stream, transferId, space.id]);

  const close = (o: boolean) => {
    if (!o && run.isPending) return;
    onOpenChange(o);
    if (!o) {
      setTo("");
      setQuery("");
      setData(mode === "move" ? "data" : "empty");
      setProgress(null);
      run.reset();
    }
  };
  const start = (approvedHash?: string) => {
    const id = `xfer_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    setTransferId(id);
    setProgress(null);
    run.mutate({ appId: app.id, toSpace: to, withData, transferId: id, approvedHash });
  };

  const verb = mode === "copy" ? "Copy" : "Move";
  const result = run.data;
  const title = `${verb} ${app.name} to another space`;

  if (result && result.status !== "needs_approval")
    return (
      <FormDialog open={open} onOpenChange={close} title={title}>
        <Done
          result={result}
          mode={mode}
          spaceName={plan.data?.toSpace.name ?? "the other space"}
          onOpen={() => {
            close(false);
            navigate(
              result.appId && app.installed !== false
                ? `/spaces/${result.spaceId}/apps/${result.appId}`
                : spacePath(result.spaceId, "apps"),
            );
          }}
          onClose={() => close(false)}
        />
      </FormDialog>
    );

  return (
    <FormDialog open={open} onOpenChange={close} title={title}>
      {run.isPending ? (
        <Running
          progress={progress}
          cancelling={cancel.isPending || cancel.data?.cancelled === true}
          onCancel={() => transferId && cancel.mutate({ transferId })}
        />
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            start(plan.data?.needsApproval ? plan.data.manifestHash : undefined);
          }}
        >
          <Loaded
            query={spaces}
            label="Loading spaces"
            isEmpty={() => targets.length === 0}
            empty="There's no other space you can add apps to."
          >
            {() => (
              <div className="flex flex-col gap-2">
                {targets.length >= SEARCH_FROM ? (
                  <SearchField value={query} onChange={setQuery} label="Find a space" />
                ) : null}
                <p aria-hidden="true" className="text-micro font-semibold text-ink-subtle">
                  {mode === "copy" ? "Copy to" : "Move to"}
                </p>
                {shown.length === 0 ? (
                  <p className="text-ui text-ink-muted">No space matches "{query.trim()}".</p>
                ) : (
                  <div className="max-h-60 overflow-y-auto">
                    <RadioGroup
                      label={mode === "copy" ? "Copy to" : "Move to"}
                      value={to}
                      onValueChange={setTo}
                      options={shown.map((s) => ({ value: s.id, label: s.name }))}
                    />
                  </div>
                )}
              </div>
            )}
          </Loaded>
          {app.installed === false ? null : (
            <div className="flex flex-col gap-2">
              <p aria-hidden="true" className="text-micro font-semibold text-ink-subtle">
                Data
              </p>
              <RadioGroup
                label="Data"
                value={data}
                onValueChange={(v) => setData(v as "data" | "empty")}
                options={DATA_OPTIONS}
              />
            </div>
          )}
          {to ? <Summary plan={plan.data} loading={plan.isLoading} error={plan.error} mode={mode} /> : null}
          <Outcome error={run.error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={mode === "move" ? "danger" : "primary"}
              disabled={!to || !plan.data || plan.data.problem !== null}
            >
              {plan.data?.needsApproval ? `Approve and ${verb.toLowerCase()}` : verb}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

/** What will happen, before anything does: the name there, what goes, how much, what to approve and set up. */
function Summary({
  plan,
  loading,
  error,
  mode,
}: {
  plan: Plan | undefined;
  loading: boolean;
  error: Error | null;
  mode: TransferMode;
}) {
  if (loading) return <p className="text-ui text-ink-muted">Working out what goes along…</p>;
  if (error) return <Outcome error={error} />;
  if (!plan) return null;
  if (plan.problem)
    return (
      <Callout tone="warning" title="This can't be done">
        {plan.problem}
      </Callout>
    );
  const amount = plan.withData
    ? `About ${formatBytes(plan.data.bytes + plan.data.fileBytes)}${plan.data.rows > 0 ? `, ${plan.data.rows.toLocaleString("en")} ${plan.data.rows === 1 ? "row" : "rows"}` : ""}.`
    : `About ${formatBytes(plan.data.fileBytes)} of files.`;
  const missing = plan.secrets.filter((s) => !s.presentThere);
  return (
    <section aria-label="What will happen" className="flex flex-col gap-2 rounded-md bg-well p-3 text-ui">
      <p>
        <span className="font-semibold">{plan.name}</span> {mode === "copy" ? "is copied to" : "moves to"}{" "}
        <span className="font-semibold">{plan.toSpace.name}</span>
        {plan.nameTaken ? `, since ${plan.toSpace.name} already has a "${plan.sourceName}"` : ""}.{" "}
        {plan.installed ? "" : "It is a draft there too. "}
        {amount}
      </p>
      <ul className="flex list-disc flex-col gap-0.5 pl-5 text-ink-muted">
        {plan.includes.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {plan.needsApproval ? (
        <div className="flex flex-col gap-1">
          <p className="font-semibold">It will be allowed to</p>
          <ul className="flex flex-col gap-1">
            {plan.capabilities
              .filter((c) => c.capability !== "storage")
              .map((c) => (
                <li key={c.capability} className="rounded-sm bg-sheet px-3 py-1.5">
                  {c.description}
                </li>
              ))}
          </ul>
        </div>
      ) : null}
      {missing.length > 0 ? (
        <Callout tone="warning" title="Set these up there">
          {`${plan.toSpace.name} doesn't have ${missing.map((s) => s.name).join(", ")}. Secret values are never copied.`}
        </Callout>
      ) : null}
      {plan.notes.length > 0 ? (
        <ul className="flex flex-col gap-1 text-ink-muted">
          {plan.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const STEP_WORDS: Record<string, string> = {
  files: "Copying its files",
  data: "Copying its data",
  installing: "Installing it there",
  done: "Finishing",
};

function Running({
  progress,
  cancelling,
  onCancel,
}: {
  progress: { step: string; done: number; total: number } | null;
  cancelling: boolean;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-col gap-3" role="status">
      <p className="text-ui">
        {cancelling ? "Cancelling…" : (STEP_WORDS[progress?.step ?? "files"] ?? "Copying")}
      </p>
      <Meter value={progress?.done ?? 0} max={progress?.total || 1} label="Copied so far" warn={false} />
      <p className="font-mono text-micro tabular-nums text-ink-muted">
        {progress && progress.total > 0
          ? `${formatBytes(progress.done)} of ${formatBytes(progress.total)}`
          : "Starting"}
      </p>
      <div className="flex justify-end">
        <Button variant="ghost" disabled={cancelling || progress?.step === "installing"} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Done({
  result,
  mode,
  spaceName,
  onOpen,
  onClose,
}: {
  result: Result;
  mode: TransferMode;
  spaceName: string;
  onOpen: () => void;
  onClose: () => void;
}) {
  if (result.status === "cancelled")
    return (
      <>
        <Callout tone="info" title="Cancelled">
          Nothing was left in {spaceName}, and the app here is as it was.
        </Callout>
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </div>
      </>
    );
  return (
    <>
      <Callout tone="success" title={mode === "copy" ? "Copied" : "Moved"}>
        {mode === "copy"
          ? `${spaceName} now has ${result.name}, a separate copy: changing one leaves the other as it is.`
          : `${result.name} is in ${spaceName} now, and no longer here.`}
      </Callout>
      {result.notes.length > 0 ? (
        <ul className="flex flex-col gap-1 text-ui text-ink-muted">
          {result.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Done
        </Button>
        <Button variant="primary" onClick={onOpen}>
          Open it there
        </Button>
      </div>
    </>
  );
}
