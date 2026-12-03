import { setTimeout as delay } from "node:timers/promises";
import { ApiError, type githubTools, newId } from "@turnpanel/api";
import type { z } from "zod";
import type { GithubOAuth } from "./oauth.js";

type State = z.infer<typeof githubTools.githubDeviceState>;
interface Attempt {
  personId: string;
  spaceId: string;
  state: State;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  task?: Promise<void>;
  ready: () => void;
  fail: (error: Error) => void;
  newAccount: boolean;
  accountId?: string;
  completed: Set<() => void>;
}
const TIMEOUT = 15 * 60_000;

/** Owns device authorization lifetime. Only the user code, URL and safe outcome reach the UI. */
export class GithubDeviceFlow {
  private readonly attempts = new Map<string, Attempt>();
  constructor(
    private readonly oauth: GithubOAuth,
    private readonly save: (
      personId: string,
      result: { token: string },
      newAccount: boolean,
      accountId: string | undefined,
      isCurrent: () => boolean,
    ) => Promise<string>,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number, signal: AbortSignal) => Promise<unknown> = (ms, signal) =>
      delay(ms, undefined, { signal }),
  ) {}
  available(): Promise<boolean> {
    return this.oauth.available();
  }

  async start(personId: string, spaceId: string, newAccount = true, accountId?: string): Promise<State> {
    if (!this.oauth.enabled())
      throw new ApiError("unavailable_in_air_gap", "GitHub sign-in is switched off.");
    for (const a of this.attempts.values())
      if (a.personId === personId) {
        this.finish(a, "cancelled", "A newer sign-in replaced this request.");
        if (a.timer) clearTimeout(a.timer);
        this.attempts.delete(a.state.id);
      }
    let ready!: () => void;
    let fail!: (error: Error) => void;
    const waiting = new Promise<void>((resolve, reject) => {
      ready = resolve;
      fail = reject;
    });
    const state: State = {
      id: newId("request"),
      userCode: "",
      verificationUri: "",
      expiresAt: new Date(this.now() + TIMEOUT).toISOString(),
      interval: 5,
      status: "pending",
      message: null,
      login: null,
    };
    const attempt: Attempt = {
      personId,
      spaceId,
      state,
      ready,
      fail,
      newAccount,
      completed: new Set(),
      controller: new AbortController(),
      ...(accountId ? { accountId } : {}),
    };
    this.attempts.set(state.id, attempt);
    attempt.timer = setTimeout(
      () => this.finish(attempt, "expired", "GitHub sign-in timed out. Try again for a new code."),
      TIMEOUT,
    );
    attempt.timer.unref?.();
    // Bound the initial endpoint request as well as the full authorization lifetime.
    const startup = setTimeout(
      () =>
        this.finish(
          attempt,
          "failed",
          "GitHub did not provide a sign-in code. Check the connection and retry, or use a token instead.",
        ),
      30_000,
    );
    startup.unref?.();
    attempt.task = this.run(attempt);
    try {
      await waiting;
      return { ...state };
    } finally {
      clearTimeout(startup);
    }
  }
  private async run(a: Attempt): Promise<void> {
    try {
      const authorization = await this.oauth.start(a.controller.signal);
      if (a.state.status !== "pending") return;
      a.state.userCode = authorization.userCode;
      a.state.verificationUri = authorization.verificationUri;
      a.state.interval = authorization.interval;
      a.state.expiresAt = new Date(this.now() + authorization.expiresIn * 1000).toISOString();
      if (a.timer) clearTimeout(a.timer);
      a.timer = setTimeout(
        () => this.finish(a, "expired", "This code expired. Try again for a new code."),
        authorization.expiresIn * 1000,
      );
      a.timer.unref?.();
      a.ready();
      let token: string | undefined;
      while (a.state.status === "pending") {
        await this.wait(a.state.interval * 1000, a.controller.signal);
        if (a.state.status !== "pending") return;
        const result = await this.oauth.poll(authorization.deviceCode, a.controller.signal);
        if (a.state.status !== "pending") return;
        if ("token" in result) {
          token = result.token;
          break;
        }
        if (result.error === "authorization_pending") continue;
        if (result.error === "slow_down") {
          a.state.interval = Math.max(a.state.interval + 5, result.interval ?? 0);
          continue;
        }
        const denied = result.error === "access_denied";
        const expired = result.error === "expired_token" || result.error === "token_expired";
        this.finish(
          a,
          denied ? "denied" : expired ? "expired" : "failed",
          denied
            ? "GitHub sign-in was declined. You can retry when ready."
            : expired
              ? "This code expired. Try again for a new code."
              : "GitHub could not complete sign-in. Retry or use a personal access token instead.",
        );
        return;
      }
      if (!token || a.state.status !== "pending" || !this.oauth.enabled()) return;
      a.state.login = await this.save(
        a.personId,
        { token },
        a.newAccount,
        a.accountId,
        () => a.state.status === "pending" && this.attempts.get(a.state.id) === a && this.oauth.enabled(),
      );
      if (a.state.status === "pending") this.finish(a, "approved", null);
    } catch (error) {
      if (a.state.status === "pending")
        this.finish(
          a,
          "failed",
          error instanceof ApiError
            ? error.message
            : "GitHub sign-in could not finish. Check the connection and retry.",
        );
    }
  }
  private finish(a: Attempt, status: State["status"], message: string | null): void {
    if (a.state.status !== "pending") return;
    a.state.status = status;
    a.state.message = message;
    if (a.timer) clearTimeout(a.timer);
    if (status !== "approved") {
      a.controller.abort();
      a.fail(new ApiError("unavailable", message ?? "GitHub sign-in cancelled."));
    }
    for (const listener of a.completed) {
      try {
        listener();
      } catch {
        /* A request view cannot change the completed sign-in. */
      }
    }
    a.completed.clear();
    a.timer = setTimeout(() => this.attempts.delete(a.state.id), 300_000);
    a.timer.unref?.();
  }
  get(personId: string, spaceId: string, id: string): State {
    const a = this.attempts.get(id);
    if (!a || a.personId !== personId || a.spaceId !== spaceId)
      throw new ApiError("not_found", "This GitHub sign-in is no longer available. Start again.");
    if (a.state.status === "pending" && !this.oauth.enabled())
      this.finish(a, "failed", "GitHub sign-in is switched off.");
    return { ...a.state };
  }
  /** Internal lifecycle subscription for a job's request panel, never a model tool. */
  onFinished(personId: string, spaceId: string, id: string, listener: () => void): () => void {
    const state = this.get(personId, spaceId, id);
    const attempt = this.attempts.get(id);
    if (!attempt || state.status !== "pending") {
      listener();
      return () => {};
    }
    attempt.completed.add(listener);
    return () => attempt.completed.delete(listener);
  }
  cancel(personId: string, spaceId: string, id: string): void {
    this.get(personId, spaceId, id);
    const a = this.attempts.get(id);
    if (a) this.finish(a, "cancelled", "Sign-in cancelled.");
  }
  async close(): Promise<void> {
    for (const a of this.attempts.values()) {
      this.finish(a, "cancelled", "Server stopped. Start sign-in again.");
      if (a.timer) clearTimeout(a.timer);
    }
    await Promise.all([...this.attempts.values()].map((a) => a.task));
    this.attempts.clear();
  }
}
