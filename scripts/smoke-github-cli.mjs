// Runs in a member process against the real gh and TurnPanel's real per-invocation wrapper.
// Only local fixtures are contacted. No GitHub login, real credentials or legal prompts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { join } from "node:path";

const [bin, certificate, key, expectedVersion] = process.argv.slice(2);
const member = process.getuid();
let token = `fictional-member-${member}-first`;
const github = httpsServer({ cert: readFileSync(certificate), key: readFileSync(key) }, async (req, res) => {
  for await (const _chunk of req) {
    /* Drain the GraphQL request. */
  }
  assert.equal(req.headers.authorization, `token ${token}`);
  res.setHeader("content-type", "application/json");
  res.setHeader("x-oauth-scopes", "repo,workflow,read:org,gist");
  res.end(JSON.stringify({ data: { viewer: { login: `member-${member}` } } }));
});
const credentials = httpServer(async (req, res) => {
  assert.equal(req.url, "/api/v1/github/credential");
  assert.equal(req.headers.authorization, `Bearer fictional-job-${member}`);
  let body = "";
  for await (const part of req) body += part;
  assert.equal(JSON.parse(body).host, `localhost:${github.address().port}`);
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ token }));
});
async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}
async function run(args) {
  const child = spawn(join(bin, "gh"), args, {
    env: {
      ...process.env,
      PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
      TURNPANEL_GITHUB_HOST: `localhost:${github.address().port}`,
      TURNPANEL_URL: `http://127.0.0.1:${credentials.address().port}`,
      TURNPANEL_TOKEN: `fictional-job-${member}`,
      SSL_CERT_FILE: certificate,
      GH_HOST: `localhost:${github.address().port}`,
      GH_REPO: "member/example",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "",
    err = "";
  child.stdout.on("data", (bytes) => {
    out += bytes;
  });
  child.stderr.on("data", (bytes) => {
    err += bytes;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(code, 0, err);
  return out;
}
try {
  await listen(github);
  await listen(credentials);
  assert.match(await run(["--version"]), new RegExp(`gh version ${expectedVersion.replaceAll(".", "\\.")} `));
  for (const suffix of ["first", "rotated"]) {
    token = `fictional-member-${member}-${suffix}`;
    const result = JSON.parse(await run(["auth", "status", "--json", "hosts"]));
    const account = result.hosts[`localhost:${github.address().port}`][0];
    assert.equal(account.state, "success", JSON.stringify(result));
    assert.equal(account.login, `member-${member}`);
    assert.equal(account.tokenSource, "GH_ENTERPRISE_TOKEN");
  }
  console.log("PASS: pinned gh version and auth status through live TurnPanel credentials");
} finally {
  await Promise.all([github, credentials].map((server) => new Promise((resolve) => server.close(resolve))));
}
