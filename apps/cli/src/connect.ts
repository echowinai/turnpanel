import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  ApiError,
  connectEntry,
  findHarness,
  HARNESS_CATALOGUE,
  type HarnessConnectRecipe,
  KEY_SCOPES,
  type KeyScope,
  type Space,
} from "@turnpanel/api";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ApiClient } from "./client.js";
import type { Ctx } from "./context.js";
import { resolveCredential } from "./credentials.js";
import { deviceSignIn } from "./device.js";
import { UsageError } from "./errors.js";
import { credentialStore } from "./session.js";

type Format = "json" | "toml";
type Tree = Record<string, unknown>;

const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);

/** The device-flow client name the server accepts for connected harnesses (identity.md section 6). */
const CONNECT_CLIENT_ID = "turnpanel-connect";

function unreadable(file: string, why: string): UsageError {
  return new UsageError(
    `${file} can't be read as settings (${why}). TurnPanel left it alone: fix or move the file, then run the command again.`,
  );
}

function parseTree(text: string | undefined, format: Format, file: string): Tree {
  if (text === undefined || text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = format === "json" ? JSON.parse(text) : parseToml(text);
  } catch (cause) {
    throw unreadable(file, cause instanceof Error ? cause.message : String(cause));
  }
  if (!isTree(parsed)) throw unreadable(file, "it isn't an object");
  return parsed;
}

function serialize(tree: Tree, format: Format): string {
  if (format === "json") return `${JSON.stringify(tree, null, 2)}\n`;
  return `${stringifyToml(tree).trimEnd()}\n`;
}

/** The object at `path`, made on the way down when `create` is set; undefined when it isn't there. */
function walk(root: Tree, path: string[], create: boolean, file: string): Tree | undefined {
  let at = root;
  for (const key of path) {
    const next = at[key];
    if (next === undefined) {
      if (!create) return undefined;
      const made: Tree = {};
      at[key] = made;
      at = made;
    } else if (isTree(next)) {
      at = next;
    } else {
      throw unreadable(file, `"${path.join(".")}" isn't a table`);
    }
  }
  return at;
}

/** Sets `value` at `path` in a JSON or TOML file's text and returns the new text; the rest of the file is kept. */
export function setAt(
  text: string | undefined,
  format: Format,
  path: string[],
  value: unknown,
  file: string,
): string {
  const last = path[path.length - 1];
  if (last === undefined) throw new UsageError("A setting needs a path.");
  const tree = parseTree(text, format, file);
  const holder = walk(tree, path.slice(0, -1), true, file);
  if (!holder) throw unreadable(file, "no place for the setting");
  holder[last] = value;
  return serialize(tree, format);
}

/** Adds the entry, or replaces the one of the same name, among the harness's MCP servers. */
export function applyConnect(
  text: string | undefined,
  recipe: HarnessConnectRecipe,
  name: string,
  entry: Record<string, unknown>,
): string {
  return setAt(text, recipe.format, [...recipe.servers, name], entry, recipe.file);
}

/** Turns off the harness's own memory feature (`disableMemory` in the recipe). */
export function applyDisableMemory(
  text: string | undefined,
  memory: NonNullable<HarnessConnectRecipe["disableMemory"]>,
): string {
  return setAt(text, memory.format, memory.path, memory.value, memory.file);
}

/** Removes the entry of that name and nothing else. `removed` is false when it wasn't there. */
export function removeConnect(
  text: string | undefined,
  recipe: HarnessConnectRecipe,
  name: string,
): { text: string; removed: boolean } {
  if (text === undefined || text.trim() === "") return { text: text ?? "", removed: false };
  const tree = parseTree(text, recipe.format, recipe.file);
  const holder = walk(tree, recipe.servers, false, recipe.file);
  if (!holder || !Object.hasOwn(holder, name)) return { text, removed: false };
  delete holder[name];
  return { text: serialize(tree, recipe.format), removed: true };
}

/** `~/x/y` in a recipe is the person's home folder on every platform. */
export function expandHome(file: string, home: string): string {
  return file.startsWith("~/") ? join(home, ...file.slice(2).split("/")) : file;
}

/** A lowercase word for the entry name: "Sam's Garden" becomes "sam-s-garden". */
export function spaceSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "space";
}

async function readIfThere(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
}

/** Writes the harness's config. It holds an API key, so a file made here is readable by its owner only (0600). */
async function writeConfig(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
}

interface Parsed {
  recipe: HarnessConnectRecipe | undefined;
  harnessId: string;
  label: string;
  space: string | undefined;
  url: string | undefined;
  scope: KeyScope;
}

function parseConnectArgs(harness: string | undefined, rest: string[], usage: string): Parsed {
  if (!harness) throw new UsageError(`Which harness? ${usage}`);
  const entry = findHarness(harness);
  if (!entry) {
    const ids = HARNESS_CATALOGUE.map((h) => h.id).join(", ");
    throw new UsageError(`"${harness}" isn't a harness TurnPanel knows. Known: ${ids}.`);
  }
  let values: { space?: string; url?: string; scope?: string };
  try {
    ({ values } = parseArgs({
      args: rest,
      options: { space: { type: "string" }, url: { type: "string" }, scope: { type: "string" } },
      allowPositionals: false,
    }));
  } catch (cause) {
    throw new UsageError(`${cause instanceof Error ? cause.message : String(cause)}\n${usage}`);
  }
  const scope = values.scope ?? "act";
  if (!(KEY_SCOPES as readonly string[]).includes(scope)) {
    throw new UsageError(`--scope is one of ${KEY_SCOPES.join(", ")}.`);
  }
  return {
    recipe: entry.connect,
    harnessId: entry.id,
    label: entry.label,
    space: values.space,
    url: values.url,
    scope: scope as KeyScope,
  };
}

async function findSpace(client: ApiClient, wanted: string | undefined): Promise<Space> {
  const out = (await client.callTool("spaces.list", {}, "workspace", undefined)) as {
    items?: Space[];
  } | null;
  const items = out?.items ?? [];
  if (wanted === undefined) {
    const usable = items.filter((s) => s.role !== "viewer");
    if (usable.length === 1 && usable[0]) return usable[0];
    throw new UsageError(
      usable.length === 0
        ? "You have no space you can connect to."
        : `Which space? Add --space <id|name>. You can use: ${usable.map((s) => s.name).join(", ")}.`,
    );
  }
  const byId = items.find((s) => s.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const matches = items.filter((s) => s.name.toLowerCase() === lower);
  if (matches.length === 1 && matches[0]) return matches[0];
  if (matches.length > 1) {
    throw new UsageError(
      `More than one space is named "${wanted}". Use its id instead: ${matches.map((s) => s.id).join(", ")}.`,
    );
  }
  throw new UsageError(`No space named "${wanted}" that you can reach. Run: turnpanel spaces list`);
}

/** The key is named after what it was made for, so `disconnect` can find it again. */
const keyName = (harnessId: string, entryName: string): string => `${harnessId} ${entryName}`.slice(0, 80);

const mcpAddress = (url: string, spaceId: string): string =>
  `${url}/mcp/spaces/${encodeURIComponent(spaceId)}`;

async function baseClient(ctx: Ctx, urlFlag: string | undefined) {
  const cred = await resolveCredential(ctx.env, credentialStore(ctx), urlFlag);
  try {
    new URL(cred.url);
  } catch {
    throw new UsageError(`"${cred.url}" isn't a web address. Try --url http://host:7337.`);
  }
  const url = cred.url.replace(/\/+$/, "");
  return { url, token: cred.token, client: new ApiClient(url, cred.token, ctx.version, ctx.deps.fetch) };
}

/** What to do for a harness TurnPanel has no recipe for (harnesses.md section 8). */
function printNoRecipe(ctx: Ctx, label: string, address: string): void {
  ctx.deps.stdout(
    `${label} has no recipe, so TurnPanel can't edit its settings.\n` +
      `Add this space as an MCP server in ${label} yourself:\n` +
      `  address:  ${address}\n` +
      `  header:   Authorization: Bearer <key>\n` +
      'Make a key with `turnpanel call keys.create --json \'{"name":"...","scope":"act","spaceIds":["<space id>"]}\'` while signed in.\n',
  );
}

/** `turnpanel connect <harness>` (cli.md section 4, harnesses.md section 8). */
export async function runConnect(ctx: Ctx, harness: string | undefined, rest: string[]): Promise<void> {
  const usage = "turnpanel connect <harness> [--space <id|name>] [--scope read|act|manage] [--url <address>]";
  const args = parseConnectArgs(harness, rest, usage);
  const base = await baseClient(ctx, args.url);
  // Listing spaces needs a sign-in; with none stored, the approval below gives one for this run.
  let session: ApiClient | undefined;
  const approve = async (): Promise<ApiClient> => {
    if (session) return session;
    const anonymous = new ApiClient(base.url, undefined, ctx.version, ctx.deps.fetch);
    const token = await deviceSignIn(
      ctx,
      anonymous,
      CONNECT_CLIENT_ID,
      `connect ${args.label}`,
      `turnpanel connect ${args.harnessId}`,
    );
    session = new ApiClient(base.url, token, ctx.version, ctx.deps.fetch);
    return session;
  };
  const lister = base.token ? base.client : await approve();
  const space = await findSpace(lister, args.space);
  const address = mcpAddress(base.url, space.id);

  const recipe = args.recipe;
  if (!recipe) {
    printNoRecipe(ctx, args.label, address);
    return;
  }

  // Making a key takes a sign-in of a person, not another key, so the approval is asked for here.
  const maker = await approve();
  const name = connectEntry(recipe, { space: spaceSlug(space.name), url: address, token: "" }).name;
  const made = (await maker.callTool(
    "keys.create",
    { name: keyName(args.harnessId, name), scope: args.scope, spaceIds: [space.id] },
    "workspace",
    undefined,
  )) as { value?: string } | null;
  if (typeof made?.value !== "string") {
    throw new ApiError("internal", "The server didn't return the new key. Update the CLI and try again.");
  }
  const { entry } = connectEntry(recipe, { space: spaceSlug(space.name), url: address, token: made.value });

  const path = expandHome(recipe.file, ctx.env.home);
  await writeConfig(path, applyConnect(await readIfThere(path), recipe, name, entry));
  const changed = [path];
  if (recipe.disableMemory) {
    const memoryPath = expandHome(recipe.disableMemory.file, ctx.env.home);
    await writeConfig(memoryPath, applyDisableMemory(await readIfThere(memoryPath), recipe.disableMemory));
    if (!changed.includes(memoryPath)) changed.push(memoryPath);
  }
  ctx.deps.stdout(
    `Connected ${args.label} to ${space.name} as "${name}" (${args.scope} access).\n` +
      `Changed: ${changed.join(", ")}\n` +
      `Undo it with: turnpanel disconnect ${args.harnessId} --space ${space.id}\n`,
  );
}

/** `turnpanel disconnect <harness>`: removes the entry, and revokes the key made for it when it can be told. */
export async function runDisconnect(ctx: Ctx, harness: string | undefined, rest: string[]): Promise<void> {
  const usage = "turnpanel disconnect <harness> [--space <id|name>] [--url <address>]";
  const args = parseConnectArgs(harness, rest, usage);
  const recipe = args.recipe;
  if (!recipe) {
    ctx.deps.stdout(
      `${args.label} has no recipe, so TurnPanel didn't add anything to it. Remove the space's MCP server in ${args.label} yourself.\n`,
    );
    return;
  }
  const base = await baseClient(ctx, args.url);
  if (!base.token) {
    throw new ApiError(
      "unauthenticated",
      "You're not signed in. Run `turnpanel login`, or set TURNPANEL_TOKEN.",
    );
  }
  const space = await findSpace(base.client, args.space);
  const name = connectEntry(recipe, { space: spaceSlug(space.name), url: "", token: "" }).name;

  const path = expandHome(recipe.file, ctx.env.home);
  const existing = await readIfThere(path);
  const out = removeConnect(existing, recipe, name);
  if (out.removed) await writeConfig(path, out.text);

  let revoked = 0;
  let keyNote = "";
  try {
    const listed = (await base.client.callTool("keys.list", {}, "workspace", undefined)) as {
      items?: { id: string; name: string }[];
    } | null;
    for (const key of (listed?.items ?? []).filter((k) => k.name === keyName(args.harnessId, name))) {
      await base.client.callTool("keys.revoke", { keyId: key.id }, "workspace", undefined);
      revoked++;
    }
  } catch (cause) {
    if (!(cause instanceof ApiError)) throw cause;
    keyNote = `Its key wasn't revoked (${cause.message}). Revoke it with \`turnpanel login\` and \`turnpanel keys revoke\`.\n`;
  }
  ctx.deps.stdout(
    `${out.removed ? `Removed "${name}" from ${path}.` : `"${name}" wasn't in ${path}.`}\n` +
      (revoked > 0 ? `Revoked ${revoked === 1 ? "its key" : `${revoked} keys`}.\n` : "") +
      keyNote,
  );
}
