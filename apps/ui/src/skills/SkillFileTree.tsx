import { ArrowUpTrayIcon, DocumentIcon, FolderIcon, PlusIcon, TrashIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { type DragEvent, useState } from "react";
import { useApi } from "../api/hooks";
import { Button, field } from "../design/button";
import { ConfirmDialog, FormDialog, Labeled, Outcome } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { toBase64 } from "../jobs/attachments";
import { FILE_WRITE_MAX_BYTES } from "../jobs/limits";

const dragType = "application/x-turnpanel-skill-file";
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const leafOf = (path: string) => path.split("/").at(-1) ?? path;
const validPath = (path: string) => /^[\w-][\w. -]*(\/[\w-][\w. -]*){0,5}$/.test(path);

function directories(files: readonly string[], folders: readonly string[]) {
  const dirs = new Set(folders);
  for (const path of [...files, ...folders])
    for (let dir = parentOf(path); dir; dir = parentOf(dir)) dirs.add(dir);
  return [...dirs].sort();
}

type Operation = "New file" | "New folder" | "Rename or move";
type Props = {
  spaceId: string;
  name: string;
  nativeId?: string | undefined;
  base: string;
  files: string[];
  folders: string[];
  scripts: string[];
  selected: string;
  selectedText: string | undefined;
  mainFile: string;
  binary: boolean;
  readOnly: boolean;
  busy: boolean;
  onOpen(path: string): void;
};

/** The skill's own folders, using the Files tools for uploads, folders and transfers. */
export function SkillFileTree(props: Props) {
  const {
    spaceId,
    name,
    nativeId,
    base,
    files,
    folders,
    scripts,
    selected,
    selectedText,
    mainFile,
    binary,
    readOnly,
    busy,
    onOpen,
  } = props;
  const client = useQueryClient();
  const api = useApi();
  const [operation, setOperation] = useState<Operation | null>(null);
  const [path, setPath] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [activeFolder, setActiveFolder] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const dirs = directories(files, folders);
  const folder = activeFolder ?? parentOf(selected);
  const disabled = readOnly || busy || pending;
  const removing = activeFolder ?? selected;
  const deleteLabel = activeFolder ? "Delete folder" : "Delete file";
  const options = { space: spaceId };
  const skill = { skill: name, ...(nativeId ? { nativeId } : {}) };
  const full = (relative: string) => `${base}/${relative}`;

  const apply = async (action: () => Promise<unknown>, after?: () => void) => {
    setPending(true);
    setError(null);
    try {
      await action();
      await client.invalidateQueries({ queryKey: ["tool"] });
      after?.();
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Couldn't change this file."));
    } finally {
      setPending(false);
    }
  };
  const move = (from: string, to: string) => {
    if (disabled || from === mainFile || !validPath(to) || from === to || to.startsWith(`${from}/`)) return;
    void apply(
      () =>
        nativeId
          ? api.callTool("skills.edit", { ...skill, path: from, moveTo: to }, options)
          : api.callTool("files.transfer", { from: full(from), to: full(to), operation: "move" }, options),
      () => {
        setOperation(null);
        if (selected === from) onOpen(to);
        if (selected.startsWith(`${from}/`)) onOpen(`${to}${selected.slice(from.length)}`);
        setActiveFolder(parentOf(to));
      },
    );
  };
  const drop = (event: DragEvent, dir: string) => {
    const from = event.dataTransfer.getData(dragType);
    if (!files.includes(from) && !dirs.includes(from)) return;
    event.preventDefault();
    event.stopPropagation();
    move(from, dir ? `${dir}/${leafOf(from)}` : leafOf(from));
  };
  const allowDrop = (event: DragEvent) => {
    if (disabled || !event.dataTransfer.types.includes(dragType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  };
  const create = () => {
    if (!operation || !validPath(path)) return;
    if (operation === "Rename or move") {
      move(activeFolder ?? selected, path);
      return;
    }
    const next = path;
    void apply(
      () =>
        operation === "New folder"
          ? nativeId
            ? api.callTool("skills.edit", { ...skill, path: next, mkdir: true }, options)
            : api.callTool("files.mkdir", { path: full(next) }, options)
          : api.callTool(
              "skills.edit",
              { ...skill, path: next, content: "", expectedContent: null },
              options,
            ),
      () => {
        if (operation === "New file") onOpen(next);
        setOperation(null);
      },
    );
  };
  const upload = (uploads: File[]) => {
    if (!uploads.length) return;
    void apply(async () => {
      const failures: string[] = [];
      for (const file of uploads) {
        const path = folder ? `${folder}/${file.name}` : file.name;
        try {
          if (!validPath(path) || path === mainFile) throw new Error("Choose a new file name.");
          if (file.size > FILE_WRITE_MAX_BYTES) throw new Error("The file exceeds 8 MiB.");
          const content = await toBase64(file);
          if (nativeId) {
            await api.callTool(
              "skills.edit",
              { ...skill, path, encoding: "base64", content, expectedContent: null },
              options,
            );
          } else {
            await api.callTool(
              "files.write",
              { path: full(path), encoding: "base64", content, ifAbsent: true },
              options,
            );
          }
        } catch (error) {
          failures.push(`${file.name}: ${error instanceof Error ? error.message : "Upload failed."}`);
        }
      }
      if (failures.length) {
        await client.invalidateQueries({ queryKey: ["tool"] });
        throw new Error(failures.join(" "));
      }
    });
  };
  const start = (kind: Operation) => {
    setError(null);
    setOperation(kind);
    setPath(kind === "Rename or move" ? (activeFolder ?? selected) : folder ? `${folder}/` : "");
  };
  const render = (dir: string) => (
    <ul className={dir ? "ml-3 border-l border-line pl-1" : ""}>
      {[
        ...dirs.filter((path) => parentOf(path) === dir),
        ...files.filter((path) => parentOf(path) === dir).sort(),
      ]
        .sort((a, b) => Number(b === mainFile) - Number(a === mainFile))
        .map((path) => {
          const isDir = dirs.includes(path);
          const expanded = !collapsed.includes(path);
          const Icon = isDir ? FolderIcon : DocumentIcon;
          return (
            <li
              key={path}
              onDrop={isDir ? (event) => drop(event, path) : undefined}
              onDragOver={isDir ? allowDrop : undefined}
            >
              <button
                type="button"
                aria-label={path}
                aria-current={selected === path ? "true" : undefined}
                aria-expanded={isDir ? expanded : undefined}
                draggable={!disabled && path !== mainFile}
                onDragStart={(event) => {
                  event.dataTransfer.setData(dragType, path);
                  event.dataTransfer.effectAllowed = "move";
                }}
                onClick={() => {
                  if (isDir) {
                    setActiveFolder(path);
                    setCollapsed(expanded ? [...collapsed, path] : collapsed.filter((item) => item !== path));
                  } else {
                    setActiveFolder(null);
                    onOpen(path);
                  }
                }}
                className={`flex min-h-9 w-full items-center gap-2 rounded-sm px-2 text-left text-ui hover:bg-wash coarse:min-h-11 ${selected === path || activeFolder === path ? "bg-wash font-medium text-ink" : "text-ink-muted"}`}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate" title={path}>
                  {leafOf(path)}
                </span>
                {scripts.includes(path) ? <span className="text-micro">script</span> : null}
              </button>
              {isDir && expanded ? render(path) : null}
            </li>
          );
        })}
    </ul>
  );

  return (
    <>
      <nav
        aria-label="Skill files"
        className="flex flex-col gap-2 rounded-md bg-well p-2"
        onDragOver={allowDrop}
        onDrop={(event) => drop(event, "")}
      >
        <div className="flex flex-wrap items-center gap-1">
          <span className="flex-1 px-2 text-ui font-medium text-ink">Files</span>
          {!readOnly ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                title="New file"
                aria-label="New file"
                disabled={disabled}
                onClick={() => start("New file")}
              >
                <PlusIcon aria-hidden="true" className="size-4" />
              </Button>
              {base || nativeId ? (
                <label
                  title="Upload files"
                  className={`${buttonLinkClass("ghost", "sm")} cursor-pointer focus-within:ring-2 focus-within:ring-splash`}
                >
                  <ArrowUpTrayIcon aria-hidden="true" className="size-4" />
                  <input
                    type="file"
                    multiple
                    aria-label="Upload files"
                    className="sr-only"
                    disabled={disabled}
                    onChange={(event) => {
                      upload(Array.from(event.target.files ?? []));
                      event.target.value = "";
                    }}
                  />
                </label>
              ) : null}
            </>
          ) : null}
        </div>
        {render("")}
        {!readOnly ? (
          <div className="flex flex-wrap gap-1">
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => start("New folder")}>
              New folder
            </Button>
            {activeFolder || selected !== mainFile ? (
              <Button size="sm" variant="ghost" disabled={disabled} onClick={() => start("Rename or move")}>
                Rename or move
              </Button>
            ) : null}
            {activeFolder || selected !== mainFile ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || (!activeFolder && selectedText === undefined)}
                onClick={() => {
                  setError(null);
                  setDeleting(true);
                }}
              >
                <TrashIcon aria-hidden="true" className="size-4" /> {deleteLabel}
              </Button>
            ) : null}
          </div>
        ) : null}
        {!operation && !deleting ? <Outcome error={error} /> : null}
      </nav>
      <FormDialog
        open={operation !== null}
        onOpenChange={(open) => {
          if (!open && !pending) setOperation(null);
        }}
        title={operation ?? "File"}
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            create();
          }}
        >
          <Labeled label="Path inside the skill" hint="For example references/checklist.md.">
            <input className={field} value={path} onChange={(event) => setPath(event.target.value)} />
          </Labeled>
          <Outcome error={error} />
          <Button
            className="self-end"
            type="submit"
            variant="primary"
            disabled={disabled || !validPath(path) || files.includes(path) || dirs.includes(path)}
          >
            {operation === "Rename or move" ? "Move" : "Create"}
          </Button>
        </form>
      </FormDialog>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${removing}?`}
        confirmLabel={deleteLabel}
        danger
        pending={pending}
        error={error}
        onConfirm={() =>
          void apply(
            () =>
              activeFolder
                ? api.callTool("skills.edit", { ...skill, path: activeFolder, deleteFolder: true }, options)
                : binary && !nativeId
                  ? api.callTool("files.write", { path: full(selected), delete: true }, options)
                  : api.callTool(
                      "skills.edit",
                      {
                        ...skill,
                        path: selected,
                        delete: true,
                        expectedContent: selectedText,
                        ...(binary ? { expectedEncoding: "base64" } : {}),
                      },
                      options,
                    ),
            () => {
              setDeleting(false);
              setActiveFolder(null);
              onOpen(mainFile);
            },
          )
        }
      >
        <p>
          {activeFolder
            ? "This removes the folder and everything in it."
            : "This removes the file from this skill's folder."}
        </p>
      </ConfirmDialog>
    </>
  );
}
