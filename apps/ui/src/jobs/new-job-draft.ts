import { useEffect, useSyncExternalStore } from "react";
import {
  hasComposerDraft,
  newJobDraftKey,
  readComposerDraft,
  subscribeComposerDrafts,
} from "../composer/drafts";

/** What the new-job page has chosen, so the sidebar's "New job" row names the same harness and model. */
export interface NewJobChoice {
  harness: string;
  model: string | null;
}

const bySpace = new Map<string, NewJobChoice>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(spaceId: string, choice: NewJobChoice | null): void {
  const now = bySpace.get(spaceId);
  if (choice ? now?.harness === choice.harness && now.model === choice.model : !now) return;
  if (choice) bySpace.set(spaceId, choice);
  else bySpace.delete(spaceId);
  for (const l of listeners) l();
}

/**
 * The new-job page tells the sidebar what it has chosen. The choice outlives the page while the space has an unsent
 * draft, so the row it leaves behind still names the harness and model, and the page picks them up again on return.
 */
export function usePublishNewJobChoice(spaceId: string, choice: NewJobChoice | null): void {
  const harness = choice?.harness;
  const model = choice?.model ?? null;
  useEffect(() => {
    // While the harnesses load the page has no choice yet: a remembered one stays rather than flickering away.
    if (harness) publish(spaceId, { harness, model });
  }, [spaceId, harness, model]);
  useEffect(
    () => () => {
      if (!hasComposerDraft(newJobDraftKey(spaceId))) publish(spaceId, null);
    },
    [spaceId],
  );
}

/** What the new-job page in the space has chosen; undefined while it hasn't chosen yet. */
export function useNewJobChoice(spaceId: string): NewJobChoice | undefined {
  return useSyncExternalStore(subscribe, () => bySpace.get(spaceId));
}

/** The choice the new-job page left behind with its draft, for the page to start from when it opens again. */
export function rememberedNewJobChoice(spaceId: string): NewJobChoice | undefined {
  return hasComposerDraft(newJobDraftKey(spaceId)) ? bySpace.get(spaceId) : undefined;
}

/**
 * The space's unsent new-job draft as the sidebar shows it: the first line typed, "" when it holds only pastes or
 * files, null when there is none.
 */
export function useNewJobDraft(spaceId: string): string | null {
  const key = newJobDraftKey(spaceId);
  return useSyncExternalStore(subscribeComposerDrafts, () => {
    if (!hasComposerDraft(key)) return null;
    return (
      readComposerDraft(key)
        .text.split("\n")
        .map((line) => line.trim())
        .find(Boolean) ?? ""
    );
  });
}

/** Forgets the choice kept with a draft that has been thrown away (the sidebar row's discard button). */
export function forgetNewJobChoice(spaceId: string): void {
  publish(spaceId, null);
}
