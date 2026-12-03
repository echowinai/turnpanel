import { createHash } from "node:crypto";
import type { DBAdapter, Where } from "better-auth/adapters";
import { getAdapter } from "better-auth/db/adapter";

/**
 * Better Auth stores session tokens in clear (docs/spikes/storage.md, Q3) and has no option to
 * change that. This wraps its database adapter so the `session.token` column only ever holds the
 * SHA-256 of the token, while Better Auth itself keeps seeing the original:
 *
 * - on create, the token is hashed before it is written and the original is handed back, so the
 *   cookie that Better Auth builds carries the real token;
 * - in any `where` on `session.token` (lookup, refresh, sign-out), the value it asks for is hashed
 *   first, and the row it gets back has the original token put back, because Better Auth reuses the
 *   row's token when it refreshes the cookie;
 * - rows that Better Auth lists by user (not by token) keep the stored hash, so a database reader
 *   learns nothing usable from them. Better Auth's own session list and "revoke other sessions"
 *   endpoints compare those against the current token, so they are switched off in `auth.ts` and
 *   `people.ts` offers session ids instead.
 *
 * Tokens are 32 random characters, so an unsalted fast hash is enough: there is nothing to guess.
 */

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

type Row = Record<string, unknown>;

interface Rewritten {
  where: Where[];
  /** Hash to original, for the token values this query named, so returned rows can be restored. */
  originals: Map<string, string>;
}

function rewrite(where: Where[] | undefined, acceptStoredHash: boolean): Rewritten {
  const originals = new Map<string, string>();
  if (!where) return { where: [], originals };
  const rewritten = where.map((clause): Where => {
    if (clause.field !== "token") return clause;
    const operator = clause.operator ?? "eq";
    const values = Array.isArray(clause.value) ? clause.value : [clause.value];
    if (!values.every((v) => typeof v === "string")) return clause;
    const raw = values as string[];
    const hashed = raw.map((v) => {
      const h = hashSessionToken(v);
      originals.set(h, v);
      return h;
    });
    if (operator === "eq") {
      // Deleting by a stored hash is allowed (a listing only shows hashes, and an admin revoking from
      // it must work); finding or refreshing by a hash is never allowed, or the hash would act as a token.
      return acceptStoredHash
        ? { ...clause, operator: "in", value: [...new Set([...hashed, ...raw])] }
        : { ...clause, value: hashed[0] as string };
    }
    if (operator === "in" || operator === "not_in") {
      return { ...clause, value: acceptStoredHash && operator === "in" ? [...hashed, ...raw] : hashed };
    }
    if (operator === "ne") return { ...clause, value: hashed[0] as string };
    return clause;
  });
  return { where: rewritten, originals };
}

function restore<T>(row: T, originals: Map<string, string>): T {
  if (row && typeof row === "object" && "token" in row) {
    const original = originals.get((row as Row).token as string);
    if (original !== undefined) return { ...row, token: original };
  }
  return row;
}

/**
 * `inner` is a promise because Better Auth builds its sqlite adapter asynchronously, while the
 * `database` option has to be a synchronous function. Every call waits for it.
 *
 * `transaction` here does not open one: Better Auth would run BEGIN on the shared connection while
 * our own synchronous `Database.transaction` calls run between its awaits, and the two would collide.
 * Each Better Auth write is a single statement; the multi-row flows (removing a person) go through
 * `people.ts`, which is atomic on its own.
 */
export function hashSessionTokens(inner: Promise<DBAdapter>): DBAdapter {
  const isSession = (model: string) => model === "session";

  const wrapper: DBAdapter = {
    id: "turnpanel-session-hash",
    async create<T extends Row, R = T>(args: Parameters<DBAdapter["create"]>[0]): Promise<R> {
      const adapter = await inner;
      if (!isSession(args.model) || typeof (args.data as Row).token !== "string")
        return adapter.create<T, R>(args as never);
      const original = (args.data as Row).token as string;
      const hashed = hashSessionToken(original);
      const row = await adapter.create<T, R>({ ...args, data: { ...args.data, token: hashed } } as never);
      return restore(row, new Map([[hashed, original]]));
    },
    async findOne(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.findOne(args);
      const { where, originals } = rewrite(args.where, false);
      return restore(await adapter.findOne({ ...args, where }), originals);
    },
    async findMany<T>(args: Parameters<DBAdapter["findMany"]>[0]): Promise<T[]> {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.findMany<T>(args);
      const { where, originals } = rewrite(args.where, false);
      return (await adapter.findMany<T>({ ...args, where })).map((row) => restore(row, originals));
    },
    async count(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.count(args);
      return adapter.count({ ...args, where: rewrite(args.where, false).where });
    },
    async update(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.update(args);
      const { where, originals } = rewrite(args.where, false);
      return restore(await adapter.update({ ...args, where }), originals);
    },
    async updateMany(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.updateMany(args);
      return adapter.updateMany({ ...args, where: rewrite(args.where, false).where });
    },
    async delete(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.delete(args);
      return adapter.delete({ ...args, where: rewrite(args.where, true).where });
    },
    async deleteMany(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.deleteMany(args);
      return adapter.deleteMany({ ...args, where: rewrite(args.where, true).where });
    },
    async consumeOne(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.consumeOne(args);
      const { where, originals } = rewrite(args.where, false);
      return restore(await adapter.consumeOne({ ...args, where }), originals);
    },
    async incrementOne(args) {
      const adapter = await inner;
      if (!isSession(args.model)) return adapter.incrementOne(args);
      const { where, originals } = rewrite(args.where, false);
      return restore(await adapter.incrementOne({ ...args, where }), originals);
    },
    async transaction(callback) {
      return callback(wrapper);
    },
  };
  return wrapper;
}

/** The adapter Better Auth uses: its own sqlite adapter over our connection, with hashed session tokens. */
export function sessionHashingAdapter(
  connection: unknown,
): (options: Parameters<typeof getAdapter>[0]) => DBAdapter {
  return (options) => hashSessionTokens(getAdapter({ ...options, database: connection as never }));
}
