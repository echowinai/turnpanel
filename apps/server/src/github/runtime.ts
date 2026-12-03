import { join } from "node:path";
import { githubCommandEnvironmentSource } from "@turnpanel/config";
import type { ProcessLauncher } from "../harnesses/types.js";

/** Executed in the member's process, never in a model tool. No token is saved to disk. */
export const GITHUB_RUNTIME =
  `#!/usr/bin/env node\nconst bundledGithubBinary = null;\n${githubCommandEnvironmentSource()}\n` +
  String.raw`
(async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const cp = await import('node:child_process');
  const gh = path.basename(process.argv[1]) === 'gh';
  if (!gh && process.argv[2] !== 'get') return;
  let input = '';
  if (!gh) for await (const chunk of process.stdin) input += chunk;
  const fields = Object.fromEntries(input.split('\n').filter(s => s.includes('=')).map(s => [s.slice(0,s.indexOf('=')), s.slice(s.indexOf('=')+1)]));
  const configuredHost = environment.TURNPANEL_GITHUB_HOST || 'github.com';
  const args = process.argv.slice(2);
  const own = fs.realpathSync(path.dirname(process.argv[1]));
  const paths = (environment.PATH || '').split(path.delimiter).filter(p => {
    try { return fs.realpathSync(p) !== own; } catch { return true; }
  });
  const real = (bundledGithubBinary && path.isAbsolute(bundledGithubBinary) ? bundledGithubBinary : undefined) || paths.map(p => path.join(p, 'gh')).find(p => {try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }});
  if (gh && !real) { process.stderr.write('GitHub CLI is missing. Update this space from Settings > Runtime, or ask an admin to update it. Git still works through TurnPanel. On Computer, install GitHub CLI with Homebrew (brew install gh), winget (winget install GitHub.cli), or apt (sudo apt install gh).\n'); process.exitCode = 1; return; }

  if (gh && args.length === 1 && args[0] === '--version') {
    const result = cp.spawnSync(real, args, {env:{...environment, PATH:paths.join(path.delimiter)}, stdio:'inherit', timeout:3000});
    process.exitCode = result.status ?? 1;
    return;
  }

  const hostIndex = args.indexOf('--hostname');
  const explicitHost = hostIndex >= 0 ? args[hostIndex + 1] : args.find(a => a.startsWith('--hostname='))?.slice(11);
  const host = gh ? (explicitHost || environment.GH_HOST || configuredHost) : fields.host;
  if (!gh && (fields.protocol !== 'https' || host !== configuredHost)) return;
  if (host !== configuredHost) throw Error('This GitHub host is not configured in TurnPanel.');
  let repository = !gh ? (fields.path || '').replace(/\.git$/, '') : undefined;
  let owner = !gh ? (fields.username || (fields.path || '').split('/')[0]) : undefined;
  if (gh) {
    const apiIndex = args.indexOf('api');
    const apiUrl = apiIndex >= 0 ? args[apiIndex + 1] : undefined;
    if (apiUrl && /^https?:/.test(apiUrl) && new URL(apiUrl).hostname !== configuredHost) throw Error('Unconfigured API host');
    const index = args.findIndex(a => a === '-R' || a === '--repo');
    let repo = index >= 0 ? args[index + 1] : environment.GH_REPO;
    if (!repo) {
      try { repo = cp.execFileSync('git', ['remote', 'get-url', 'origin'], {encoding:'utf8', stdio:['ignore','pipe','ignore']}).trim(); } catch {}
    }
    if (repo) {
      if (/^https?:/.test(repo) && new URL(repo).hostname !== configuredHost) throw Error('Unconfigured repository host');
      repository = repo.replace(/^https?:\/\/[^/]+\//, '').replace(/^git@[^:]+:/, '').replace(/\.git$/, '');
      if (repository.startsWith(configuredHost + '/')) repository = repository.slice(configuredHost.length + 1);
      owner = repository.split('/')[0];
    }
  }
  const response = await fetch(environment.TURNPANEL_URL.replace(/\/$/, '') + '/api/v1/github/credential', {
    method: 'POST', headers: {authorization: 'Bearer ' + environment.TURNPANEL_TOKEN, 'content-type':'application/json'},
    body: JSON.stringify({host, owner, ...(repository && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository) ? {repository} : {})}),
    signal: AbortSignal.timeout(15000), redirect: 'error'
  });
  if (!response.ok) throw Error('GitHub authentication required. Use Connect GitHub on your TurnPanel profile.');
  const {token} = await response.json();
  if (!gh) {
    process.stdout.write('username=x-access-token\npassword=' + token + '\n\n');
    return;
  }
  const env = {...environment, PATH: paths.join(path.delimiter), GH_HOST: configuredHost, GH_TOKEN: configuredHost === 'github.com' ? token : '', GITHUB_TOKEN: '', GH_ENTERPRISE_TOKEN: configuredHost === 'github.com' ? '' : token, GITHUB_ENTERPRISE_TOKEN: ''};
  const child = cp.spawn(real, process.argv.slice(2), {env, stdio:'inherit'});
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', () => { process.stderr.write('Could not start GitHub CLI.\n'); process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
})().catch(() => { process.stderr.write('GitHub authentication unavailable. Check github_status and use Connect GitHub on your TurnPanel profile.\n'); process.exitCode = 1; });
`;

/**
 * Place guest helpers in the job user's home so the guest file API can reach them.
 * A takeover uses the new owner's home. Local launchers share the space's runtime folder.
 */
export function githubRuntimeDirectory(input: {
  key: string;
  user: string;
  hostDir?: string | undefined;
}): string {
  if (input.hostDir !== undefined) return join(input.hostDir, "runtime", input.key);
  return `/home/${input.user}/.turnpanel/runtime/${input.key}`;
}

/** Installed even before connection, so an already running job can use a newly added token. */
export async function installGithubRuntime(input: {
  launcher: Pick<ProcessLauncher, "writeFile">;
  user: string;
  directory: string;
  lifetime: string;
  /** Bundled executable for Computer and local spaces, never installed into the host system. */
  binary?: string;
}): Promise<{ helper: string; bin: string }> {
  const bin = join(input.directory, "github-bin");
  for (const name of ["gh", "git-credential-turnpanel"]) {
    await input.launcher.writeFile({
      user: input.user,
      path: join(bin, name),
      bytes: Buffer.from(
        GITHUB_RUNTIME.replace(
          "const bundledGithubBinary = null;",
          () => `const bundledGithubBinary = ${JSON.stringify(input.binary ?? null)};`,
        ),
      ),
      mode: 0o700,
      removeWithJob: input.lifetime,
    });
  }
  if (input.binary?.endsWith(".exe")) {
    await input.launcher.writeFile({
      user: input.user,
      path: join(bin, "gh.cmd"),
      bytes: Buffer.from(`@echo off\r\n"${process.execPath}" "%~dp0gh" %*\r\n`),
      mode: 0o700,
      removeWithJob: input.lifetime,
    });
  }
  return { bin, helper: join(bin, "git-credential-turnpanel") };
}
