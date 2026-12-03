import { useCallback, useRef } from "react";
import { useApi } from "../api/hooks";
import { FolderBrowser, type FolderListing } from "../design/FolderBrowser";

/**
 * Chooses a folder on the host computer to share with a space, by browsing it (`host.folders.list`). It works in
 * a plain browser as well as the desktop app, and lists folder names only. Folders that can't be shared are
 * still opened to look inside, but the button stays off until a shareable one is showing.
 */
export function HostFolderPicker({
  open,
  onOpenChange,
  onChoose,
  title = "Choose a folder to share",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The chosen path, and what sharing it would expose when it is a risky folder. */
  onChoose: (path: string, risk?: string) => void;
  title?: string;
}) {
  const api = useApi();
  /** What each risky folder seen while browsing would expose, so the choice carries its warning. */
  const risks = useRef(new Map<string, string>());
  const load = useCallback(
    async (path: string | undefined, showHidden: boolean): Promise<FolderListing> => {
      const r = await api.callTool("host.folders.list", { ...(path ? { path } : {}), showHidden });
      if (r.risk) risks.current.set(r.path, r.risk);
      for (const e of r.entries) if (e.risk) risks.current.set(e.path, e.risk);
      return {
        path: r.path,
        parent: r.parent,
        roots: r.roots,
        entries: r.entries.map((e) => ({
          name: e.name,
          path: e.path,
          choosable: e.shareable,
          ...(e.risk ? { warning: e.risk } : {}),
        })),
        choosable: r.shareable,
        ...(r.notShareable ? { notChoosable: r.notShareable } : {}),
        ...(r.risk ? { warning: r.risk } : {}),
        truncated: r.truncated,
      };
    },
    [api],
  );
  return (
    <FolderBrowser
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      load={load}
      hiddenToggle
      fallback="/"
      chooseLabel="Choose this folder"
      onChoose={(path) => {
        onChoose(path, risks.current.get(path));
        onOpenChange(false);
      }}
    />
  );
}
