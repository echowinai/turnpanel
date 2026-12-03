import { type PresenceEvent, type PresenceInput, presenceInput, type Topic } from "@turnpanel/api";
import type { Hub } from "./hub.js";

/** How long "typing" lasts without being repeated. */
export const TYPING_LAPSE_MS = 6000;

interface Seat {
  personId: string;
  name: string;
  jobId: string | null;
  typingJobId: string | null;
  /** When this seat last said something, so a person with two windows shows their latest one. */
  at: number;
  lapse?: ReturnType<typeof setTimeout>;
}

/**
 * Who is in each space right now (api.md section 4, `space:<spaceId>:presence`). It lives in memory: a seat
 * exists while a client is subscribed, so a restart or a dropped socket empties it and clients rejoin on reconnect.
 */
export class PresenceBook {
  private readonly seats = new Map<string, Set<Seat>>();

  constructor(
    private readonly hub: Hub,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seats a client in a space. `leave` removes the seat; `update` applies what the client reports. */
  join(
    spaceId: string,
    who: { personId: string; name: string },
  ): { update(input: unknown): void; leave(): void } {
    const seat: Seat = { ...who, jobId: null, typingJobId: null, at: this.now() };
    const set = this.seats.get(spaceId) ?? new Set<Seat>();
    this.seats.set(spaceId, set);
    set.add(seat);
    this.publish(spaceId);
    return {
      update: (raw) => {
        const parsed = presenceInput.safeParse(raw);
        if (!parsed.success) return;
        this.apply(spaceId, seat, parsed.data);
      },
      leave: () => {
        clearTimeout(seat.lapse);
        const current = this.seats.get(spaceId);
        if (!current?.delete(seat)) return;
        if (current.size === 0) this.seats.delete(spaceId);
        this.publish(spaceId);
      },
    };
  }

  /** Everyone in the space, once per person, in the order they arrived. */
  people(spaceId: string): PresenceEvent["people"] {
    const byPerson = new Map<string, Seat>();
    for (const seat of this.seats.get(spaceId) ?? []) {
      const kept = byPerson.get(seat.personId);
      if (!kept) byPerson.set(seat.personId, seat);
      else if (seat.at > kept.at) byPerson.set(seat.personId, seat);
    }
    return [...byPerson.values()].map((s) => ({
      personId: s.personId,
      name: s.name,
      jobId: s.jobId,
      typingJobId: s.typingJobId,
    }));
  }

  private apply(spaceId: string, seat: Seat, input: PresenceInput): void {
    seat.at = this.now();
    if (input.type === "viewing") {
      seat.jobId = input.jobId;
      if (seat.typingJobId !== null && seat.typingJobId !== input.jobId) seat.typingJobId = null;
    } else if (input.typing) {
      const changed = seat.jobId !== input.jobId || seat.typingJobId !== input.jobId;
      seat.jobId = input.jobId;
      seat.typingJobId = input.jobId;
      clearTimeout(seat.lapse);
      seat.lapse = setTimeout(() => {
        seat.typingJobId = null;
        this.publish(spaceId);
      }, TYPING_LAPSE_MS);
      seat.lapse.unref?.();
      // Repeated "still typing" reports only restart the lapse; nobody needs telling again.
      if (!changed) return;
    } else {
      if (seat.typingJobId === null) return;
      seat.typingJobId = null;
      clearTimeout(seat.lapse);
    }
    this.publish(spaceId);
  }

  private publish(spaceId: string): void {
    const event: PresenceEvent = { type: "presence", people: this.people(spaceId) };
    this.hub.publish(`space:${spaceId}:presence` as Topic, event);
  }
}
