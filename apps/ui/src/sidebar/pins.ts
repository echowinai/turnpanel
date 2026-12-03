import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { toast } from "../design/toast";

const NONE: string[] = [];

/**
 * Splits a list into its two sections: the pinned jobs, in the order they were pinned, and the rest in the order
 * given. Only a pinned job is ever in `pinned`; a job's activity or its being new can't move it there, since the
 * order of `jobs` only decides where it sits within its own section. A pin whose job isn't in the list (archived,
 * deleted, filtered out) is skipped, never shown on its own.
 */
export function splitPinned<T extends { id: string }>(
  jobs: readonly T[],
  pins: readonly string[],
): { pinned: T[]; rest: T[] } {
  if (pins.length === 0) return { pinned: [], rest: [...jobs] };
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const pinned = [...new Set(pins)].flatMap((id) => {
    const job = byId.get(id);
    return job ? [job] : [];
  });
  const set = new Set(pins);
  return { pinned, rest: jobs.filter((j) => !set.has(j.id)) };
}

/**
 * Puts the pinned jobs first, in the order they were pinned, and keeps the rest in the order given. A pin whose
 * job isn't in the list (archived, deleted, filtered out) is skipped, never shown on its own.
 */
export function pinFirst<T extends { id: string }>(jobs: readonly T[], pins: readonly string[]): T[] {
  const { pinned, rest } = splitPinned(jobs, pins);
  return [...pinned, ...rest];
}

/**
 * The person's pinned jobs in a space (`jobs.pins`), kept by the server so they follow the person to every
 * device, and a toggle that moves the row at once and settles on the server's answer.
 */
export function useJobPins(spaceId: string): {
  pins: string[];
  isPinned: (jobId: string) => boolean;
  setPinned: (jobId: string, pinned: boolean) => void;
} {
  const client = useQueryClient();
  const key = useMemo(() => toolKey("jobs.pins", spaceId, {}), [spaceId]);
  const query = useTool("jobs.pins", {}, { space: spaceId });
  const save = useToolMutation("jobs.pin", {
    space: spaceId,
    onSuccess: (saved) => client.setQueryData(key, saved),
    onError: (error, input) => {
      void client.invalidateQueries({ queryKey: key });
      toast({
        title: input.pinned ? "Couldn't pin the job" : "Couldn't unpin the job",
        body: error.message,
        tone: "error",
      });
    },
  });
  const pins = query.data?.jobIds ?? NONE;
  const pinSet = useMemo(() => new Set(pins), [pins]);
  const isPinned = useCallback((jobId: string) => pinSet.has(jobId), [pinSet]);
  const { mutate } = save;
  const setPinned = useCallback(
    (jobId: string, pinned: boolean) => {
      client.setQueryData<{ jobIds: string[] }>(key, (prev) => {
        const ids = prev?.jobIds ?? [];
        if (pinned) return { jobIds: ids.includes(jobId) ? ids : [...ids, jobId] };
        return { jobIds: ids.filter((id) => id !== jobId) };
      });
      mutate({ jobId, pinned });
    },
    [client, key, mutate],
  );
  return { pins, isPinned, setPinned };
}
