import type { Topic } from "@turnpanel/api";

export type Listener = (event: unknown) => void;

/**
 * In-process fan-out for stream topics (api.md §4). Producers publish after
 * they have stored what they publish, so a subscriber that replays from
 * storage and then listens never misses an event.
 */
export class Hub {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly taps = new Set<(topic: Topic, event: unknown) => void>();

  /** Sees every published event on every topic, for server-side reactions such as notifications. */
  tap(listener: (topic: Topic, event: unknown) => void): () => void {
    this.taps.add(listener);
    return () => this.taps.delete(listener);
  }

  publish(topic: Topic, event: unknown): void {
    for (const tap of [...this.taps]) {
      try {
        tap(topic, event);
      } catch {
        // A broken tap must not stop delivery to subscribers.
      }
    }
    const set = this.listeners.get(topic);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not stop delivery to the others.
      }
    }
  }

  subscribe(topic: Topic, listener: Listener): () => void {
    let set = this.listeners.get(topic);
    if (!set) {
      set = new Set();
      this.listeners.set(topic, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(topic);
    };
  }

  subscriberCount(topic: Topic): number {
    return this.listeners.get(topic)?.size ?? 0;
  }
}
