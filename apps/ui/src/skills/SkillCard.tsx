import {
  ArrowDownTrayIcon,
  CodeBracketIcon,
  DocumentDuplicateIcon,
  ExclamationTriangleIcon,
  FolderOpenIcon,
  LockClosedIcon,
  SparklesIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { SparklesIcon as SparklesSolidIcon } from "@heroicons/react/24/solid";
import type { skillTools } from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { Button } from "../design/button";
import { copyText } from "../design/clipboard";
import { HighlightRanges } from "../design/Highlight";
import { Chip, Switch } from "../design/kit";
import { RowMenu } from "../design/row-menu";
import type { FuzzyMatch } from "../palette/fuzzy";
import { SkillMetadata } from "./SkillMetadata";

type Skill = skillTools.SkillSummary;

const DESCRIPTION_CLAMP = 140;

function IconAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-sheet hover:text-ink coarse:size-11"
    >
      {children}
    </button>
  );
}

/** The lock reason as a short label under "Self-evolving"; the whole reason stays on the title. */
const lockLabel = (reason: string) => (reason.length > 48 ? `${reason.slice(0, 45)}...` : reason);

/**
 * One skill (v1's SkillCard): its name and where it came from, the description with More/Less, chips for what
 * loads it, its files and any platform note, and a strip for whether agents may refine it on their own.
 */
export function SkillCard({
  skill,
  open,
  proposed,
  nameMatch,
  descriptionMatch,
  mayEdit,
  mayRemove,
  mayConfigure,
  mayCopy = false,
  busy,
  onToggleOpen,
  onToggleSelfEvolving,
  onRemove,
  onCopy,
  onExport,
  children,
}: {
  skill: Skill;
  open: boolean;
  proposed: number;
  nameMatch?: FuzzyMatch | undefined;
  descriptionMatch?: FuzzyMatch | undefined;
  /** Whether this person may change the skill; an unreviewed import is opened to read first. */
  mayEdit: boolean;
  mayRemove: boolean;
  mayConfigure: boolean;
  /** Whether "Copy to space" is offered; the dialog lists only spaces the person may add skills to. */
  mayCopy?: boolean;
  busy: boolean;
  onToggleOpen: () => void;
  onToggleSelfEvolving: (next: boolean) => void;
  onRemove: () => void;
  onCopy?: () => void;
  onExport?: (() => void) | undefined;
  children?: ReactNode;
}) {
  const [confirming, setConfirming] = useState(false);
  const [descOpen, setDescOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const desc = skill.description.trim();
  const long = desc.length > DESCRIPTION_CLAMP || desc.includes("\n");
  const shown =
    descOpen || !long
      ? desc
      : `${desc
          .replace(/\s*\n+\s*/g, " ")
          .slice(0, DESCRIPTION_CLAMP)
          .replace(/\s+\S*$/, "")}...`;
  const editable = mayEdit && !skill.thirdParty;
  const openLabel = editable ? "Edit skill" : "View skill";
  const folder =
    skill.sources?.[0]?.path && skill.nativeId ? skill.sources[0].path : `/space/skills/${skill.name}`;
  const evolving = skill.selfEvolving && !skill.selfEvolvingLocked;

  return (
    <RowMenu
      as="li"
      className="rounded-md"
      label={`${skill.name} actions`}
      menu={() => [
        {
          kind: "action",
          id: "open",
          label: open ? "Close" : openLabel,
          icon: CodeBracketIcon,
          onSelect: onToggleOpen,
        },
        {
          kind: "action",
          id: "path",
          label: "Copy folder path",
          icon: FolderOpenIcon,
          onSelect: () => void copyText(folder, "Folder path"),
        },
        mayCopy &&
          onCopy && {
            kind: "action",
            id: "copy-to-space",
            label: "Copy to space…",
            icon: DocumentDuplicateIcon,
            onSelect: onCopy,
          },
        onExport && {
          kind: "action",
          id: "export",
          label: "Export ZIP",
          icon: ArrowDownTrayIcon,
          onSelect: onExport,
        },
        mayRemove && { kind: "separator" },
        mayRemove && {
          kind: "action",
          id: "remove",
          label: "Remove skill",
          icon: TrashIcon,
          tone: "danger",
          onSelect: () => setConfirming(true),
        },
      ]}
    >
      <article aria-label={skill.name} className={`rounded-md bg-well ${open ? "pb-1" : ""}`}>
        <div className="flex flex-col gap-3 p-4">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-expanded={open}
                  title={openLabel}
                  onClick={onToggleOpen}
                  className="text-left text-body font-medium leading-tight text-ink hover:text-splash-ink"
                >
                  <SparklesIcon aria-hidden="true" className="mr-1.5 inline size-4 text-splash-ink" />
                  <HighlightRanges text={skill.name} ranges={nameMatch?.ranges} />
                </button>
                {skill.imported ? <Chip tone="info">Imported</Chip> : null}
                {skill.thirdParty ? <Chip tone="warning">Not reviewed</Chip> : null}
                {proposed > 0 ? (
                  <Chip tone="warning">
                    {proposed === 1 ? "Change proposed" : `${proposed} changes proposed`}
                  </Chip>
                ) : null}
                {skill.scripts.length > 0 ? (
                  <span className="font-mono text-micro text-ink-muted" title="Includes runnable scripts">
                    scripts
                  </span>
                ) : null}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <IconAction label={`${openLabel} ${skill.name}`} onClick={onToggleOpen}>
                <CodeBracketIcon aria-hidden="true" className="size-4" />
              </IconAction>
              <IconAction
                label={`Copy folder path of ${skill.name}`}
                onClick={() => void copyText(folder, "Folder path")}
              >
                <FolderOpenIcon aria-hidden="true" className="size-4" />
              </IconAction>
              {mayCopy && onCopy ? (
                <IconAction label={`Copy ${skill.name} to another space`} onClick={onCopy}>
                  <DocumentDuplicateIcon aria-hidden="true" className="size-4" />
                </IconAction>
              ) : null}
              {mayRemove && !confirming ? (
                <IconAction label={`Remove ${skill.name}`} onClick={() => setConfirming(true)}>
                  <TrashIcon aria-hidden="true" className="size-4" />
                </IconAction>
              ) : null}
            </div>
          </div>

          {/* Below the header row, so it spans the card's full width on a phone. */}
          {desc ? (
            <div className="-mt-1.5">
              <p
                className={`max-w-[72ch] select-text text-ui leading-[1.45] text-ink-muted ${descOpen ? "whitespace-pre-line" : ""}`}
              >
                <HighlightRanges
                  text={shown}
                  ranges={descOpen || !long ? descriptionMatch?.ranges : undefined}
                />
              </p>
              {long ? (
                <button
                  type="button"
                  onClick={() => setDescOpen((v) => !v)}
                  className="mt-1 font-mono text-micro text-splash-ink underline-offset-2 hover:underline"
                >
                  {descOpen ? "Less" : "More"}
                </button>
              ) : null}
            </div>
          ) : null}
          <SkillMetadata skill={skill} />
          {confirming ? (
            <div
              role="alertdialog"
              aria-label={`Remove ${skill.name}`}
              className="flex flex-wrap items-center gap-2"
            >
              <span className="text-ui text-ink">
                Remove {folder}? {skill.nativeId ? "Any shared copy is kept." : "Revision history is kept."}
              </span>
              <Button size="sm" variant="danger" disabled={busy} onClick={onRemove}>
                Delete
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          ) : null}

          {skill.triggers.length > 0 || skill.fileCount > 1 || skill.scriptWarning ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {skill.triggers.map((t) => (
                <span
                  key={t}
                  title={`Loads when the request matches: ${t}`}
                  className="inline-flex h-6 max-w-[220px] items-center truncate rounded-full bg-sheet px-3 font-mono text-micro text-ink-muted"
                >
                  {t}
                </span>
              ))}
              {skill.fileCount > 1 ? (
                <button
                  type="button"
                  aria-expanded={filesOpen}
                  onClick={() => setFilesOpen((v) => !v)}
                  className="inline-flex h-6 items-center rounded-full bg-sheet px-3 font-mono text-micro text-ink-muted hover:text-ink"
                >
                  {skill.fileCount} files
                </button>
              ) : null}
              {skill.scriptWarning ? (
                <span
                  title={skill.scriptWarning}
                  className="inline-flex h-6 items-center gap-1 rounded-full bg-sheet px-3 text-micro text-warning-ink"
                >
                  <ExclamationTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  Platform note
                </span>
              ) : null}
            </div>
          ) : null}
          {filesOpen && skill.scripts.length > 0 ? (
            <ul aria-label="Scripts" className="flex flex-col gap-1 border-l border-line pl-2">
              {skill.scripts.map((f) => (
                <li key={f} className="select-text font-mono text-micro text-ink-muted">
                  {f}
                </li>
              ))}
            </ul>
          ) : null}

          {!skill.nativeId ? (
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                {skill.selfEvolvingLocked ? (
                  <LockClosedIcon aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                ) : evolving ? (
                  <SparklesSolidIcon aria-hidden="true" className="size-4 shrink-0 text-accent" />
                ) : (
                  <SparklesIcon aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                )}
                <div className="min-w-0">
                  <p className="text-micro font-medium leading-none text-ink">Self-evolving</p>
                  <p
                    className="mt-0.5 truncate text-micro text-ink-muted"
                    title={skill.selfEvolvingLocked ?? undefined}
                  >
                    {skill.selfEvolvingLocked
                      ? lockLabel(skill.selfEvolvingLocked)
                      : evolving
                        ? "Agents' changes apply at once"
                        : "Agents' changes wait for review"}
                  </p>
                </div>
              </div>
              {skill.selfEvolvingLocked ? (
                <span
                  className="shrink-0 font-mono text-micro text-ink-muted"
                  title={skill.selfEvolvingLocked}
                >
                  locked
                </span>
              ) : (
                <Switch
                  label={`Self-evolving for ${skill.name}`}
                  checked={evolving}
                  disabled={!mayConfigure || busy}
                  onCheckedChange={onToggleSelfEvolving}
                />
              )}
            </div>
          ) : null}
        </div>
        {children}
      </article>
    </RowMenu>
  );
}
