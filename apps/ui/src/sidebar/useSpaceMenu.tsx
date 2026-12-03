import {
  ArrowTopRightOnSquareIcon,
  ClipboardDocumentIcon,
  Cog6ToothIcon,
  CommandLineIcon,
  PencilIcon,
  PencilSquareIcon,
  TrashIcon,
  WindowIcon,
} from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { useCallback } from "react";
import { useNavigate } from "react-router";
import { usePublicAddress } from "../api/public-address";
import { spaceOpenPath } from "../apps/home";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { writeClipboard } from "../design/clipboard";
import { toast } from "../design/toast";
import { inDesktopShell } from "../shell/desktop";
import { openInNewWindow } from "../shell/window-chrome";
import { spacePath } from "../spaces/sections";
import { mcpAddress } from "../workspace/mcp-address";

/**
 * The right-click menu of a space in the picker (v1's agent menu): open it, start a job there, rename it,
 * open its settings, copy its MCP address, and the danger zone where archive and delete live. Each item calls
 * the tool the page for it calls; v1's "Move into another space", "Browse state" and "Maintenance" have no v2
 * tool and are left out.
 */
export function useSpaceMenu({
  canAdmin,
  canTerminal = () => false,
  onRename,
  onNavigate,
}: {
  /** Whether the person administers spaces (rename, archive, delete). */
  canAdmin: (space: Space) => boolean;
  /** Whether the person gets a terminal there (a member of a space with a VM). */
  canTerminal?: (space: Space) => boolean;
  onRename: (space: Space) => void;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const base = usePublicAddress().url;
  return useCallback(
    (space: Space): ContextMenuNodes => {
      const go = (path: string) => {
        navigate(path);
        onNavigate?.();
      };
      const admin = canAdmin(space);
      return [
        {
          kind: "action",
          id: "open",
          label: "Open space",
          icon: ArrowTopRightOnSquareIcon,
          onSelect: () => go(spaceOpenPath(space.id)),
        },
        {
          kind: "action",
          id: "new-job",
          label: "New job here",
          icon: PencilSquareIcon,
          onSelect: () => go(`${spacePath(space.id)}/new`),
        },
        canTerminal(space)
          ? {
              kind: "action",
              id: "terminal",
              label: "Open terminal",
              icon: CommandLineIcon,
              onSelect: () => go(spacePath(space.id, "terminal")),
            }
          : false,
        admin && space.kind !== "super"
          ? {
              kind: "action",
              id: "rename",
              label: "Rename",
              icon: PencilIcon,
              onSelect: () => onRename(space),
            }
          : false,
        {
          kind: "action",
          id: "settings",
          label: "Space settings",
          icon: Cog6ToothIcon,
          onSelect: () => go(spacePath(space.id, "settings")),
        },
        {
          kind: "action",
          id: "mcp",
          label: "Copy MCP address",
          icon: ClipboardDocumentIcon,
          onSelect: () => {
            const address = mcpAddress(base, space.id);
            writeClipboard(address)
              .then(() => toast({ title: "MCP address copied", body: address, tone: "success" }))
              .catch(() => toast({ title: "Couldn't copy", body: address, tone: "error" }));
          },
        },
        inDesktopShell()
          ? {
              kind: "action",
              id: "window",
              label: "Open in new window",
              icon: WindowIcon,
              onSelect: () => {
                void openInNewWindow(spaceOpenPath(space.id)).catch((e: unknown) =>
                  toast({ title: "Couldn't open a new window", body: String(e), tone: "error" }),
                );
              },
            }
          : false,
        admin && space.kind !== "super" ? { kind: "separator" } : false,
        admin && space.kind !== "super"
          ? {
              kind: "action",
              id: "danger",
              label: "Archive or delete...",
              icon: TrashIcon,
              tone: "danger",
              onSelect: () => go(`${spacePath(space.id, "settings")}/danger`),
            }
          : false,
      ];
    },
    [base, canAdmin, canTerminal, navigate, onNavigate, onRename],
  );
}
