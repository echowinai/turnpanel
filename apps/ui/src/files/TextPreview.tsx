import { lazy, Suspense, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import { useBlocker } from "react-router";
import remarkGfm from "remark-gfm";
import { useApi } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button } from "../design/button";
import { formatBytes } from "../design/format";
import { ConfirmDialog, Outcome } from "../design/kit";

const CodeEditor = lazy(() => import("./CodeEditor"));

/** Enough CSV for a bounded preview: quoted delimiters, escaped quotes and line breaks. */
export function csvPreview(text: string, limit = 100): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < limit; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += char;
  }
  if (rows.length < limit && (cell || row.length)) rows.push([...row, cell]);
  return rows;
}

/** A small file can be edited with a version check, so another writer's changes are never silently replaced. */
export function TextPreview({
  spaceId,
  path,
  file,
  mayWrite,
  onSaved,
}: {
  spaceId: string;
  path: string;
  file: ToolOutput<"files.read">;
  mayWrite: boolean;
  onSaved: () => void;
}) {
  const api = useApi();
  const [draft, setDraft] = useState(file.content);
  const [saved, setSaved] = useState(file.content);
  const [etag, setEtag] = useState(file.etag);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const dirty = draft !== saved;
  const blocker = useBlocker(dirty);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const editable = mayWrite && !file.more && Boolean(etag);

  const save = async () => {
    if (!dirty || pending || !etag) return;
    setPending(true);
    setError(null);
    try {
      await api.callTool("files.write", { path, content: draft, ifMatch: etag }, { space: spaceId });
      const latest = await api.callTool("files.read", { path }, { space: spaceId });
      setSaved(latest.content);
      setDraft(latest.content);
      setEtag(latest.etag);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e : new Error("The file could not be saved."));
    } finally {
      setPending(false);
    }
  };
  const reload = async () => {
    setPending(true);
    try {
      const latest = await api.callTool("files.read", { path }, { space: spaceId });
      setSaved(latest.content);
      setDraft(latest.content);
      setEtag(latest.etag);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e : new Error("The file could not be reloaded."));
    } finally {
      setPending(false);
    }
  };

  if (file.encoding !== "utf8")
    return (
      <p className="rounded-md bg-well px-4 py-3 text-ui text-ink-muted">
        A binary file of {formatBytes(file.size)}. Download it to open it in another app.
      </p>
    );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {editable ? (
          <Button size="sm" variant={editing ? "tonal" : "neutral"} onClick={() => setEditing((v) => !v)}>
            {editing ? "Preview" : "Edit text"}
          </Button>
        ) : null}
        {editing ? (
          <>
            <Button size="sm" variant="primary" disabled={!dirty || pending} onClick={() => void save()}>
              {pending ? "Saving" : "Save"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!dirty || pending}
              onClick={() => {
                setDraft(saved);
                setError(null);
              }}
            >
              Discard changes
            </Button>
          </>
        ) : null}
        {error ? (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => void reload()}>
            Reload file and discard changes
          </Button>
        ) : null}
        <span className="text-micro text-ink-subtle">
          {file.more
            ? `Showing the first ${formatBytes(file.content.length)} of ${formatBytes(file.size)}. Download to see the rest.`
            : formatBytes(file.size)}
        </span>
      </div>
      {editing ? (
        <Suspense fallback={<p className="p-4 text-ui text-ink-muted">Opening editor…</p>}>
          <CodeEditor path={path} value={draft} onChange={setDraft} onSave={() => void save()} />
        </Suspense>
      ) : (
        <TextBody path={path} text={saved} truncated={file.more} />
      )}
      <Outcome error={error} done={dirty ? "Unsaved changes" : undefined} />
      <ConfirmDialog
        open={blocker.state === "blocked"}
        onOpenChange={(open) => !open && blocker.reset?.()}
        title="Discard unsaved changes?"
        confirmLabel="Discard and leave"
        danger
        onConfirm={() => blocker.proceed?.()}
      >
        <p>Your edits to {path.split("/").pop()} have not been saved.</p>
      </ConfirmDialog>
    </div>
  );
}

/**
 * A text file shown read-only: markdown, JSON and CSV made readable when the whole file is here, anything else
 * (HTML and SVG source too) as plain text. Never rendered as a page, so nothing in the file runs.
 */
export function TextBody({ path, text, truncated }: { path: string; text: string; truncated: boolean }) {
  const markdown = /\.(md|markdown)$/i.test(path);
  const json = /\.json$/i.test(path);
  const csv = /\.csv$/i.test(path);
  let shown = text;
  if (json && !truncated) {
    try {
      shown = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Invalid JSON is still useful as plain text.
    }
  }
  return markdown && !truncated ? (
    <div className="max-h-[60vh] overflow-auto rounded-md bg-well p-4 text-ui [&_a]:underline [&_h1]:mb-3 [&_h1]:text-h3 [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:font-semibold [&_li]:ml-5 [&_ol]:list-decimal [&_p]:mb-3 [&_pre]:overflow-auto [&_ul]:list-disc">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ img: ({ alt }) => <span>{alt ? `[Image: ${alt}]` : "[Image]"}</span> }}
      >
        {shown}
      </ReactMarkdown>
    </div>
  ) : csv && !truncated ? (
    <div className="max-h-[60vh] overflow-auto rounded-md bg-well">
      <table className="w-full text-left text-ui">
        <tbody>
          {csvPreview(shown).map((row, index) => (
            <tr key={index} className="hover:bg-wash">
              {row.slice(0, 20).map((cell, column) => (
                <td key={column} className="min-w-24 px-3 py-2 align-top">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {shown.split("\n").length > 100 ? (
        <p className="p-3 text-micro text-ink-subtle">Showing the first 100 rows. Download for the rest.</p>
      ) : null}
    </div>
  ) : (
    <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md bg-well p-4 font-mono text-ui">
      {shown}
    </pre>
  );
}
