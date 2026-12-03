import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useApi } from "../api/hooks";
import { isAdminRole, useSession } from "../auth/session";
import { createVersionTap } from "./mode";

export interface ServerBuild {
  version: string;
  nodeId?: string;
  edition?: "community" | "enterprise";
  official?: boolean;
}

/** What the server says about itself (`GET /api/v1/version`). */
export function useServerBuild() {
  const api = useApi();
  return useQuery<ServerBuild>({
    queryKey: ["server-version"],
    staleTime: 5 * 60_000,
    queryFn: ({ signal }) => api.getJson<ServerBuild>("/api/v1/version", signal),
  });
}

/**
 * The server's version number, as a line of text. For workspace admins, tapping it five times within three
 * seconds turns developer mode on (screens.md section 7.1); for everyone else it is only text.
 */
export function VersionLine() {
  const build = useServerBuild();
  const me = useSession().data;
  const tap = useMemo(() => createVersionTap(), []);
  const admin = me ? isAdminRole(me.role) : false;
  if (!build.data) return <span>Reading the server's version</span>;
  return (
    <button
      type="button"
      className="cursor-default select-none rounded-xs text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/40"
      onClick={() => (admin ? tap() : undefined)}
    >
      Version {build.data.version}
    </button>
  );
}
