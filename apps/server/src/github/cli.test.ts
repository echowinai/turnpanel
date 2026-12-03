import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PersonSecrets } from "../secrets/person-secrets.js";
import { Database } from "../storage/database.js";
import { seedPeople } from "../testing/fakes.js";
import { GithubCli } from "./cli.js";

let directory: string;
let db: Database;
let secrets: PersonSecrets;
const TOKEN = "gho_fictionalInitialToken0123456789";

// A subprocess stand-in using the real CLI's output and credential-file contract. No network or legal prompts.
async function fakeCli(outcome = "approved") {
  const binary = join(directory, `gh-${outcome}`);
  await writeFile(
    binary,
    `#!/usr/bin/env node
const fs = await import('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
if (args[1] === 'token') {
  const state = JSON.parse(fs.readFileSync('hosts.yml','utf8'));
  if (state.refresh !== 'fictional-refresh-state') process.exit(1);
  state.token += '-refreshed';
  fs.writeFileSync('hosts.yml', JSON.stringify(state));
  process.stdout.write(state.token);
}
`,
    { mode: 0o700 },
  );
  return new GithubCli(loadServerConfig({ env: { TURNPANEL_GITHUB_BINARY: binary } }), secrets);
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "github-cli-test-"));
  db = Database.openMemory("cluster");
  seedPeople(db, ["usr_sam", "usr_priya"]);
  secrets = new PersonSecrets(db, Buffer.alloc(32, 4));
});
afterEach(async () => {
  db.close();
  await rm(directory, { recursive: true, force: true });
});

it("refuses sign-in and credential refresh while air-gapped, with no subprocess", async () => {
  const cli = new GithubCli(
    loadServerConfig({ env: { TURNPANEL_AIR_GAP: "on", TURNPANEL_GITHUB_BINARY: "/fictional/missing-gh" } }),
    secrets,
  );
  await expect(cli.refresh("usr_sam", "missing")).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
});

it.each(["remove", "reconnect"])(
  "does not overwrite a %s while the refreshed state is still being read",
  async (action) => {
    const cli = await fakeCli();
    const initial = {
      hosts: JSON.stringify({ token: TOKEN, refresh: "fictional-refresh-state" }),
      config: "git_protocol: https",
    };
    const id = cli.store("usr_sam", 123, initial);
    let entered!: () => void;
    let resume!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const read = cli.read.bind(cli);
    cli.read = async (path) => {
      entered();
      await waiting;
      return read(path);
    };
    const refreshing = cli.refresh("usr_sam", id);
    await reading;
    const replacement = {
      hosts: JSON.stringify({ token: "fictional-reconnected-token", refresh: "new-refresh-state" }),
      config: "git_protocol: https",
    };
    if (action === "remove") cli.remove("usr_sam", id);
    else cli.store("usr_sam", 123, replacement);
    resume();
    await expect(refreshing).rejects.toMatchObject({ code: "conflict" });
    if (action === "remove") expect(secrets.get(id)).toBeUndefined();
    else expect(JSON.parse(secrets.reveal(id))).toEqual(replacement);
  },
);

it("shares and caches the asynchronous CLI availability check", async () => {
  const cli = await fakeCli();
  const checking = cli.available();
  expect(cli.available()).toBe(checking);
  expect(await checking).toBe(true);
  expect(cli.available()).toBe(checking);
});

it("keeps previously connected CLI credentials encrypted and shares concurrent refreshes", async () => {
  const cli = await fakeCli();
  const secretId = cli.store("usr_sam", 123, {
    hosts: JSON.stringify({ token: TOKEN, refresh: "fictional-refresh-state" }),
    config: "git_protocol: https",
  });
  expect(secrets.get(secretId)?.binding).toEqual({ mode: "broker" });
  expect(
    String(
      db.get<{ ciphertext: Uint8Array }>("select ciphertext from person_secrets where id = ?", [secretId])
        ?.ciphertext,
    ),
  ).not.toContain(TOKEN);
  const first = cli.refresh("usr_sam", secretId);
  expect(cli.refresh("usr_sam", secretId)).toBe(first);
  expect(await first).toBe(`${TOKEN}-refreshed`);
  expect(await cli.refresh("usr_sam", secretId)).toBe(`${TOKEN}-refreshed-refreshed`);
  await expect(cli.refresh("usr_priya", secretId)).rejects.toMatchObject({ code: "unauthenticated" });
  cli.remove("usr_sam", secretId);
  await expect(cli.refresh("usr_sam", secretId)).rejects.toMatchObject({ code: "unauthenticated" });
});
