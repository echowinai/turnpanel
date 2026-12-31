import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import { TELEMETRY_BATCH_MAX, type TelemetryBatch, type TelemetryWireEvent } from "../addon/protocol.js";

/**
 * Telemetry (config-and-air-gap.md §5, addon.md §9). Core decides what is sent and whether: events are counts
 * and short labels only, queued here only while telemetry is on, and delivered either through the TurnPanel
 * add-on (the default in official builds) or straight to a deployment's own `telemetry_collector`, in the
 * same shape. A batch that can't be delivered stays queued and is tried again later.
 */

/** At most this many events are kept; the oldest are dropped first. */
export const TELEMETRY_QUEUE_MAX = 2_000;
const FLUSH_EVERY_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** Where events go right now, and what the Settings readout says about it. */
export type TelemetryRoute =
  | { via: "collector"; url: string }
  | { via: "addon"; ready: boolean }
  | { via: "none" };

export interface TelemetryStatus {
  route: TelemetryRoute["via"];
  /** Events would be delivered now (or kept until the add-on is back, when `reason` says so). */
  sending: boolean;
  /** In plain words, when nothing is sent, or null when telemetry is simply off. */
  reason: string | null;
  queued: number;
}

export interface TelemetryDeps {
  config: ServerConfig;
  addon: AddonClient;
  dataDir: string;
  build: { version: string; edition: string; os: string; arch: string };
  /**
   * The account token, when account-linked telemetry is on and the account allows it (the readout's
   * `telemetryLink`). Undefined sends the batch without it.
   */
  accountToken?: () => Promise<string | undefined>;
  /**
   * The organization's choice as stored now (WorkspaceSettingsService.telemetryConsent). Checked besides the
   * running configuration before anything is queued or sent; `marker` changes whenever the choice does.
   */
  consent?: () => { allowed: boolean; marker: string };
  /** Whether batches would carry that token, for the preview, which never reads it. */
  accountLinked?: () => boolean;
  fetch?: typeof fetch;
  clock?: () => Date;
  flushEveryMs?: number;
  /**
   * The workspace's facts (Settings shows them: `workspace.started`, `workspace.size`, `workspace.harnesses`), queued
   * when telemetry starts and again every day it runs. Sent only at start until 2026-11-13, a server that stayed up
   * said nothing more, so no day after its first could count it as active.
   */
  facts?: () => { name: string; props: Record<string, unknown> }[];
  factsEveryMs?: number;
  maxQueue?: number;
  log?(line: string): void;
}

export class TelemetryService {
  private queue: TelemetryWireEvent[] = [];
  private timer: NodeJS.Timeout | undefined;
  private factsTimer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  private id: string | undefined;
  private marker: string | undefined;
  /** Counts the times the queue was thrown away, so a delivery under way knows its events are gone. */
  private discarded = 0;

  constructor(private readonly d: TelemetryDeps) {}

  // ---- gating ---------------------------------------------------------------------------------------

  /** Where events go now, or why they go nowhere. Telemetry off, DO_NOT_TRACK and air-gapped mode all end in `none`. */
  route(): TelemetryRoute {
    const v = this.d.config.values;
    if (v.airGap || !v.telemetry || this.d.config.doNotTrack) return { via: "none" };
    const own = endpoint("telemetry", this.d.config);
    if ("url" in own) return { via: "collector", url: own.url };
    if (this.d.addon.presence() === "absent") return { via: "none" };
    return { via: "addon", ready: this.d.addon.has("telemetry") };
  }

  status(): TelemetryStatus {
    const v = this.d.config.values;
    const route = this.route();
    const base = { route: route.via, queued: this.queue.length };
    if (route.via === "collector") return { ...base, sending: true, reason: null };
    if (route.via === "addon") {
      if (route.ready) return { ...base, sending: true, reason: null };
      return {
        ...base,
        sending: false,
        reason:
          this.d.addon.presence() === "present"
            ? "The TurnPanel add-on doesn't deliver telemetry in this version. Update the add-on; until then nothing is sent."
            : "The TurnPanel add-on isn't running right now. Events are kept and sent when it is back.",
      };
    }
    return {
      ...base,
      sending: false,
      reason: v.airGap
        ? "Air-gapped mode keeps telemetry off."
        : this.d.config.doNotTrack
          ? "DO_NOT_TRACK is set on the server, so nothing is sent."
          : !v.telemetry
            ? null
            : "This build has no TurnPanel add-on and no telemetry collector, so nothing is sent. Official builds have the add-on; anyone can set telemetry_collector.",
    };
  }

  /** What goes around the events in a batch, and where it would go once telemetry is on. */
  envelope(): {
    build: TelemetryDeps["build"];
    destination: "turnpanel" | "collector" | "none";
    accountLinked: boolean;
  } {
    const destination = this.d.config.values.telemetryCollector
      ? "collector"
      : this.d.addon.presence() === "absent"
        ? "none"
        : "turnpanel";
    return {
      build: this.d.build,
      destination,
      // A deployment's own collector never gets the token.
      accountLinked: destination === "turnpanel" && (this.d.accountLinked?.() ?? false),
    };
  }

  /** Whether an event emitted now would ever be delivered. */
  private accepting(): boolean {
    const route = this.route();
    if (route.via === "none") return false;
    // Without the feature on a running add-on there is nothing to wait for; while it restarts, keep events.
    return route.via === "collector" || route.ready || this.d.addon.presence() === "down";
  }

  // ---- consent --------------------------------------------------------------------------------------

  private discard(): void {
    this.queue = [];
    this.discarded++;
  }

  /**
   * Whether anything may be queued or sent now. What was waiting is thrown away when telemetry is off, or was
   * turned off or on since it was last looked at, so turning it on again can't send what came before.
   */
  private permitted(): boolean {
    let consent = { allowed: true, marker: "" };
    try {
      consent = this.d.consent?.() ?? consent;
    } catch {
      // Unknown is off.
      consent = { allowed: false, marker: this.marker ?? "" };
    }
    if (this.marker !== undefined && consent.marker !== this.marker) this.discard();
    this.marker = consent.marker;
    if (consent.allowed && this.route().via !== "none") return true;
    this.discard();
    return false;
  }

  /** The setting was just changed here: drop what is waiting now, not at the next event or delivery. */
  consentChanged(): void {
    this.permitted();
  }

  // ---- queue ----------------------------------------------------------------------------------------

  /** Queues one event. `props` are counts and short labels, never content. Dropped silently when telemetry is off. */
  emit(name: string, props: Record<string, unknown> = {}): void {
    if (!this.permitted() || !this.accepting()) return;
    this.queue.push({ name, at: (this.d.clock ?? (() => new Date()))().toISOString(), props });
    const max = this.d.maxQueue ?? TELEMETRY_QUEUE_MAX;
    if (this.queue.length > max) this.queue.splice(0, this.queue.length - max);
  }

  queued(): readonly TelemetryWireEvent[] {
    return this.queue;
  }

  // ---- delivery -------------------------------------------------------------------------------------

  private installId(): string {
    if (this.id) return this.id;
    const file = join(this.d.dataDir, "node", "telemetry-id");
    try {
      this.id = readFileSync(file, "utf8").trim();
    } catch {
      this.id = undefined;
    }
    if (!this.id) {
      // Random, and not derived from anything about the workspace or its people.
      this.id = createHash("sha256").update(randomBytes(32)).digest("hex").slice(0, 32);
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${this.id}\n`, { mode: 0o600 });
      } catch {
        // Not kept: a new id next start is harmless.
      }
    }
    return this.id;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.d.flushEveryMs ?? FLUSH_EVERY_MS);
    this.timer.unref();
    if (this.d.facts) {
      this.emitFacts();
      this.factsTimer = setInterval(() => this.emitFacts(), this.d.factsEveryMs ?? DAY_MS);
      this.factsTimer.unref();
    }
  }

  private emitFacts(): void {
    // Off means nothing is even counted, not counted and then thrown away.
    if (!this.permitted()) return;
    try {
      for (const event of this.d.facts?.() ?? []) this.emit(event.name, event.props);
    } catch (err) {
      // This runs on a timer: a failure costs one report, never the server.
      this.d.log?.(`Telemetry couldn't read the organization's details: ${(err as Error).message}`);
    }
  }

  /** Stops the timer and makes one last attempt to deliver what is queued. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.factsTimer) clearInterval(this.factsTimer);
    this.timer = undefined;
    this.factsTimer = undefined;
    await this.flush();
  }

  /** Delivers the queue in batches of at most 500. A batch that fails with `unavailable` stays queued for next time. */
  flush(): Promise<void> {
    this.flushing = (this.flushing ?? Promise.resolve()).then(() => this.deliver());
    return this.flushing;
  }

  private async deliver(): Promise<void> {
    if (!this.permitted()) return;
    const route = this.route();
    if (route.via === "addon" && !route.ready) return;
    while (this.queue.length > 0) {
      const events = this.queue.slice(0, TELEMETRY_BATCH_MAX);
      const batch: TelemetryBatch = { installId: this.installId(), build: this.d.build, events };
      const before = this.discarded;
      /** Whether these events are still wanted: nothing was thrown away since they were taken. */
      const wanted = () => this.permitted() && this.discarded === before;
      try {
        if (route.via === "collector") await this.post(route.url, batch);
        else {
          const account = await this.account();
          // Reading the token takes a moment, in which telemetry may have been turned off.
          if (!wanted()) return;
          await this.d.addon.telemetryEvents(batch, account);
        }
      } catch (err) {
        if (err instanceof ApiError && err.code === "unavailable") {
          this.d.log?.(
            `Telemetry couldn't be delivered, so ${this.queue.length} events are kept: ${err.message}`,
          );
          return;
        }
        // Refused for what it is (a bad request): retrying the same batch would never work, so drop it.
        this.d.log?.(
          `Telemetry was refused and ${events.length} events were dropped: ${(err as Error).message}`,
        );
      }
      // Turned off while this was on its way: the queue was thrown away, and what is in it now is newer.
      if (!wanted()) return;
      // What was sent (or dropped) leaves the queue; events queued meanwhile are after it.
      this.queue.splice(0, events.length);
    }
  }

  /** The account token, only for the add-on and only when account-linked telemetry is on. */
  private async account(): Promise<string | undefined> {
    try {
      return await this.d.accountToken?.();
    } catch {
      return undefined;
    }
  }

  /** A deployment's own collector gets the same body, and never the TurnPanel account token. */
  private async post(url: string, batch: TelemetryBatch): Promise<void> {
    let res: Response;
    try {
      res = await (this.d.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new ApiError("unavailable", `The collector couldn't be reached (${(err as Error).message}).`);
    }
    if (res.status >= 500 || res.status === 429)
      throw new ApiError("unavailable", `The collector answered ${res.status}.`);
    if (!res.ok) throw new ApiError("invalid_input", `The collector refused the events (${res.status}).`);
  }
}
