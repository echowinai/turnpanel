import { type PresenceEvent, type PresenceInput, presenceEvent, type Topic } from "@turnpanel/api";
import { useEffect, useSyncExternalStore } from "react";
import { useStreamClient } from "../api/hooks";
import type { Channel, StreamClient } from "../api/stream";

export type Here = PresenceEvent["people"][number];

const NOBODY: readonly Here[] = Object.freeze([]);

/** How often "still typing" is repeated while keys keep arriving; the server lets typing lapse after 6 seconds. */
export const TYPING_REPEAT_MS = 3000;

interface Seat {
  channel: Channel;
  refs: number;
  typing: { jobId: string; at: number } | null;
}

/**
 * One presence subscription per space this page has open. Subscribing is what puts you in the space, so a
 * space is joined only while something shows its people or reports where you are, and left when the last
 * such thing goes. Kept per stream client.
 */
export class PresenceStore {
  private readonly seats = new Map<string, Seat>();
  private readonly here = new Map<string, readonly Here[]>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(private readonly stream: StreamClient) {}

  /** Joins the space, or shares the seat already taken. Returns the function that leaves. */
  join(spaceId: string): () => void {
    let seat = this.seats.get(spaceId);
    if (!seat) {
      const channel = this.stream.open(`space:${spaceId}:presence` as Topic, {
        onEvent: (event) => {
          const parsed = presenceEvent.safeParse(event);
          if (!parsed.success) return;
          this.here.set(spaceId, parsed.data.people);
          for (const listener of [...(this.listeners.get(spaceId) ?? [])]) listener();
        },
        onBinary: () => {},
      });
      seat = { channel, refs: 0, typing: null };
      this.seats.set(spaceId, seat);
    }
    seat.refs += 1;
    const taken = seat;
    return () => {
      taken.refs -= 1;
      if (taken.refs > 0) return;
      taken.channel.close();
      this.seats.delete(spaceId);
      this.here.delete(spaceId);
      for (const listener of [...(this.listeners.get(spaceId) ?? [])]) listener();
    };
  }

  people(spaceId: string): readonly Here[] {
    return this.here.get(spaceId) ?? NOBODY;
  }

  subscribe(spaceId: string, listener: () => void): () => void {
    const set = this.listeners.get(spaceId) ?? new Set<() => void>();
    this.listeners.set(spaceId, set);
    set.add(listener);
    return () => set.delete(listener);
  }

  /** Says which job this page has open (null for none). */
  viewing(spaceId: string, jobId: string | null): void {
    const seat = this.seats.get(spaceId);
    if (!seat) return;
    seat.typing = null;
    seat.channel.input({ type: "viewing", jobId } satisfies PresenceInput);
  }

  /** Says whether this person is typing in a job. Repeats while typing are throttled. */
  typing(spaceId: string, jobId: string, typing: boolean, now: number = Date.now()): void {
    const seat = this.seats.get(spaceId);
    if (!seat) return;
    if (!typing) {
      if (!seat.typing) return;
      seat.typing = null;
      seat.channel.input({ type: "typing", jobId, typing: false } satisfies PresenceInput);
      return;
    }
    if (seat.typing?.jobId === jobId && now - seat.typing.at < TYPING_REPEAT_MS) return;
    seat.typing = { jobId, at: now };
    seat.channel.input({ type: "typing", jobId, typing: true } satisfies PresenceInput);
  }
}

const stores = new WeakMap<StreamClient, PresenceStore>();
export function presenceStore(stream: StreamClient): PresenceStore {
  const found = stores.get(stream);
  if (found) return found;
  const store = new PresenceStore(stream);
  stores.set(stream, store);
  return store;
}

/** The page's presence store, or null when there is no stream (tests, signed out). */
export function usePresenceStore(): PresenceStore | null {
  const stream = useStreamClient();
  return stream ? presenceStore(stream) : null;
}

/**
 * Who is in a space right now, live. Reading it joins the space, so ask only for the space you are in.
 * Without a stream, or without a space, it is nobody.
 */
export function usePresence(spaceId: string | undefined): readonly Here[] {
  const store = usePresenceStore();
  useEffect(() => {
    if (!store || !spaceId) return;
    return store.join(spaceId);
  }, [store, spaceId]);
  return useSyncExternalStore(
    (listener) => (store && spaceId ? store.subscribe(spaceId, listener) : () => {}),
    () => (store && spaceId ? store.people(spaceId) : NOBODY),
    () => NOBODY,
  );
}
