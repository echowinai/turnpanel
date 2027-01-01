import { endpoint, type ServerConfig } from "@turnpanel/config";

/** An exact release version, as the guest agent's install recipe takes it. */
const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/;

/** Finds the newest release of an npm package: its exact version, or undefined when it can't be found out. */
export type LatestLookup = (pkg: string) => Promise<string | undefined>;

/**
 * The newest releases of the npm packages harnesses install from, for spaces on the latest channel (harnesses.md §6,
 * "Release channel"). Each package is asked at most once per `ttlMs`; concurrent asks share one lookup, and a lookup
 * that fails is remembered as unknown for the same time, so job starts don't wait on a registry that doesn't answer.
 */
export class LatestReleases {
  private readonly known = new Map<string, { version: string | undefined; at: number }>();
  private readonly pending = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly lookup: LatestLookup,
    private readonly ttlMs = 10 * 60_000,
    private readonly clock: () => number = Date.now,
  ) {}

  /** The newest release, looked up again when the last answer is older than the time to keep it. */
  get(pkg: string): Promise<string | undefined> {
    const hit = this.known.get(pkg);
    if (hit && this.clock() - hit.at < this.ttlMs) return Promise.resolve(hit.version);
    const running = this.pending.get(pkg);
    if (running) return running;
    const done = this.lookup(pkg)
      .catch(() => undefined)
      .then((version) => {
        const exact = version && EXACT_VERSION.test(version) ? version : undefined;
        this.known.set(pkg, { version: exact, at: this.clock() });
        return exact;
      })
      .finally(() => this.pending.delete(pkg));
    this.pending.set(pkg, done);
    return done;
  }

  /** The last answer, however old, without asking. */
  peek(pkg: string): string | undefined {
    return this.known.get(pkg)?.version;
  }
}

/**
 * Asks the npm registry the config module names (`npmRegistry`) for a package's `latest` dist-tag. Off in air-gapped
 * mode, when the answer is always unknown and the space keeps what it has (config-and-air-gap.md §2).
 */
export function npmLatestLookup(opts: {
  config: ServerConfig;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): LatestLookup {
  const get = opts.fetch ?? fetch;
  return async (pkg) => {
    const answer = endpoint("npmRegistry", opts.config);
    if ("off" in answer) return undefined;
    // A scoped name keeps its @ and escapes its slash, as the registry expects (`@openai%2fcodex`).
    const res = await get(`${answer.url.replace(/\/+$/, "")}/${pkg.replace("/", "%2f")}/latest`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === "string" ? body.version : undefined;
  };
}
