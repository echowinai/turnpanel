import { ApiError } from "@turnpanel/api";
import type { GuestAgentClient } from "./types.js";

/** The uid and display name a Linux user gets in a space, from the space's database. */
export type GuestAccount = (spaceId: string, user: string) => { uid: number; displayName: string };

/** Runs `fn` as `user` in a space's VM once the user exists there. */
export type AsGuestUser = <T>(agent: GuestAgentClient, user: string, fn: () => Promise<T>) => Promise<T>;

/** What the guest agent answers for a user it has no account for (guest-agent.md §4). */
function isMissingUser(error: unknown): boolean {
  return error instanceof ApiError && error.code === "not_found" && /users\.ensure/.test(error.message);
}

function notReady(cause: unknown): ApiError {
  // Offline and similar answers already say what to do; anything else is worded for a person, not as the agent's.
  if (cause instanceof ApiError && ["space_offline", "vm_restarting", "unavailable"].includes(cause.code))
    return cause;
  return new ApiError(
    "unavailable",
    "Your account in this space's VM couldn't be set up, so this can't run as you yet. Try again in a moment; if it keeps failing, restart the space.",
    { reason: cause instanceof Error ? cause.message : String(cause) },
  );
}

/**
 * The one place that makes sure a member's Linux user exists in a space's VM before anything runs as it
 * (guest-agent.md §4): jobs, terminals, files, the browser's uploads and downloads. `users.ensure` does nothing for
 * a user that exists, so it is asked once per connection to the agent: a VM that restarts, is rebuilt or boots a
 * new base image drops the connection and starts with users made from scratch, so the next call ensures again.
 */
export class GuestUsers {
  private readonly ensured = new WeakMap<GuestAgentClient, Map<string, Promise<void>>>();

  constructor(private readonly account: GuestAccount) {}

  ensure(spaceId: string, agent: GuestAgentClient, user: string): Promise<void> {
    // Root exists in every VM and can't be created.
    if (user === "root") return Promise.resolve();
    let users = this.ensured.get(agent);
    if (!users) {
      const known = new Map<string, Promise<void>>();
      users = known;
      this.ensured.set(agent, known);
      agent.onConnection(() => known.clear());
    }
    let done = users.get(user);
    if (!done) {
      const made = (async () => {
        const { uid, displayName } = this.account(spaceId, user);
        await agent.ensureUser({ user, uid, displayName });
      })();
      done = made;
      users.set(user, made);
      // A failure isn't remembered: the next call tries again.
      made.catch(() => {
        if (users.get(user) === made) users.delete(user);
      });
    }
    return done.catch((error: unknown) => {
      throw notReady(error);
    });
  }

  /**
   * Runs `fn` as `user` after ensuring the user. A guest that still has no such user (a VM rebuilt without the
   * connection noticing) gets it ensured again and `fn` one more try, so a person never sees the agent's answer.
   */
  async as<T>(spaceId: string, agent: GuestAgentClient, user: string, fn: () => Promise<T>): Promise<T> {
    await this.ensure(spaceId, agent, user);
    try {
      return await fn();
    } catch (error) {
      if (!isMissingUser(error)) throw error;
      this.ensured.get(agent)?.delete(user);
      await this.ensure(spaceId, agent, user);
      try {
        return await fn();
      } catch (again) {
        throw isMissingUser(again) ? notReady(again) : again;
      }
    }
  }

  /** The same, for callers that work in one space. */
  forSpace(spaceId: string): AsGuestUser {
    return (agent, user, fn) => this.as(spaceId, agent, user, fn);
  }
}
