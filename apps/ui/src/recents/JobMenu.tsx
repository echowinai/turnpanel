import {
  ArchiveBoxIcon,
  ArrowsPointingInIcon,
  ArrowTopRightOnSquareIcon,
  ClipboardDocumentIcon,
  PencilIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import type { Job, Space } from "@turnpanel/api";
import { useCan } from "../api/capabilities";
import { useTool } from "../api/hooks";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuNodes } from "../context-menu/ContextMenu";
import { writeClipboard } from "../design/clipboard";
import { isBusy } from "./select";

/**
 * The job's context menu, as v1's `ChatContextMenu` (right-click or touch hold). Items with no v2 tool are left
 * out: Run Upkeep (developer only), Report this job.
 */
export function JobMenu({
  anchor,
  job,
  space,
  deferInteraction,
  onClose,
  onOpen,
  onStartRename,
  onDelete,
  onArchive,
  onCompact,
  onCopied,
  onMove,
}: {
  anchor: ContextMenuAnchor;
  job: Pick<Job, "id" | "title" | "harness" | "status">;
  space: Pick<Space, "id" | "role">;
  deferInteraction: boolean;
  onClose: () => void;
  onOpen: () => void;
  onStartRename: () => void;
  onDelete: () => void;
  onArchive: () => void;
  onCompact: () => void;
  onMove: () => void;
  onCopied: (outcome: "copied" | "failed") => void;
}) {
  const can = useCan(space);
  // Only a mounted menu asks which harness the job runs on, and what it can do.
  const harnesses = useTool("harnesses.list", {}, { space: space.id, staleTime: 60_000 });
  const harness = harnesses.data?.items.find((h) => h.id === job.harness);
  const compaction = harness?.capabilities.compaction === true;

  const items: ContextMenuNodes = [
    can("jobs.archive") && {
      kind: "action",
      id: "archive",
      label: "Archive",
      icon: ArchiveBoxIcon,
      onSelect: onArchive,
    },
    { kind: "action", id: "open", label: "Open job", icon: ArrowTopRightOnSquareIcon, onSelect: onOpen },
    { kind: "separator" },
    compaction &&
      can("jobs.compact") && {
        kind: "action",
        id: "compact",
        label: "Compact now",
        icon: ArrowsPointingInIcon,
        disabled: isBusy(job.status) || job.status === "waiting",
        title:
          isBusy(job.status) || job.status === "waiting" ? "Wait for the job to finish its turn." : undefined,
        onSelect: onCompact,
      },
    can("jobs.move") && {
      kind: "action",
      id: "move",
      label: "Move to space…",
      icon: ArrowTopRightOnSquareIcon,
      onSelect: onMove,
    },
    can("jobs.rename") && {
      kind: "action",
      id: "rename",
      label: "Rename",
      icon: PencilIcon,
      onSelect: onStartRename,
    },
    {
      kind: "action",
      id: "copy-job-id",
      label: "Copy job ID",
      icon: ClipboardDocumentIcon,
      onSelect: () => {
        void writeClipboard(job.id).then(
          () => onCopied("copied"),
          () => onCopied("failed"),
        );
      },
    },
    can("jobs.delete") && {
      kind: "action",
      id: "delete",
      label: "Delete",
      icon: TrashIcon,
      tone: "danger",
      onSelect: onDelete,
    },
  ];

  return (
    <ContextMenu
      anchor={anchor}
      items={items}
      label="Job actions"
      onClose={onClose}
      deferInteraction={deferInteraction}
    />
  );
}
