import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useApi } from "../api/hooks";
import type { ToolInput } from "../api/tools";

const archiveKey = ["tool", "jobs.archive"];

type ArchiveRequest = ToolInput<"jobs.archive"> & { space: string };

/** Keep the optimistic state shared across entry points until the visible queries have reconciled. */
export function useJobArchive() {
  const api = useApi();
  const client = useQueryClient();
  return useMutation({
    mutationKey: archiveKey,
    mutationFn: ({ space, ...input }: ArchiveRequest) => api.callTool("jobs.archive", input, { space }),
    onSuccess: async (_, { space }) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["tool", "jobs.list", space] }),
        client.invalidateQueries({ queryKey: ["tool", "jobs.recent"] }),
        client.invalidateQueries({ queryKey: ["tool", "jobs.search"] }),
        client.invalidateQueries({ queryKey: ["tool", "jobs.pins", space] }),
      ]);
    },
  });
}

/** Derive pending changes from mutations so a failed write immediately reveals the original query data. */
export function usePendingJobArchives(space?: string) {
  const pending = useMutationState({
    filters: { mutationKey: archiveKey, status: "pending" },
    select: ({ state }) => ({
      request: state.variables as ArchiveRequest,
      archivedAt: new Date(state.submittedAt).toISOString(),
    }),
  });
  return useMemo(() => {
    const changes = new Map<string, string | null>();
    for (const { request, archivedAt } of pending) {
      if (space && request.space !== space) continue;
      for (const id of request.jobIds ?? (request.jobId ? [request.jobId] : [])) {
        changes.set(id, request.restore ? null : archivedAt);
      }
    }
    return changes;
  }, [pending, space]);
}
