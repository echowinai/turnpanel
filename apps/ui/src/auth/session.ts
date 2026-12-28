import { useQuery } from "@tanstack/react-query";
import { ApiError, type WorkspaceRole } from "@turnpanel/api";
import { useApi, useStream } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { forgetBrowserViews } from "../browser/warm-view";
import { forgetThreads } from "../jobs/thread-cache";
import { clearPaletteSnapshots } from "../palette/snapshot";

const streamIdentities = new WeakMap<StreamClient, string | null>();

/** Ends retained views and the socket authenticated as the previous session, even on public routes. */
export function clearSessionViews(stream: StreamClient | null): void {
  clearPaletteSnapshots();
  forgetThreads();
  if (!stream) return;
  forgetBrowserViews(stream);
  streamIdentities.set(stream, null);
  stream.close();
}

function observeIdentity(stream: StreamClient | null, person: string | null): void {
  if (!stream) return;
  if (streamIdentities.has(stream) && streamIdentities.get(stream) !== person) {
    clearPaletteSnapshots();
    forgetBrowserViews(stream);
    forgetThreads();
    // A still-mounted shell must resubscribe under the new cookie, never the old socket's principal.
    if (person === null) stream.close();
    else stream.reconnect();
  }
  streamIdentities.set(stream, person);
}

export interface Me {
  id: string;
  name: string;
  email: string | null;
  role: WorkspaceRole;
  image?: string | null;
}

export const isAdminRole = (role: WorkspaceRole) => role === "owner" || role === "admin";
export const canSeeAudit = (role: WorkspaceRole) => isAdminRole(role) || role === "auditor";

/**
 * Who is signed in: the session cookie decides, `people.me` answers. An unauthenticated answer sends the
 * person to sign in (the query client handles that); a person without a session reads as null.
 */
export function useSession({ reconnect = false } = {}) {
  const api = useApi();
  const stream = useStream();
  return useQuery<Me | null>({
    queryKey: ["session"],
    staleTime: 60_000,
    // Only the frame polls during an outage. A confirmed expired session resolves to null.
    refetchInterval: reconnect ? ({ state }) => (state.status === "error" ? 3000 : false) : false,
    queryFn: async ({ signal }) => {
      try {
        const { person } = await api.callTool("people.me", {}, { signal });
        observeIdentity(stream, person.id);
        return {
          id: person.id,
          name: person.name,
          email: person.email,
          role: person.role,
          image: person.image ?? null,
        };
      } catch (err) {
        if (err instanceof ApiError && err.code === "unauthenticated") {
          observeIdentity(stream, null);
          return null;
        }
        throw err;
      }
    },
  });
}
