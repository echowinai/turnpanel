import assert from "node:assert/strict";
import { test } from "node:test";
import { communityBuild, releaseVersion } from "./release-version.mjs";

test("Personal uses the last published Community number regardless of commit", () => {
  const run = communityBuild([
    {
      run_number: 110,
      status: "completed",
      conclusion: "success",
      event: "workflow_dispatch",
      head_branch: "main",
      display_title: "Promote Server Edition beta",
    },
    { id: 900, run_number: 109, status: "in_progress", event: "workflow_dispatch", head_branch: "main" },
    {
      id: 800,
      run_number: 108,
      status: "completed",
      conclusion: "cancelled",
      event: "workflow_dispatch",
      head_branch: "main",
    },
    {
      id: 200,
      run_number: 107,
      head_sha: "different-commit",
      head_branch: "main",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
    },
    {
      id: 100,
      run_number: 106,
      head_branch: "main",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
    },
  ]);
  assert.equal(run.run_number, 107);
  assert.deepEqual(releaseVersion({ refType: "branch", channel: "nightly", runNumber: run.run_number }), {
    version: "0.0.3-nightly.107",
    channel: "nightly",
  });
});

test("a missing successful Community nightly fails instead of inventing a number", () => {
  assert.throws(() => communityBuild([]), /No successfully published/);
  assert.throws(
    () =>
      communityBuild([
        { status: "completed", conclusion: "failure", event: "workflow_dispatch", head_branch: "main" },
      ]),
    /No successfully published/,
  );
});

test("tags retain stable and beta versions; invalid channels and numbers fail", () => {
  assert.deepEqual(releaseVersion({ refType: "tag", refName: "v1.2.3" }), {
    version: "1.2.3",
    channel: "stable",
  });
  assert.deepEqual(releaseVersion({ refType: "tag", refName: "v1.2.3-beta.4" }), {
    version: "1.2.3-beta.4",
    channel: "beta",
  });
  assert.throws(() => releaseVersion({ refType: "tag", refName: "v1.2.3-rc.1" }));
  assert.throws(() => releaseVersion({ refType: "branch", channel: "stable", runNumber: 108 }));
  assert.throws(() => releaseVersion({ refType: "branch", channel: "nightly", runNumber: undefined }));
});

test("Personal beta tags cannot start a desktop build", () => {
  assert.throws(
    () => releaseVersion({ refType: "tag", refName: "v1.2.3-beta.4", edition: "personal" }),
    /Promote a tested Personal nightly/,
  );
});
