import { healthTools } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { formatBytes } from "../design/format";
import {
  Callout,
  FormDialog,
  Group,
  Labeled,
  ListRow,
  Loaded,
  Outcome,
  Page,
  Sections,
  Select,
} from "../design/kit";
import { type DotLook, StatusDot } from "../design/status-dot";
import { Time } from "../design/time";

const { LOG_LEVELS } = healthTools;
type LogLevel = healthTools.LogLevel;
type Check = ToolOutput<"health.checks">["checks"][number];

const WORDS: Record<Check["status"], { word: string; dot: DotLook }> = {
  critical: { word: "Needs attention", dot: "failed" },
  warn: { word: "Warning", dot: "attention" },
  unknown: { word: "Unknown", dot: "none" },
  info: { word: "Note", dot: "none" },
  pass: { word: "Fine", dot: "ok" },
};

function Checks() {
  const checks = useTool("health.checks", {});
  return (
    <Group
      title="Checks"
      actions={
        <Button size="sm" variant="ghost" disabled={checks.isFetching} onClick={() => void checks.refetch()}>
          {checks.isFetching ? "Checking" : "Check again"}
        </Button>
      }
    >
      <Loaded query={checks} label="Running health checks" rows={5}>
        {(d) => (
          <>
            <p role="status" className="-mt-1 text-ui text-ink-muted">
              {WORDS[d.overall].word}, checked <Time iso={d.checkedAt} />
            </p>
            <ul aria-label="Health checks" className="flex flex-col">
              {d.checks.map((c) => (
                <ListRow
                  key={`${c.id}-${c.spaceId ?? ""}`}
                  leading={<StatusDot look={WORDS[c.status].dot} />}
                  title={c.title}
                  stackTrailing
                  detail={
                    <span className="block whitespace-normal [overflow-wrap:anywhere]">{c.detail}</span>
                  }
                  trailing={
                    <>
                      <span className="text-ui text-ink-muted">{WORDS[c.status].word}</span>
                      {c.fix?.route ? (
                        <Link className="text-ui link" to={c.fix.route}>
                          {c.fix.label}
                        </Link>
                      ) : c.fix?.command ? (
                        <code className="font-mono text-micro max-sm:hidden">{c.fix.command}</code>
                      ) : null}
                    </>
                  }
                />
              ))}
            </ul>
          </>
        )}
      </Loaded>
    </Group>
  );
}

function Logs() {
  const [level, setLevel] = useState<LogLevel>("info");
  const [component, setComponent] = useState("");
  const [shown, setShown] = useState(false);
  const logs = useTool(
    "health.logs",
    { level, limit: 200, ...(component ? { component } : {}) },
    { enabled: shown },
  );
  return (
    <Group
      title="Logs"
      note="Diagnostics from this node with secrets removed. The audit log is the record of who did what."
      actions={
        <Button size="sm" variant="ghost" aria-expanded={shown} onClick={() => setShown((v) => !v)}>
          {shown ? "Hide logs" : "Show logs"}
        </Button>
      }
    >
      {shown ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-40 shrink-0">
              <Select
                size="sm"
                label="Level and above"
                value={level}
                onValueChange={setLevel}
                options={LOG_LEVELS.map((l) => ({ value: l, label: `${l} and above` }))}
              />
            </div>
            <div className="w-48 shrink-0">
              <Select
                size="sm"
                label="Component"
                value={component}
                onValueChange={setComponent}
                options={[
                  { value: "", label: "All components" },
                  ...(logs.data?.components ?? []).map((c) => ({ value: c, label: c })),
                ]}
              />
            </div>
          </div>
          <Loaded
            query={logs}
            label="Loading logs"
            rows={4}
            empty="No log lines match."
            isEmpty={(d) => d.lines.length === 0}
          >
            {(d) => (
              <pre className="max-h-96 overflow-auto whitespace-pre rounded-md bg-well p-4 font-mono text-micro">
                {d.lines
                  .map((l) => `${l.time.slice(11, 19)} ${l.level.padEnd(5)} ${l.component}: ${l.message}`)
                  .join("\n")}
              </pre>
            )}
          </Loaded>
        </>
      ) : null}
    </Group>
  );
}

function Report({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const create = useToolMutation("health.report");
  const send = useToolMutation("health.report");
  const [description, setDescription] = useState("");
  const report = create.data;
  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          create.reset();
          send.reset();
        }
      }}
      title="Report a problem"
    >
      {report ? (
        <div className="flex flex-col gap-4">
          <p className="text-ui">
            Saved on this node at <span className="break-all font-mono">{report.path}</span>. Nothing has been
            sent.
          </p>
          <ul className="flex flex-col gap-1 rounded-md bg-well p-3 text-ui">
            {report.files.map((f) => (
              <li key={f.name}>
                <span className="font-mono">{f.name}</span>{" "}
                <span className="font-mono text-micro text-ink-subtle">{formatBytes(f.bytes)}</span>
                <span className="block text-micro text-ink-muted">{f.summary}</span>
              </li>
            ))}
          </ul>
          {report.sendUnavailable ? <p className="text-ui text-ink-muted">{report.sendUnavailable}</p> : null}
          <Outcome
            error={send.error}
            done={
              send.data?.reference
                ? `Sent. Reference ${send.data.reference}.`
                : send.data?.sentTo
                  ? `Sent to ${send.data.sentTo}.`
                  : undefined
            }
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            {report.sendUnavailable ? null : (
              <Button
                variant="primary"
                disabled={send.isPending || send.isSuccess}
                onClick={() => send.mutate({ action: "send", reportId: report.reportId })}
              >
                Send to TurnPanel support
              </Button>
            )}
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate({ action: "create", description: description.trim(), hours: 24 });
          }}
        >
          <p className="-mt-2 text-ui text-ink-muted">
            The report is built on this node for you to read first. It never holds job content, files, memory
            or secrets.
          </p>
          <Labeled label="What went wrong">
            <textarea
              className={`${field} h-auto min-h-28 py-3`}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Labeled>
          <Outcome error={create.error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={create.isPending || !description.trim()}>
              {create.isPending ? "Building the report" : "Build report"}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

export function HealthPage() {
  const can = useCan();
  const [reporting, setReporting] = useState(false);
  if (!can("health.checks"))
    return (
      <Page title="Health">
        <Callout tone="info">
          Health is for organization admins, and for space admins in their own spaces.
        </Callout>
      </Page>
    );
  return (
    <Page
      title="Health"
      actions={
        <Button variant="primary" onClick={() => setReporting(true)}>
          Report a problem
        </Button>
      }
    >
      <Sections>
        <Checks />
        <Logs />
      </Sections>
      <Report open={reporting} onOpenChange={setReporting} />
    </Page>
  );
}
