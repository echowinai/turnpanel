import { ArchiveBoxArrowDownIcon, FolderIcon } from "@heroicons/react/24/outline";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiError, skillTools } from "@turnpanel/api";
import { useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useApi, useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import {
  Callout,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  Group,
  Labeled,
  ListRow,
  Loaded,
  Outcome,
  Page,
  Sections,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { SearchField } from "../design/search-field";
import { Segmented } from "../design/segmented";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { toBase64 } from "../jobs/attachments";
import { FILE_WRITE_MAX_BYTES } from "../jobs/limits";
import { type FuzzyMatch, fuzzySearch } from "../palette/fuzzy";
import { HostFolderPicker } from "../settings/HostFolderPicker";
import { useSpace } from "../spaces/SpaceLayout";
import { spacePath } from "../spaces/sections";
import { CopySkillDialog } from "./CopySkillDialog";
import { SkillCard } from "./SkillCard";
import { SkillEditor } from "./SkillEditor";
import { SkillMetadata } from "./SkillMetadata";
import { authorText, newSkillText } from "./skill-text";

type Source = "all" | "written" | "imported" | "native";

/** The review notice and the editor under an open skill. */
function SkillDetail({
  spaceId,
  skill,
  onDirty,
}: {
  spaceId: string;
  skill: skillTools.SkillSummary;
  onDirty: (dirty: boolean) => void;
}) {
  const { name, thirdParty, nativeId, readOnly } = skill;
  const client = useQueryClient();
  const can = useCan(useSpace());
  const review = useToolMutation("skills.review", { space: spaceId });
  return (
    <div className="flex flex-col gap-2">
      {thirdParty ? (
        <div>
          <Callout tone="warning" title="Not reviewed yet">
            This skill came from outside and nobody here has read it. Read it before you trust it. You can
            edit it once it is marked as reviewed.
            {can("skills.review") ? (
              <span className="mt-2 block">
                <Button
                  size="sm"
                  variant="neutral"
                  disabled={review.isPending}
                  onClick={() =>
                    review.mutate(
                      { skill: name, decision: "trust" },
                      { onSuccess: () => void client.invalidateQueries({ queryKey: ["tool"] }) },
                    )
                  }
                >
                  Mark as reviewed
                </Button>
              </span>
            ) : null}
          </Callout>
          <Outcome error={review.error} />
        </div>
      ) : null}
      <SkillEditor
        spaceId={spaceId}
        name={name}
        nativeId={nativeId}
        readOnly={thirdParty || readOnly === true}
        onDirty={onDirty}
      />
    </div>
  );
}

/** Install skills from a folder on the server, picked by browsing or typed (`skills.install`). */
function InstallDialog({
  open,
  onOpenChange,
  spaceId,
  onInstalled,
  onBrowseHarnesses,
  mayInstall,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  onInstalled: (names: string[]) => void;
  onBrowseHarnesses: () => void;
  mayInstall: boolean;
}) {
  const client = useQueryClient();
  const install = useToolMutation("skills.install", { space: spaceId });
  const [from, setFrom] = useState("");
  const [archive, setArchive] = useState<File | null>(null);
  const [archiveError, setArchiveError] = useState<Error | null>(null);
  const [readingArchive, setReadingArchive] = useState(false);
  const [name, setName] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [done, setDone] = useState<string[] | null>(null);
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setFrom("");
      setArchive(null);
      setArchiveError(null);
      setName("");
      setDone(null);
      install.reset();
    }
  };
  return (
    <>
      <FormDialog open={open} onOpenChange={close} title="Import skills">
        {!done ? (
          <Button
            className="self-start"
            onClick={() => {
              close(false);
              onBrowseHarnesses();
            }}
          >
            Browse harness skills
          </Button>
        ) : null}
        {done ? (
          <>
            <Callout
              tone="success"
              title={done.length === 1 ? "Installed 1 skill" : `Installed ${done.length} skills`}
            >
              {done.join(", ")}. {done.length === 1 ? "It is" : "They are"} marked Not reviewed until someone
              here has read {done.length === 1 ? "it" : "them"}.
            </Callout>
            <div className="flex justify-end">
              <Button variant="primary" onClick={() => close(false)}>
                Done
              </Button>
            </div>
          </>
        ) : mayInstall ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const send = (source: { from: string } | { archive: string }) =>
                install.mutate(
                  { ...source, ...(name.trim() ? { name: name.trim() } : {}) },
                  {
                    onSuccess: (r) => {
                      setDone(r.installed);
                      onInstalled(r.installed);
                      void client.invalidateQueries({ queryKey: ["tool"] });
                    },
                  },
                );
              if (archive) {
                setReadingArchive(true);
                setArchiveError(null);
                void toBase64(archive)
                  .then((contents) => send({ archive: contents }))
                  .catch(() => setArchiveError(new Error("Couldn't read that ZIP file.")))
                  .finally(() => setReadingArchive(false));
              } else send({ from: from.trim() });
            }}
          >
            <p className="text-ui text-ink-muted">
              Choose a ZIP archive or a skill folder on the computer TurnPanel runs on.
            </p>
            <Labeled label="ZIP archive">
              <input
                className={field}
                type="file"
                accept=".zip,application/zip"
                onChange={(event) => {
                  const selected = event.target.files?.[0] ?? null;
                  setArchive(selected);
                  setArchiveError(
                    selected && selected.size > FILE_WRITE_MAX_BYTES
                      ? new Error("Choose a ZIP archive under 8 MiB.")
                      : null,
                  );
                }}
              />
            </Labeled>
            <Labeled label="Folder">
              <div className="flex gap-2">
                <input
                  className={`${field} font-mono`}
                  placeholder="/home/sam/skills/standup"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                />
                <Button onClick={() => setBrowsing(true)}>
                  <FolderIcon aria-hidden="true" className="size-4" />
                  Browse
                </Button>
              </div>
            </Labeled>
            <Labeled label="Name (optional)" hint="Only for a single skill: install it under another name.">
              <input
                className={field}
                value={name}
                onChange={(e) => setName(e.target.value.trim().toLowerCase())}
              />
            </Labeled>
            <Outcome error={archiveError ?? install.error} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={
                  (!archive && !from.trim()) || Boolean(archiveError) || install.isPending || readingArchive
                }
              >
                {install.isPending ? "Installing" : "Install"}
              </Button>
            </div>
          </form>
        ) : null}
      </FormDialog>
      <HostFolderPicker
        open={browsing}
        onOpenChange={setBrowsing}
        title="Choose the folder to install from"
        onChoose={setFrom}
      />
    </>
  );
}

interface Hit {
  name: FuzzyMatch | undefined;
  description: FuzzyMatch | undefined;
}

/** Skills, and the proposed revisions waiting for a space admin's review (screens.md section 2). */
export function SkillsPage() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const [params, setParams] = useSearchParams();
  const open = params.get("skill");
  const openNative = params.get("source");
  const detailDirty = useRef(false);
  const setOpen = (name: string | null, nativeId?: string) =>
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (name) next.set("skill", name);
      else next.delete("skill");
      if (nativeId) next.set("source", nativeId);
      else next.delete("source");
      return next;
    });
  const [creating, setCreating] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [copying, setCopying] = useState<skillTools.SkillSummary | null>(null);
  const [deleting, setDeleting] = useState<skillTools.SkillSummary | null>(null);
  const [harness, setHarness] = useState("");
  const [sort, setSort] = useState("relevance");
  const [newName, setNewName] = useState("");
  const [source, setSource] = useState<Source>("all");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const create = useToolMutation("skills.edit", { space: space.id });
  const remove = useToolMutation("skills.remove", { space: space.id });
  const configure = useToolMutation("skills.configure", { space: space.id });
  const api = useApi();
  const skills = useQuery<{ items: skillTools.SkillSummary[] }, ApiError>({
    queryKey: toolKey("skills.find", space.id, { includeNative: true }),
    queryFn: async ({ signal }) => {
      const items: skillTools.SkillSummary[] = [];
      for (let offset = 0; ; offset += 100) {
        const page = await api.callTool(
          "skills.find",
          {
            query: "",
            limit: 100,
            includeNative: true,
            ...(offset > 0 ? { offset } : {}),
          },
          { space: space.id, signal },
        );
        items.push(...page.items);
        if (page.items.length < 100) return { items };
      }
    },
  });
  const exported = useToolMutation("skills.export", { space: space.id });
  const exportArchive = (skill: skillTools.SkillSummary) =>
    exported.mutate(
      { skill: skill.name, ...(skill.nativeId ? { nativeId: skill.nativeId } : {}) },
      {
        onSuccess: ({ filename, archive }) => {
          const url = URL.createObjectURL(
            new Blob([Uint8Array.from(atob(archive), (c) => c.charCodeAt(0))], { type: "application/zip" }),
          );
          const link = document.createElement("a");
          link.href = url;
          link.download = filename;
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        },
      },
    );
  const mayReview = can("skills.review");
  const proposals = useTool("skills.review", { decision: "list" }, { space: space.id, enabled: mayReview });
  const review = useToolMutation("skills.review", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("skills.review", space.id) }),
  });
  const waiting = (proposals.data?.items ?? []).filter((r) => r.status === "proposed");
  const proposedBy = new Map<string, number>();
  for (const r of waiting) proposedBy.set(r.skill, (proposedBy.get(r.skill) ?? 0) + 1);
  const refresh = () => void client.invalidateQueries({ queryKey: ["tool"] });

  const all = skills.data?.items;
  const harnesses = [
    ...new Set(all?.flatMap((item) => item.sources?.map((source) => source.harness) ?? [])),
  ].sort();
  const detail = all?.find((item) => item.name === open && (item.nativeId ?? null) === openNative);
  const counts = {
    all: all?.length ?? 0,
    written: all?.filter((s) => !s.imported && !s.nativeId).length ?? 0,
    imported: all?.filter((s) => s.imported).length ?? 0,
    native: all?.filter((s) => s.nativeId).length ?? 0,
  };
  const ranked = useMemo(() => {
    if (!all) return [];
    const pool = all.filter((item) => {
      if (harness === "TurnPanel" && item.nativeId) return false;
      if (harness && harness !== "TurnPanel" && !item.sources?.some((entry) => entry.harness === harness))
        return false;
      if (source === "native") return Boolean(item.nativeId);
      if (source === "written") return !item.nativeId && !item.imported;
      if (source === "imported") return item.imported;
      return true;
    });
    const results = fuzzySearch(pool, query, {
      keys: [
        { get: (s) => s.name, name: "name", weight: 2 },
        { get: (s) => s.description, name: "description" },
        { get: (s) => s.triggers.join(" "), name: "triggers" },
      ],
    }).map((r): { skill: (typeof pool)[number]; hit: Hit } => ({
      skill: r.item,
      hit: { name: r.matches.name, description: r.matches.description },
    }));
    if (sort === "name") results.sort((a, b) => a.skill.name.localeCompare(b.skill.name));
    if (sort === "updated")
      results.sort((a, b) => (b.skill.modifiedAt ?? "").localeCompare(a.skill.modifiedAt ?? ""));
    return results;
  }, [all, source, query, harness, sort]);
  const searching = query.trim() !== "";

  const removeSkill = (skill: skillTools.SkillSummary) =>
    remove.mutate(
      { skill: skill.name, ...(skill.nativeId ? { nativeId: skill.nativeId } : {}) },
      {
        onSuccess: () => {
          if (open === skill.name) setOpen(null);
          setDeleting(null);
          refresh();
        },
      },
    );
  const copyDialog = copying ? (
    <CopySkillDialog
      open
      onOpenChange={(open) => {
        if (!open) setCopying(null);
      }}
      spaceId={space.id}
      skill={copying.name}
      nativeId={copying.nativeId}
    />
  ) : null;

  if (detail) {
    const canLeave = () => !detailDirty.current || window.confirm("Discard your unsaved skill changes?");
    const prompt = detail.nativeId
      ? `Use the ${detail.name} skill from ${detail.sources?.[0]?.harness ?? "the harness"} (skills.use, nativeId ${detail.nativeId}).`
      : `Use the ${detail.name} skill.`;
    return (
      <Page
        title={detail.name}
        description={detail.description}
        actions={
          <>
            <Button
              onClick={() => {
                if (canLeave()) setOpen(null);
              }}
            >
              All skills
            </Button>
            {can("jobs.start") ? (
              <Link
                className={buttonLinkClass("tonal", "sm")}
                onClick={(event) => {
                  if (!canLeave()) event.preventDefault();
                }}
                to={`${spacePath(space.id)}/new?prompt=${encodeURIComponent(prompt)}`}
              >
                Use in a new job
              </Link>
            ) : null}
            {can("skills.copy") && (!detail.readOnly || detail.nativeId) ? (
              <Button onClick={() => setCopying(detail)}>
                {detail.nativeId && detail.readOnly
                  ? "Copy to space to edit"
                  : detail.nativeId
                    ? "Import or copy"
                    : "Copy to space"}
              </Button>
            ) : null}
            {can("skills.export") ? (
              <Button disabled={exported.isPending} onClick={() => exportArchive(detail)}>
                Export ZIP
              </Button>
            ) : null}
            {can("skills.remove") && !detail.readOnly ? (
              <Button variant="ghost" onClick={() => setDeleting(detail)}>
                Delete skill
              </Button>
            ) : null}
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <SkillMetadata skill={detail} showTriggers />
          {exported.error ? <Outcome error={exported.error} /> : null}
          <SkillDetail
            key={detail.nativeId ?? detail.name}
            spaceId={space.id}
            skill={detail}
            onDirty={(dirty) => {
              detailDirty.current = dirty;
            }}
          />
        </div>
        {copyDialog}
        <ConfirmDialog
          open={Boolean(deleting)}
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          title={`Delete ${detail.name}?`}
          danger
          confirmLabel="Delete skill"
          pending={remove.isPending}
          error={remove.error}
          onConfirm={() => removeSkill(detail)}
        >
          <p>
            {detail.nativeId
              ? `Remove ${detail.sources?.[0]?.path ?? detail.path} from ${detail.sources?.[0]?.harness ?? "the harness"}? Any shared copy in TurnPanel is kept.`
              : `All files in /space/skills/${detail.name} will be removed. Revision history is kept.`}
          </p>
        </ConfirmDialog>
      </Page>
    );
  }

  return (
    <Page
      title="Skills"
      description="Shared skills and skills from your harnesses."
      actions={
        <>
          {can("skills.install") || can("skills.edit") ? (
            <Button onClick={() => setInstalling(true)}>
              <ArchiveBoxArrowDownIcon aria-hidden="true" className="size-4" />
              Import
            </Button>
          ) : null}
          {can("skills.edit") ? (
            <Button variant="primary" onClick={() => setCreating(true)}>
              New skill
            </Button>
          ) : null}
        </>
      }
    >
      <Sections>
        {mayReview && waiting.length > 0 ? (
          <Group title={`Proposed changes (${waiting.length})`} note="Nothing changes until you apply one.">
            <ul className="flex flex-col">
              {waiting.map((r) => (
                <ListRow
                  key={r.id}
                  leading={<StatusDot look="attention" />}
                  title={`${r.skill}, revision ${r.revision}`}
                  detail={
                    <>
                      {r.files.join(", ") || "No files listed"}, by {authorText(r.author)} ·{" "}
                      <Time iso={r.createdAt} />
                      {r.preview ? (
                        <details className="my-2">
                          <summary className="cursor-pointer">Review SKILL.md</summary>
                          {r.preview.before ? (
                            <div>
                              <p className="text-micro font-semibold">Current SKILL.md</p>
                              <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded bg-well p-2">
                                {r.preview.before}
                              </pre>
                            </div>
                          ) : null}
                          {r.preview.after ? (
                            <div>
                              <p className="text-micro font-semibold">Proposed SKILL.md</p>
                              <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded bg-well p-2">
                                {r.preview.after}
                              </pre>
                            </div>
                          ) : null}
                        </details>
                      ) : null}
                    </>
                  }
                  trailing={
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={review.isPending}
                        onClick={() => review.mutate({ revisionId: r.id, decision: "reject" })}
                      >
                        Reject
                      </Button>
                      <Button
                        size="sm"
                        variant="tonal"
                        disabled={review.isPending}
                        onClick={() => review.mutate({ revisionId: r.id, decision: "apply" })}
                      >
                        Apply
                      </Button>
                    </>
                  }
                />
              ))}
            </ul>
            {review.error ? <Outcome error={review.error} /> : null}
          </Group>
        ) : null}

        <Group
          title="In this space"
          note={all ? `${all.length} ${all.length === 1 ? "skill" : "skills"}` : undefined}
        >
          {notice ? <Callout tone="success">{notice}</Callout> : null}
          <Segmented
            kind="filter"
            label="Filter by source"
            segments={[
              { id: "all", label: "All", count: counts.all },
              { id: "written", label: "Written here", count: counts.written },
              { id: "imported", label: "Imported", count: counts.imported },
              { id: "native", label: "Harness folders", count: counts.native },
            ]}
            value={source}
            onChange={setSource}
            trailing={
              <div className="flex w-full items-center gap-3 sm:w-auto">
                {searching ? <span className="text-micro text-ink-subtle">{ranked.length} found</span> : null}
                <SearchField
                  className="min-w-0 flex-1 sm:w-56 sm:flex-none"
                  label="Search skills"
                  value={query}
                  onChange={setQuery}
                />
              </div>
            }
          />
          <div className="flex flex-wrap gap-2">
            <select
              className={`${field} min-w-0 sm:w-48`}
              aria-label="Filter by harness"
              value={harness}
              onChange={(event) => setHarness(event.target.value)}
            >
              <option value="">All sources</option>
              <option>TurnPanel</option>
              {harnesses.map((label) => (
                <option key={label}>{label}</option>
              ))}
            </select>
            <select
              className={`${field} min-w-0 sm:w-40`}
              aria-label="Sort skills"
              value={sort}
              onChange={(event) => setSort(event.target.value)}
            >
              <option value="relevance">Default order</option>
              <option value="name">Name</option>
              <option value="updated">Last edited</option>
            </select>
          </div>
          <Outcome error={remove.error ?? configure.error ?? exported.error} />
          <Loaded
            query={skills}
            label="Loading skills"
            empty={
              <EmptyState title="No skills yet">Harnesses write them as they learn how you work.</EmptyState>
            }
            isEmpty={(d) => d.items.length === 0}
          >
            {() =>
              ranked.length === 0 ? (
                <p className="text-ui text-ink-muted">
                  {searching
                    ? `No skills match ${query.trim()}.`
                    : source === "imported"
                      ? "No imported skills yet. Install one above."
                      : "No skills match these filters."}
                </p>
              ) : (
                <ul aria-label="Skills" className="flex flex-col gap-3">
                  {ranked.map(({ skill: s, hit }) => (
                    <SkillCard
                      key={s.nativeId ?? s.name}
                      skill={s}
                      open={false}
                      proposed={s.nativeId ? 0 : (proposedBy.get(s.name) ?? 0)}
                      nameMatch={hit.name}
                      descriptionMatch={hit.description}
                      mayEdit={can("skills.edit") && !s.readOnly}
                      mayRemove={can("skills.remove") && !s.readOnly}
                      mayConfigure={can("skills.configure") && !s.nativeId && !s.readOnly}
                      mayCopy={can("skills.copy") && (!s.readOnly || Boolean(s.nativeId))}
                      onCopy={() => setCopying(s)}
                      onExport={can("skills.export") ? () => exportArchive(s) : undefined}
                      busy={remove.isPending || configure.isPending}
                      onToggleOpen={() => setOpen(s.name, s.nativeId)}
                      onToggleSelfEvolving={(selfEvolving) =>
                        configure.mutate({ skill: s.name, selfEvolving }, { onSuccess: refresh })
                      }
                      onRemove={() => removeSkill(s)}
                    />
                  ))}
                </ul>
              )
            }
          </Loaded>
        </Group>
      </Sections>
      {copyDialog}
      <InstallDialog
        open={installing}
        onOpenChange={setInstalling}
        spaceId={space.id}
        mayInstall={can("skills.install")}
        onBrowseHarnesses={() => {
          setSource("native");
          setHarness("");
          setQuery("");
        }}
        onInstalled={(names) => {
          setSource("all");
          setNotice(
            `Installed ${names.join(", ")}. Read ${names.length === 1 ? "it" : "them"} before you trust ${names.length === 1 ? "it" : "them"}.`,
          );
        }}
      />
      <FormDialog open={creating} onOpenChange={setCreating} title="New skill">
        <Labeled label="Name" hint="Lower case letters, numbers and dashes, such as release-notes.">
          <input
            className={field}
            maxLength={64}
            value={newName}
            onChange={(e) => setNewName(e.target.value.trim().toLowerCase())}
          />
        </Labeled>
        <Outcome error={create.error} />
        <div className="flex justify-end">
          <Button
            variant="primary"
            disabled={!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(newName) || create.isPending}
            onClick={() =>
              create.mutate(
                { skill: newName, path: "SKILL.md", content: newSkillText(newName), expectedContent: null },
                {
                  onSuccess: () => {
                    void client.invalidateQueries({ queryKey: ["tool"] });
                    setCreating(false);
                    setOpen(newName);
                    setNewName("");
                  },
                },
              )
            }
          >
            Create skill
          </Button>
        </div>
      </FormDialog>
    </Page>
  );
}
