import { useQueries } from "@tanstack/react-query";
import { ApiError, actionLink, findAction, type preferencesTools, type Space } from "@turnpanel/api";
import { useMemo } from "react";
import { canUse } from "../api/capabilities";
import { toolKey, useApi, useTool } from "../api/hooks";
import type { ToolInput, ToolName } from "../api/tools";
import { useAppListsLive } from "../apps/live";
import type { Me } from "../auth/session";
import { spacePath } from "../spaces/sections";
import type { PaletteItem } from "./filter";
import { appsSnapshot, type PaletteApps, usePaletteSnapshot } from "./snapshot";

const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

export function usePaletteCatalogue({
  open,
  spaces,
  selected,
  folder,
  workdir,
  history,
  me,
  visible,
  terminalAllowed,
}: {
  open: boolean;
  spaces: Space[];
  selected?: Space;
  folder?: string;
  workdir?: string;
  history: readonly preferencesTools.SearchOpen[];
  me: Me;
  visible: Set<string> | null;
  terminalAllowed: boolean;
}) {
  const api = useApi();
  const query = <N extends ToolName>(name: N, space: string, input: ToolInput<N>) => ({
    enabled: open,
    retry: false,
    queryKey: toolKey(name, space, input),
    queryFn: ({ signal }: { signal: AbortSignal }) => api.callTool(name, input, { space, signal }),
  });
  const appSpaces = useMemo(
    () => spaces.filter((space) => canUse("apps.list", { space, me, visible })),
    [spaces, me, visible],
  );
  const appSpacesKey = JSON.stringify(appSpaces.map(({ id }) => id));
  const appIds = useMemo(() => JSON.parse(appSpacesKey) as string[], [appSpacesKey]);
  useAppListsLive(appIds);
  const apps = useQueries({
    queries: appIds.map((id) => ({
      ...query("apps.list", id, {}),
      enabled: true,
      refetchInterval: 30_000,
    })),
    combine: (results) =>
      results.map((result) =>
        result.error instanceof ApiError && result.error.code === "forbidden" ? [] : result.data?.items,
      ),
  });
  const freshApps = useMemo(() => {
    const fresh: PaletteApps = {};
    for (const [index, id] of appIds.entries()) {
      const list = apps[index];
      if (!list) return undefined;
      fresh[id] = list;
    }
    return fresh;
  }, [apps, appIds]);
  const savedApps = usePaletteSnapshot(me.id, "apps", appsSnapshot, freshApps, false);
  const pins = useQueries({
    queries: spaces.map((space) => ({ ...query("jobs.pins", space.id, {}), enabled: true })),
    combine: (results) => results.flatMap((result) => (result.isSuccess ? result.data.jobIds : [])),
  });
  const skillsAllowed = selected && canUse("skills.find", { space: selected, me, visible });
  const skills = useTool(
    "skills.find",
    { query: "", limit: 100 },
    { space: selected?.id, enabled: open && Boolean(skillsAllowed), retry: false },
  );
  const terminals = useTool(
    "terminal.list",
    {},
    {
      space: selected?.id,
      enabled: open && terminalAllowed,
      retry: false,
      staleTime: 0,
      refetchInterval: open ? 10_000 : false,
    },
  );
  const folders = useMemo(() => {
    const dirs = new Map<string, { space: Space; path: string }>();
    const add = (space: Space, path: string) => {
      if (!canUse("files.list", { space, me, visible })) return;
      dirs.set(JSON.stringify([space.id, path]), { space, path });
    };
    if (selected) {
      for (const path of [folder, workdir, selected.kind === "super" ? "~" : "/work", "/space"]) {
        if (path) add(selected, path);
      }
    }
    const accessible = new Map(spaces.map((space) => [space.id, space]));
    for (let i = history.length - 1; i >= 0 && dirs.size < 12; i--) {
      const item = history[i];
      if (item?.type !== "file" || !item.id.startsWith("/")) continue;
      const space = item.spaceId && accessible.get(item.spaceId);
      if (space) add(space, parent(item.id));
    }
    return [...dirs.values()];
  }, [folder, history, me, selected, spaces, visible, workdir]);
  const listed = useQueries({
    queries: folders.map(({ space, path }) => ({ ...query("files.list", space.id, { path }), staleTime: 0 })),
    combine: (results) => results.map((result) => result.data?.entries ?? []),
  });
  const items = useMemo(() => {
    const out: PaletteItem[] = [];
    const seen = new Set<string>();
    const fileAction = findAction("files.open");
    folders.forEach(({ space }, index) => {
      for (const file of listed[index] ?? []) {
        if (file.kind !== "file" || !fileAction) continue;
        const id = `file-${space.id}-${file.path}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          group: "Files",
          label: file.name,
          hint: space.name,
          path: file.path,
          keywords: parent(file.path),
          usage: { type: "file", id: file.path, spaceId: space.id },
          to: actionLink(fileAction, { file: file.path }, space.id),
        });
      }
    });
    appSpaces.forEach((space, index) => {
      for (const app of apps[index] ?? savedApps?.[space.id] ?? []) {
        if (app.status !== "installed" || !app.enabled) continue;
        out.push({
          id: `app-${space.id}-${app.id}`,
          group: "Apps",
          label: app.name,
          hint: space.name,
          keywords: app.description,
          usage: { type: "app", id: app.id, spaceId: space.id },
          to: `${spacePath(space.id, "apps")}/${encodeURIComponent(app.id)}`,
        });
      }
    });
    if (selected && skills.isSuccess && skillsAllowed) {
      for (const skill of skills.data.items) {
        out.push({
          id: `skill-${selected.id}-${skill.name}`,
          label: skill.name,
          hint: selected.name,
          group: "Skills",
          keywords: skill.description,
          usage: { type: "skill", id: skill.name, spaceId: selected.id },
          to: `${spacePath(selected.id, "skills")}?${new URLSearchParams({ skill: skill.name })}`,
        });
      }
    }
    if (selected && terminalAllowed && terminals.isSuccess) {
      for (const terminal of terminals.data.items) {
        if (!terminal.running) continue;
        out.push({
          id: `terminal-${terminal.terminalId}`,
          label: terminal.title || "Terminal",
          hint: selected.name,
          keywords: terminal.cwd,
          group: "Terminals",
          usage: { type: "terminal", id: terminal.terminalId, spaceId: selected.id },
          jobId: terminal.jobId,
          to: `${spacePath(selected.id, "terminal")}?${new URLSearchParams({ session: terminal.terminalId })}`,
        });
      }
    }
    return out;
  }, [
    apps,
    appSpaces,
    savedApps,
    folders,
    listed,
    selected,
    skillsAllowed,
    skills.isSuccess,
    skills.data,
    terminalAllowed,
    terminals.isSuccess,
    terminals.data,
  ]);
  return { items, pins };
}
