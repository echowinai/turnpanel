import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "local-voice-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const name of ["platform.sh", "run.sh", "setup.sh", "SHA256SUMS", "readiness.mjs"])
    copyFileSync(join(import.meta.dirname, name), join(cwd, name));
  const file = (name, body = "x") => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), body, { mode: 0o700 });
  };
  const run = (args, env = {}) =>
    spawnSync(args[0], args.slice(1), {
      cwd,
      timeout: 10000,
      encoding: "utf8",
      env: { PATH: `${cwd}:${dirname(process.execPath)}:/usr/bin:/bin`, ...env },
    });
  return { cwd, run, file };
}

test("native platform boundaries", (t) => {
  const { run } = fixture(t);
  for (const [os, arch, version, success] of [
    ["Linux", "x86_64", "glibc 2.28", true],
    ["Linux", "aarch64", "glibc 2.28", true],
    ["Linux", "x86_64", "glibc 2.27", false],
    ["Linux", "aarch64", "musl", false],
    ["Linux", "armv7l", "glibc 2.35", false],
    ["Darwin", "arm64", "14.0", true],
    ["Darwin", "arm64", "13.6", false],
    ["Darwin", "x86_64", "14.0", false],
  ])
    assert.equal(
      run(["sh", "-c", '. ./platform.sh; check_platform "$@"', "sh", os, arch, version]).status === 0,
      success,
    );
});

test("offline and disabled downloads never fetch, corrupt inputs invalidate readiness", (t) => {
  const { run, file, cwd } = fixture(t);
  for (const name of ["npm", "curl", "python", "python3", "uv"])
    file(name, "#!/bin/sh\ntouch called\nexit 9\n");
  file(".runtime/ready");
  file("weights/parakeet-tdt-0.6b-v2-Q8_0.gguf", "broken");
  for (const mode of [[], ["--offline"]])
    assert.match(run(["./setup.sh", ...mode]).stderr, /corrupt weights/);
  for (const name of ["npm_config_offline", "NPM_CONFIG_OFFLINE", "HF_HUB_OFFLINE", "UV_OFFLINE"])
    for (const value of ["1", "true"])
      assert.match(run(["./setup.sh", "--download"], { [name]: value }).stderr, /disabled/);
  for (const mode of [["--offline", "--download"], ["cpu"], ["--trelis"]])
    assert.notEqual(run(["./setup.sh", ...mode]).status, 0);
  assert.equal(existsSync(join(cwd, "called")), false);
  assert.equal(existsSync(join(cwd, ".runtime/ready")), false);
  assert.notEqual(run(["./run.sh", "--check"]).status, 0);
});

test("probe fails closed without marker, native libraries, model data or runtime sources", (t) => {
  const { run, file, cwd } = fixture(t);
  for (const line of readFileSync(join(cwd, "SHA256SUMS"), "utf8").trim().split("\n"))
    file(`weights/${line.split(/\s+/)[1]}`);
  const required = [
    "node_modules/transcribe/libtranscribe.so",
    "node_modules/ort/binding.node",
    "worker.mjs",
    "soprano-text.mjs",
    "package-lock.json",
    "weights/onnx/soprano_decoder.onnx.data",
  ];
  for (const path of required) file(path);
  mkdirSync(join(cwd, ".runtime"));
  symlinkSync(process.execPath, join(cwd, ".runtime/node"));
  const probe = () => run(["./run.sh", "--check"], { PATH: "/usr/bin:/bin" });
  assert.notEqual(probe().status, 0);
  assert.equal(run(["node", "readiness.mjs", "--publish"]).status, 0);
  assert.equal(probe().stdout, "soprano\n");
  for (const path of required) {
    rmSync(join(cwd, path));
    assert.notEqual(probe().status, 0);
    file(path);
  }
});

test("offline install requires a successful warmup and never runs package hooks", (t) => {
  const { run, file, cwd } = fixture(t);
  file("weights/test", "abc");
  file("SHA256SUMS", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  test\n");
  file("weights/unlisted", "preserve");
  file(
    "npm",
    `#!/bin/sh
[ "$*" = "ci --ignore-scripts --include=optional --no-audit --no-fund --no-update-notifier --cache $PWD/.npm-cache --offline" ] || exit 2
mkdir -p node_modules
`,
  );
  file("worker.mjs", 'if(process.env.ORT_DISABLE_TELEMETRY!=="1" || process.env.FAIL)process.exit(1);');
  const installed = run(["./setup.sh"]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(run(["./run.sh", "--check"]).stdout, "soprano\n");
  assert.notEqual(run(["./setup.sh", "--offline"], { FAIL: "1" }).status, 0);
  assert.equal(existsSync(join(cwd, ".runtime/ready")), false);
  assert.equal(readFileSync(join(cwd, "weights/unlisted"), "utf8"), "preserve");
});

test("download mode consults the config gate before invoking npm or curl", (t) => {
  const { run, file, cwd } = fixture(t);
  file("catalogue.mjs", "process.exit(23);");
  for (const name of ["npm", "curl"]) file(name, "#!/bin/sh\ntouch called\nexit 1\n");
  assert.equal(run(["./setup.sh", "--download"]).status, 23);
  assert.equal(existsSync(join(cwd, "called")), false);
});
