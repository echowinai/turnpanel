import { ArrowUturnLeftIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { Callout, Chip, ConfirmDialog, Labeled, Loaded, Outcome } from "../design/kit";
import { Segmented } from "../design/segmented";
import { Time } from "../design/time";
import { downloadSpaceFile, FileMediaPreview, PreviewBody } from "../files/FilePreviewDialog";
import { previewKind } from "../files/raw";
import { MessageMarkdown } from "../jobs/markdown";
import { useSpace } from "../spaces/SpaceLayout";
import { SkillFileTree } from "./SkillFileTree";
import {
  authorText,
  frontmatterFields,
  skillProblems,
  skillWarnings,
  splitSkillText,
  stripFrontmatter,
  updateFrontmatter,
} from "./skill-text";

const RichSkillEditor = lazy(() => import("./RichSkillEditor"));
const CodeEditor = lazy(() => import("../files/CodeEditor"));

const SKILL_FILE = "SKILL.md";

/** The folder a skill lives in, from the path `skills.use` reports (`/space/skills/<name>/SKILL.md`). */
const folderOf = (skillPath: string) => skillPath.slice(0, skillPath.lastIndexOf("/"));

/** Revisions of one skill, newest first, each of which can be restored (memory-and-skills.md section 5). */
function History({ spaceId, name, mayRestore }: { spaceId: string; name: string; mayRestore: boolean }) {
  const client = useQueryClient();
  const history = useTool("skills.history", { skill: name }, { space: spaceId });
  const rollback = useToolMutation("skills.rollback", { space: spaceId });
  const [target, setTarget] = useState<number | null>(null);
  return (
    <div className="flex flex-col gap-2">
      <Loaded
        query={history}
        label="Loading history"
        empty={<p className="text-ui text-ink-muted">No revisions yet.</p>}
        isEmpty={(d) => d.items.length === 0}
      >
        {(d) => (
          <ul aria-label="Revisions" className="flex flex-col">
            {d.items.map((r) => (
              <li
                key={r.id}
                className="flex min-h-12 items-center gap-3 rounded-sm px-3 py-1.5 hover:bg-wash"
              >
                <span className="w-8 shrink-0 font-mono text-micro tabular-nums text-ink-muted">
                  #{r.revision}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-ui text-ink" title={r.files.join(", ")}>
                    {r.files.join(", ") || "No files listed"}
                  </div>
                  <div className="truncate text-micro text-ink-subtle">
                    By {authorText(r.author)} · <Time iso={r.createdAt} />
                  </div>
                </div>
                {r.status !== "applied" ? (
                  <Chip tone={r.status === "proposed" ? "warning" : "neutral"}>
                    {r.status === "proposed" ? "Waiting" : "Rejected"}
                  </Chip>
                ) : null}
                {r.revision === d.current ? <Chip tone="success">Current</Chip> : null}
                {mayRestore && r.status === "applied" && r.revision !== d.current ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Restore revision ${r.revision}`}
                    onClick={() => setTarget(r.revision)}
                  >
                    <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
                    Restore
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Loaded>
      <ConfirmDialog
        open={target !== null}
        onOpenChange={(o) => !o && setTarget(null)}
        title={`Restore revision ${target ?? ""}?`}
        confirmLabel="Restore"
        pending={rollback.isPending}
        error={rollback.error}
        onConfirm={() =>
          target !== null &&
          rollback.mutate(
            { skill: name, revision: target },
            {
              onSuccess: () => {
                setTarget(null);
                void client.invalidateQueries({ queryKey: ["tool"] });
              },
            },
          )
        }
      >
        <p>The files go back to how they were then, as a new revision. Nothing in the history is lost.</p>
      </ConfirmDialog>
    </div>
  );
}

function FrontmatterForm({
  text,
  onChange,
  readOnly,
  name,
}: {
  text: string;
  onChange: (text: string) => void;
  readOnly: boolean;
  name: string;
}) {
  const data = frontmatterFields(text);
  const extra = Object.keys(data).filter((key) => !["name", "description", "triggers"].includes(key));
  return (
    <fieldset className="grid grid-cols-1 gap-3 rounded-sm bg-well p-3 sm:grid-cols-2" disabled={readOnly}>
      <legend className="px-1 text-ui font-medium text-ink">Frontmatter</legend>
      <Labeled label="Name" hint={`Matches the skill folder ${name}.`}>
        <input
          className={field}
          maxLength={64}
          value={data.name ?? ""}
          onChange={(e) => onChange(updateFrontmatter(text, "name", e.target.value))}
        />
      </Labeled>
      <Labeled label="Description" hint="Say when to use the skill. Up to 1,024 characters.">
        <textarea
          rows={2}
          className={`${field} h-auto resize-y py-2`}
          maxLength={1024}
          value={data.description ?? ""}
          onChange={(e) => onChange(updateFrontmatter(text, "description", e.target.value))}
        />
      </Labeled>
      <Labeled label="Triggers" hint="Separate phrases with commas.">
        <input
          className={field}
          value={(data.triggers ?? "")
            .replace(/^\[|\]$/g, "")
            .replace(/\r?\n\s*-\s*/g, ", ")
            .replace(/^\s*-\s*/, "")}
          onChange={(e) => onChange(updateFrontmatter(text, "triggers", e.target.value))}
        />
      </Labeled>
      {extra.map((key) => (
        <Labeled key={key} label={key}>
          <input
            className={field}
            value={data[key]}
            readOnly={data[key]?.includes("\n")}
            onChange={(e) => onChange(updateFrontmatter(text, key, e.target.value))}
          />
        </Labeled>
      ))}
    </fieldset>
  );
}

function NativeAsset({ path, encoded }: { path: string; encoded: string }) {
  const [url, setUrl] = useState("");
  const kind = previewKind(path);
  useEffect(() => {
    const types = {
      image: /\.svg$/i.test(path) ? "image/svg+xml" : "",
      pdf: "application/pdf",
      video: "",
      audio: "",
    };
    const contents = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    const next = URL.createObjectURL(
      new Blob([contents], { type: kind ? types[kind] : "application/octet-stream" }),
    );
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [encoded, kind, path]);
  return url ? (
    <div className="flex flex-col items-start gap-2">
      {kind ? <FileMediaPreview src={url} path={path} /> : null}
      <a className="text-ui text-splash-ink underline" href={url} download={path.split("/").at(-1)}>
        Download file
      </a>
    </div>
  ) : null;
}

type Draft = { text: string; expected: string };

export function SkillEditor({
  spaceId,
  name,
  nativeId,
  readOnly = false,
  onDirty,
}: {
  spaceId: string;
  name: string;
  nativeId?: string | undefined;
  readOnly?: boolean;
  onDirty?: ((dirty: boolean) => void) | undefined;
}) {
  const client = useQueryClient();
  const can = useCan(useSpace());
  const skillInput = { skill: name, ...(nativeId ? { nativeId } : {}) };
  const skill = useTool("skills.use", skillInput, { space: spaceId });
  const [selected, setFile] = useState<string | null>(null);
  const primary = skill.data?.entryFile ?? SKILL_FILE;
  const file = selected ?? primary;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [undo, setUndo] = useState<{ file: string; text: string } | null>(null);
  const [mode, setMode] = useState<"rich" | "edit" | "preview">("rich");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [mobileFiles, setMobileFiles] = useState(false);
  const edit = useToolMutation("skills.edit", { space: spaceId });
  const other = file !== primary;
  const base = skill.data && !nativeId ? folderOf(skill.data.path) : "";
  const fullPath = `${base}/${file}`;
  const contentInput = { path: fullPath, offset: 0 };
  const nativeFileInput = { ...skillInput, file };
  const content = useTool("files.read", contentInput, { space: spaceId, enabled: Boolean(base) && other });
  const nativeFile = useTool("skills.use", nativeFileInput, {
    space: spaceId,
    enabled: Boolean(nativeId && other),
  });
  const saved = other
    ? nativeId
      ? nativeFile.data?.raw
      : content.data?.content
    : (skill.data?.raw ?? skill.data?.instructions);
  const unavailable = other ? (nativeFile.error ?? content.error) : null;
  const binary = other && (content.data?.encoding === "base64" || nativeFile.data?.encoding === "base64");
  const mayEdit = can("skills.edit") && !readOnly && !skill.data?.readOnly;
  const maySave = mayEdit && !binary && !content.data?.more;
  const text = draft?.text ?? saved ?? "";
  const dirty = draft !== null && draft.text !== draft.expected;
  const setText = (value: string) => {
    if (saved === undefined) return;
    setSavedNotice(false);
    setDraft((current) => {
      const expected = current?.expected ?? saved;
      return value === expected ? null : { text: value, expected };
    });
  };
  const problems = !other && !skill.data?.entryFile ? skillProblems(name, text) : [];
  const warnings = !other && skill.data && !skill.data.entryFile ? skillWarnings(text, skill.data.files) : [];
  const markdown = /\.(md|markdown)$/i.test(file);
  const isMedia = Boolean(base && other && previewKind(file));
  const save = () => {
    if (!draft || !dirty || !maySave || edit.isPending || problems.length > 0) return;
    edit.mutate(
      { ...skillInput, path: file, content: draft.text, expectedContent: draft.expected },
      {
        onSuccess: () => {
          if (!other || nativeId) {
            const key = toolKey("skills.use", spaceId, other ? nativeFileInput : skillInput);
            client.setQueryData(
              key,
              (previous: object | undefined) => previous && { ...previous, raw: draft.text },
            );
          } else {
            client.setQueryData(
              toolKey("files.read", spaceId, contentInput),
              (previous: object | undefined) => previous && { ...previous, content: draft.text },
            );
          }
          setDraft((current) =>
            current?.text === draft.text ? null : current && { ...current, expected: draft.text },
          );
          setUndo({ file, text: draft.expected });
          setSavedNotice(true);
          void client.invalidateQueries({ queryKey: ["tool"] });
        },
      },
    );
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    if (!maySave) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [maySave]);

  useEffect(() => {
    onDirty?.(dirty);
    return () => onDirty?.(false);
  }, [dirty, onDirty]);

  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty]);

  const openFile = (path: string) => {
    if (file === path || edit.isPending) return;
    if (dirty && !window.confirm("Discard your unsaved changes to this file?")) return;
    setDraft(null);
    setSavedNotice(false);
    edit.reset();
    setMode("rich");
    setFile(path);
    setMobileFiles(false);
  };

  return (
    <Loaded
      query={skill}
      label="Loading the skill"
      skeleton={
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading the skill"
          className="skeleton h-48 rounded-sm"
        />
      }
    >
      {(s) => (
        <div className="flex flex-col gap-4">
          {s.scriptWarning ? (
            <Callout tone="warning" title="Platform note">
              {s.scriptWarning}
            </Callout>
          ) : null}
          <Button
            className="self-start lg:hidden"
            aria-expanded={mobileFiles}
            onClick={() => setMobileFiles(!mobileFiles)}
          >
            {mobileFiles ? "Hide files" : "Skill files"}
          </Button>
          <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(11rem,15rem)_minmax(0,1fr)]">
            <div className={mobileFiles ? "block" : "hidden lg:block"}>
              <SkillFileTree
                spaceId={spaceId}
                name={name}
                nativeId={nativeId}
                base={base}
                files={s.files}
                folders={s.folders ?? []}
                scripts={s.scripts}
                selected={file}
                selectedText={saved}
                mainFile={primary}
                binary={binary}
                readOnly={!mayEdit || Boolean(s.entryFile)}
                busy={edit.isPending || dirty}
                onOpen={openFile}
              />
            </div>
            <section aria-label="File editor" className="flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-micro text-ink">
                  {file}
                  {dirty ? " (unsaved)" : ""}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {!maySave ? <Chip>Read only</Chip> : null}
                  {markdown && !binary ? (
                    <Segmented
                      kind="filter"
                      label="View"
                      segments={[
                        { id: "rich", label: "Rich text" },
                        { id: "edit", label: "Markdown source" },
                        { id: "preview", label: "Preview" },
                      ]}
                      value={mode}
                      onChange={setMode}
                    />
                  ) : null}
                </div>
              </div>
              {unavailable ? <Outcome error={unavailable} /> : null}
              {isMedia ? <PreviewBody spaceId={spaceId} path={fullPath} /> : null}
              {nativeId && binary && saved ? <NativeAsset path={file} encoded={saved} /> : null}
              {!nativeId && !isMedia && binary ? (
                <div className="rounded-sm bg-well p-4">
                  <Button onClick={() => downloadSpaceFile(spaceId, fullPath)}>Download file</Button>
                </div>
              ) : null}
              {!binary && !isMedia && saved !== undefined ? (
                <>
                  {!other && !s.entryFile ? (
                    <FrontmatterForm name={name} text={text} onChange={setText} readOnly={!maySave} />
                  ) : null}
                  {markdown && mode === "preview" ? (
                    <section aria-label="Preview" className="min-h-64 rounded-sm bg-well px-4 py-3 text-body">
                      <MessageMarkdown>
                        {!other && !s.entryFile ? stripFrontmatter(text) : text}
                      </MessageMarkdown>
                    </section>
                  ) : null}
                  {markdown && mode === "rich" ? (
                    <Suspense fallback={<div className="skeleton h-64 rounded-sm" />}>
                      <RichSkillEditor
                        key={file}
                        value={other || s.entryFile ? text : stripFrontmatter(text)}
                        readOnly={!maySave}
                        onChange={(body) => {
                          const { header } = splitSkillText(text);
                          setText(other || s.entryFile ? body : `${header}${body}`);
                        }}
                      />
                    </Suspense>
                  ) : null}
                  {markdown && mode === "edit" ? (
                    <Labeled label={file}>
                      <textarea
                        spellCheck={false}
                        className={`${field} h-auto min-h-64 resize-y py-3 font-mono`}
                        value={text}
                        readOnly={!maySave}
                        onChange={(e) => setText(e.target.value)}
                      />
                    </Labeled>
                  ) : null}
                  {!markdown ? (
                    <Suspense fallback={<div className="skeleton h-64 rounded-sm" />}>
                      <CodeEditor
                        path={file}
                        value={text}
                        onChange={setText}
                        onSave={save}
                        readOnly={!maySave}
                      />
                    </Suspense>
                  ) : null}
                  {content.data?.more ? (
                    <Callout tone="warning">This file is too large to edit here. Showing the start.</Callout>
                  ) : null}
                </>
              ) : null}
              {dirty && problems.length ? (
                <ul role="alert" className="flex flex-col gap-1 text-ui text-warning-ink">
                  {problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              ) : null}
              {warnings.length ? (
                <ul aria-label="Skill warnings" className="flex flex-col gap-1 text-ui text-warning-ink">
                  {warnings.map((warning) => (
                    <li key={warning} className="flex gap-2">
                      <ExclamationTriangleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                      {warning}
                    </li>
                  ))}
                </ul>
              ) : null}
              <Outcome error={edit.error} done={savedNotice ? "Saved" : undefined} />
              {maySave && !isMedia ? (
                <div className="flex justify-end gap-2">
                  {nativeId && undo?.file === file ? (
                    <Button
                      variant="ghost"
                      disabled={dirty || edit.isPending}
                      onClick={() => setText(undo.text)}
                    >
                      Undo last save
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    disabled={!dirty || edit.isPending}
                    onClick={() => {
                      setDraft(null);
                      edit.reset();
                      if (other) void (nativeId ? nativeFile.refetch() : content.refetch());
                      else void skill.refetch();
                    }}
                  >
                    Discard changes
                  </Button>
                  <Button
                    variant="primary"
                    disabled={edit.isPending || !dirty || problems.length > 0}
                    onClick={save}
                  >
                    Save changes
                  </Button>
                </div>
              ) : null}
            </section>
          </div>
          {!nativeId ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                className="self-start"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen(!historyOpen)}
              >
                {historyOpen ? "Hide history" : "History"}
              </Button>
              {historyOpen ? (
                <History
                  spaceId={spaceId}
                  name={name}
                  mayRestore={mayEdit && !dirty && can("skills.rollback")}
                />
              ) : null}
            </>
          ) : null}
        </div>
      )}
    </Loaded>
  );
}
