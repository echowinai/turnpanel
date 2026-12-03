import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { githubCommandEnvironmentSource } from "@turnpanel/config";
import { afterEach, expect, it } from "vitest";
import { gitEnvFor } from "./accounts.js";
import { githubRuntimeDirectory, installGithubRuntime } from "./runtime.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function run(command: string, args: string[], env: Record<string, string>, input = "") {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: "pipe" });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

it("native git and gh fetch tokens added, rotated and removed after their parent starts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "github-runtime-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  let token: string | undefined;
  const requests: { auth: string | undefined; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ auth: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(token ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(token ? { token } : { error: "not connected" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No test server address");
  const { bin, helper } = await installGithubRuntime({
    directory,
    user: "fictional-member",
    lifetime: "job_example",
    launcher: {
      writeFile: async (opts) => {
        const { mkdir } = await import("node:fs/promises");
        const { dirname } = await import("node:path");
        await mkdir(dirname(opts.path), { recursive: true });
        await writeFile(opts.path, opts.bytes, { mode: opts.mode });
      },
    },
  });
  // A stand-in for the installed gh, after TurnPanel's wrapper in PATH.
  await writeFile(
    join(directory, "gh"),
    `#!/usr/bin/env node\n${githubCommandEnvironmentSource()}\nprocess.stdout.write(JSON.stringify({token:environment.GH_TOKEN || environment.GH_ENTERPRISE_TOKEN, args:process.argv.slice(2)}));\n`,
    { mode: 0o700 },
  );
  const env = {
    PATH: `${bin}:${directory}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: directory,
    TURNPANEL_URL: `http://127.0.0.1:${address.port}`,
    TURNPANEL_TOKEN: "fictional-job-token",
    GIT_TERMINAL_PROMPT: "0",
    GH_TOKEN: "stale-parent-token",
    ...gitEnvFor({}, undefined, helper),
  };
  const git = () =>
    run(
      "git",
      ["credential", "fill"],
      env,
      "protocol=https\nhost=github.com\npath=sam-example/private.git\n\n",
    );
  expect((await git()).code).not.toBe(0);
  token = "ghp_fictionalFirstToken0123456789";
  expect((await git()).stdout).toContain(`password=${token}`);
  let gh = await run(join(bin, "gh"), ["pr", "create", "--repo", "sam-example/private"], env);
  expect(gh.code, gh.stderr).toBe(0);
  expect(JSON.parse(gh.stdout)).toEqual({ token, args: ["pr", "create", "--repo", "sam-example/private"] });
  token = "ghp_fictionalRotatedToken0123456789";
  expect((await git()).stdout).toContain(`password=${token}`);
  gh = await run(join(bin, "gh"), ["pr", "create"], env);
  expect(JSON.parse(gh.stdout).token).toBe(token);
  token = undefined;
  expect((await git()).code).not.toBe(0);
  expect((await run(join(bin, "gh"), ["pr", "create"], env)).code).not.toBe(0);
  expect(requests.every((r) => r.auth === "Bearer fictional-job-token")).toBe(true);
  expect(requests[1]?.body).toMatchObject({ host: "github.com", owner: "sam-example" });
  const rejectedAt = requests.length;
  expect((await run(join(bin, "gh"), ["api", "--hostname", "unrelated.example", "user"], env)).code).not.toBe(
    0,
  );
  expect(requests).toHaveLength(rejectedAt);
  token = "ghp_fictionalEnterpriseToken0123456789";
  const enterprise = {
    ...env,
    TURNPANEL_GITHUB_HOST: "git.example.test",
    ...gitEnvFor({}, undefined, helper, "git.example.test"),
  };
  const enterpriseGit = await run(
    "git",
    ["credential", "fill"],
    enterprise,
    "protocol=https\nhost=git.example.test\npath=org/private.git\n\n",
  );
  expect(enterpriseGit.stdout).toContain(`password=${token}`);
  const enterpriseGh = await run(join(bin, "gh"), ["pr", "create", "--repo", "org/private"], enterprise);
  expect(enterpriseGh.code, enterpriseGh.stderr).toBe(0);
  expect(JSON.parse(enterpriseGh.stdout).token).toBe(token);
  const before = requests.length;
  expect((await run(helper, ["get"], env, "protocol=https\nhost=unrelated.example\n\n")).stdout).toBe("");
  expect((await run(helper, ["store"], env)).stdout).toBe("");
  expect(requests).toHaveLength(before);
});

it("uses the private Computer bundle without a PATH install or any authentication for --version", async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "github-bundled-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const binDirectory = join(directory, "node-bin");
  await mkdir(binDirectory);
  await symlink(process.execPath, join(binDirectory, "node"));
  const binary = join(directory, "private bundled gh");
  await writeFile(binary, '#!/usr/bin/env node\nconsole.log("gh version 2.97.0 (fictional)");\n', {
    mode: 0o700,
  });
  const { bin, helper } = await installGithubRuntime({
    directory,
    user: "fictional",
    lifetime: "job_test",
    binary,
    launcher: {
      writeFile: async (o) => {
        await mkdir(dirname(o.path), { recursive: true });
        await writeFile(o.path, o.bytes, { mode: o.mode });
      },
    },
  });
  const env = { PATH: `${bin}:${binDirectory}`, HOME: directory };
  const version = await run(process.execPath, [join(bin, "gh"), "--version"], env);
  expect(version).toMatchObject({ code: 0, stdout: "gh version 2.97.0 (fictional)\n" });
  // An older space keeps git's helper even when the real gh executable is missing.
  const older = await installGithubRuntime({
    directory: join(directory, "older"),
    user: "fictional",
    lifetime: "job_old",
    launcher: {
      writeFile: async (o) => {
        await mkdir(dirname(o.path), { recursive: true });
        await writeFile(o.path, o.bytes, { mode: o.mode });
      },
    },
  });
  const missing = await run(process.execPath, [join(older.bin, "gh"), "auth", "status"], {
    ...env,
    PATH: `${older.bin}:${binDirectory}`,
  });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("Update this space from Settings > Runtime");
  expect(missing.stderr).toContain("Git still works through TurnPanel");
  expect(
    (await run(process.execPath, [helper, "get"], env, "protocol=https\nhost=unrelated.example\n\n")).stdout,
  ).toBe("");
});

it("gives each Linux user of a job its own helpers folder in a VM, so a takeover never writes into the last owner's", () => {
  const before = githubRuntimeDirectory({ key: "job_a", user: "m-sd01" });
  const after = githubRuntimeDirectory({ key: "job_a", user: "m-nk02" });
  expect(before).toBe("/home/m-sd01/.turnpanel/runtime/job_a");
  expect(after).toBe("/home/m-nk02/.turnpanel/runtime/job_a");
  // On the host everything runs as one user, under the space's own folder.
  expect(githubRuntimeDirectory({ key: "job_a", user: "m-nk02", hostDir: "/data/spaces/spc_a" })).toBe(
    join("/data/spaces/spc_a", "runtime", "job_a"),
  );
});
