import { useQueryClient } from "@tanstack/react-query";
import type { extensionTools } from "@turnpanel/api";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import {
  Callout,
  Check,
  Chip,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  Group,
  ListRow,
  Loaded,
  Outcome,
  Select,
} from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";

type Source = extensionTools.ExtensionSource;
type Where = "installed" | "catalogue" | "marketplace";
type Item = ToolOutput<"extensions.list">["items"][number];
type Plan = ToolOutput<"extensions.plan">;

const VIEWS: readonly { id: Where; label: string }[] = [
  { id: "installed", label: "Installed" },
  { id: "catalogue", label: "Catalogue" },
  { id: "marketplace", label: "Marketplace" },
];

const ACTION_WORDS: Record<Plan["resources"][number]["action"], string> = {
  add: "New here",
  replace: "Updated",
  unchanged: "Unchanged",
  keep: "Kept, you changed it",
  conflict: "Conflict",
  remove: "Removed",
};

const sourceOf = (item: Item): Source =>
  item.where === "marketplace"
    ? { kind: "marketplace", extensionId: item.extensionId, version: item.version }
    : { kind: "catalogue", extensionId: item.extensionId, version: item.version };

/** What an install would change, shown in full before anything is written (extensions.md). */
function PlanDialog({
  spaceId,
  source,
  onClose,
}: {
  spaceId: string;
  source: Source | null;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const can = useCan(useSpace());
  const plan = useTool(
    "extensions.plan",
    { source: source as Source },
    { space: spaceId, enabled: source !== null },
  );
  const install = useToolMutation("extensions.install", { space: spaceId });
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [replace, setReplace] = useState<Set<string>>(new Set());
  const close = () => {
    install.reset();
    setSkip(new Set());
    setReplace(new Set());
    onClose();
  };
  const toggle = (set: Set<string>, id: string, change: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    change(next);
  };

  return (
    <FormDialog open={source !== null} onOpenChange={(o) => !o && close()} title="Review before installing">
      <Loaded query={plan} label="Reading the extension" rows={3}>
        {(p) => (
          <div className="flex flex-col gap-4">
            <div>
              <p className="text-body font-medium">
                {p.name} <span className="font-mono text-micro text-ink-subtle">{p.version}</span>
              </p>
              <p className="text-ui text-ink-muted">{p.description}</p>
              <p className="mt-1 text-micro text-ink-subtle">
                {p.license},{" "}
                {p.signature.ok ? `signed by ${p.signature.publisher ?? "a known publisher"}` : "not signed"}
              </p>
            </div>
            {p.blockers.length > 0 ? (
              <Callout tone="danger" title="This can't be installed">
                {p.blockers.join(" ")}
              </Callout>
            ) : null}
            {p.warnings.length > 0 ? <Callout tone="warning">{p.warnings.join(" ")}</Callout> : null}
            <ul aria-label="Resources" className="flex flex-col gap-1">
              {p.resources.map((r) => (
                <li key={r.id} className="rounded-sm bg-well px-3 py-2 text-ui">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-medium" title={r.destination}>
                      {r.id}
                    </span>
                    <Chip>{r.kind.replaceAll("_", " ")}</Chip>
                    <Chip
                      tone={r.action === "conflict" ? "danger" : r.action === "keep" ? "warning" : "neutral"}
                    >
                      {ACTION_WORDS[r.action]}
                    </Chip>
                  </div>
                  {r.summary ? <p className="mt-1 text-micro text-ink-muted">{r.summary}</p> : null}
                  {r.note ? <p className="mt-1 text-micro text-ink-muted">{r.note}</p> : null}
                  {r.shown.map((s) => (
                    <details key={s.path} className="mt-1">
                      <summary className="cursor-pointer text-micro text-ink-subtle">Read {s.path}</summary>
                      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-micro">
                        {s.text}
                      </pre>
                    </details>
                  ))}
                  <div className="mt-1 flex flex-wrap gap-4">
                    {r.optional ? (
                      <Check
                        label={`Install ${r.id}`}
                        checked={!skip.has(r.id)}
                        onCheckedChange={() => toggle(skip, r.id, setSkip)}
                      />
                    ) : null}
                    {r.action === "conflict" ? (
                      <Check
                        label={`Replace what is at ${r.destination}`}
                        checked={replace.has(r.id)}
                        onCheckedChange={() => toggle(replace, r.id, setReplace)}
                      />
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            <p className="text-micro text-ink-subtle">Automations install switched off.</p>
            <Outcome
              error={install.error}
              done={
                install.isSuccess
                  ? `Installed ${install.data.written.length} resources.${
                      install.data.automationsOff.length > 0
                        ? " Automations are off until you switch them on."
                        : ""
                    }`
                  : undefined
              }
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={close}>
                {install.isSuccess ? "Done" : "Cancel"}
              </Button>
              {can("extensions.install") && !install.isSuccess ? (
                <Button
                  variant="primary"
                  disabled={p.blockers.length > 0 || install.isPending}
                  onClick={() =>
                    install.mutate(
                      {
                        source: source as Source,
                        include: p.resources.filter((r) => !skip.has(r.id)).map((r) => r.id),
                        replaceExisting: [...replace],
                        expectedDigest: p.digest,
                      },
                      { onSuccess: () => void client.invalidateQueries({ queryKey: ["tool"] }) },
                    )
                  }
                >
                  {p.mode === "update" ? "Update" : "Install"}
                </Button>
              ) : null}
            </div>
          </div>
        )}
      </Loaded>
    </FormDialog>
  );
}

function FromAddress({ onReview }: { onReview: (source: Source) => void }) {
  const [kind, setKind] = useState<"file" | "url">("url");
  const [value, setValue] = useState("");
  const ok = value.trim().length > 0;
  return (
    <Group
      title="Install from a file or address"
      note="For a package you were given. You see what it would change before anything is written."
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <Select
          label="Where it is"
          value={kind}
          onValueChange={setKind}
          options={[
            { value: "url", label: "Web address" },
            { value: "file", label: "File on the server" },
          ]}
        />
        <div className="min-w-0 flex-1">
          <input
            aria-label={kind === "url" ? "Package address" : "Package path"}
            className={field}
            placeholder={
              kind === "url" ? "https://example.org/sales-desk-1.0.0.tpx" : "/home/sam/sales-desk-1.0.0.tpx"
            }
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </div>
        <Button
          disabled={!ok}
          onClick={() =>
            onReview(
              kind === "url" ? { kind: "url", url: value.trim() } : { kind: "file", path: value.trim() },
            )
          }
        >
          Review
        </Button>
      </div>
    </Group>
  );
}

/** Extensions for this space (v1's Extensions page, over `extensions.*`): installed, the catalogue, the marketplace. */
export function ExtensionsSettings() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const [view, setView] = useState<Where>("installed");
  const [query, setQuery] = useState("");
  const [reviewing, setReviewing] = useState<Source | null>(null);
  const [removing, setRemoving] = useState<Item | null>(null);
  const [removeModified, setRemoveModified] = useState(false);
  const list = useTool(
    "extensions.list",
    { from: view, ...(query.trim() ? { query: query.trim() } : {}) },
    { space: space.id },
  );
  const update = useToolMutation("extensions.update", { space: space.id });
  const remove = useToolMutation("extensions.remove", { space: space.id });
  const refresh = () => void client.invalidateQueries({ queryKey: ["tool"] });
  const mayManage = can("extensions.install");

  return (
    <div className="flex flex-col gap-8">
      <Group
        title="Browse and install"
        note="Skills, programs, apps and automations other people packaged. Nothing is installed until you have read what it does."
      >
        <div role="tablist" aria-label="Where extensions come from" className="flex gap-1">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              role="tab"
              aria-selected={view === v.id}
              onClick={() => setView(v.id)}
              className={`h-8 rounded-sm px-3 text-ui coarse:h-11 ${view === v.id ? "bg-well font-medium text-ink" : "text-ink-muted hover:bg-wash"}`}
            >
              {v.label}
            </button>
          ))}
        </div>
        {view !== "installed" ? (
          <input
            aria-label="Search extensions"
            className={field}
            placeholder="Search extensions"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        ) : null}
        <Loaded
          query={list}
          label="Loading extensions"
          isEmpty={(d) => d.items.length === 0}
          empty={
            <EmptyState title={view === "installed" ? "Nothing installed yet" : "Nothing to show"}>
              {view === "installed" ? "Pick one from the catalogue or the marketplace." : "Try other words."}
            </EmptyState>
          }
        >
          {(d) => (
            <>
              {d.unavailable ? <Callout tone="info">{d.unavailable}</Callout> : null}
              <ul aria-label="Extensions" className="flex flex-col">
                {d.items.map((item) => (
                  <ListRow
                    key={`${item.where}-${item.extensionId}-${item.version}`}
                    title={
                      <>
                        {item.name}{" "}
                        <span className="font-mono text-micro text-ink-subtle">{item.version}</span>
                      </>
                    }
                    detail={item.description}
                    stackTrailing
                    trailing={
                      <>
                        {item.signatureOk === false ? <Chip tone="warning">Unsigned</Chip> : null}
                        {item.installedVersion && item.where !== "installed" ? (
                          <Chip tone="success">Installed {item.installedVersion}</Chip>
                        ) : null}
                        {item.where === "installed" ? (
                          mayManage ? (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  update.mutate(
                                    { extensionId: item.extensionId, replaceExisting: [] },
                                    { onSuccess: refresh },
                                  )
                                }
                              >
                                Update
                              </Button>
                              <Button size="sm" variant="ghost" onClick={() => setRemoving(item)}>
                                Remove
                              </Button>
                            </>
                          ) : null
                        ) : (
                          <Button size="sm" variant="tonal" onClick={() => setReviewing(sourceOf(item))}>
                            {item.installedVersion ? "Review" : "Install"}
                          </Button>
                        )}
                      </>
                    }
                  />
                ))}
              </ul>
            </>
          )}
        </Loaded>
        <Outcome
          error={update.error}
          done={
            update.isSuccess
              ? `Updated to ${update.data.version}.${update.data.kept.length > 0 ? ` ${update.data.kept.length} you changed were kept.` : ""}`
              : undefined
          }
        />
      </Group>
      {mayManage ? <FromAddress onReview={setReviewing} /> : null}

      <PlanDialog spaceId={space.id} source={reviewing} onClose={() => setReviewing(null)} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => {
          if (!o) {
            setRemoving(null);
            setRemoveModified(false);
            remove.reset();
          }
        }}
        title={`Remove ${removing?.name ?? "extension"}?`}
        confirmLabel="Remove"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() =>
          removing &&
          remove.mutate(
            { extensionId: removing.extensionId, removeModified },
            {
              onSuccess: () => {
                setRemoving(null);
                setRemoveModified(false);
                refresh();
              },
            },
          )
        }
      >
        <p>Resources nobody changed are deleted. Ones you changed stay, and then belong to this space.</p>
        <Check
          label="Also delete what I changed"
          checked={removeModified}
          onCheckedChange={setRemoveModified}
        />
      </ConfirmDialog>
    </div>
  );
}
