import { useTool } from "./hooks";

export function usePrimaryAddress(enabled = true) {
  return useTool("reaching.address", {}, { enabled, refetchInterval: 5000 });
}

/**
 * Where people reach this workspace (reaching.md §3.1): the address to put in anything copied or shown for someone
 * else. It is the server's answer, not the address in the browser's bar, so a link copied on the local network
 * still works from outside. While it loads, or if the call fails, the browser's own origin stands in.
 */
export function usePublicAddress(): { url: string; source: "domain" | "tunnel" | "local" | null } {
  const q = useTool("reaching.address", {}, { staleTime: 30_000 });
  return q.data ? { url: q.data.url, source: q.data.source } : { url: window.location.origin, source: null };
}
