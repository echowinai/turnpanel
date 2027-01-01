import type { JobEventDraft } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { FakeLauncher } from "../fake-process.js";
import type { HarnessSession, JobLaunch } from "../types.js";
import { PiAdapter } from "./pi-adapter.js";

// The real pi's runtime switch is in pi-adapter.integration.test.ts; this plays pi's side to cover an
// extension too old to have the command (a space whose image wasn't rebuilt).

function piLauncher(commands: { name: string; source: string }[]): FakeLauncher {
  const launcher = new FakeLauncher();
  launcher.prepare = (process) => {
    process.onWrite = (record) => {
      const data =
        record.type === "get_state"
          ? { sessionId: "pi-session-1" }
          : record.type === "get_commands"
            ? { commands }
            : {};
      process.emit({ type: "response", id: record.id, command: record.type, success: true, data });
    };
  };
  return launcher;
}

function launchFor(launcher: FakeLauncher, over: Partial<JobLaunch> = {}): JobLaunch {
  return {
    spaceId: "spc_test",
    jobId: "job_test",
    user: "m-sam",
    workdir: "/work",
    permissionMode: "approve",
    env: {},
    files: [],
    mcp: { url: "http://turnpanel.internal", token: "tp_job_secret" },
    launcher,
    home: "/home/m-sam",
    ...over,
  };
}

const adapter = new PiAdapter({
  command: ["pi"],
  extension: "/opt/turnpanel/pi-extension.ts",
  models: () => [],
});

it("runs background Pi without extensions, tools or a retained native session", async () => {
  const launcher = piLauncher([]);
  const session = await adapter.start(
    launchFor(launcher, {
      backgroundCompletion: true,
      env: { TURNPANEL_TOKEN: "model-only-fixture" },
    }),
  );
  expect(launcher.starts[0]?.argv).toEqual(
    expect.arrayContaining([
      "--no-session",
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-context-files",
    ]),
  );
  expect(launcher.starts[0]?.argv).not.toContain("--session-id");
  expect(launcher.starts[0]?.argv).not.toContain("-e");
  expect(launcher.starts[0]?.env).toMatchObject({ TURNPANEL_TOKEN: "model-only-fixture" });
  expect(launcher.starts[0]?.env.TURNPANEL_URL).toBeUndefined();
  await session.close();
});

describe("pi's permission mode switch", () => {
  it("sends the extension's command as a prompt pi runs at once", async () => {
    const launcher = piLauncher([{ name: "turnpanel-permission-mode", source: "extension" }]);
    const session = await adapter.start(launchFor(launcher));
    expect(await session.setPermissionMode?.("auto")).toBe("now");
    const process = launcher.processes[0];
    expect(process?.written.filter((r) => r.type === "prompt").map((r) => r.message)).toEqual([
      "/turnpanel-permission-mode auto",
    ]);
    await session.close();
  });

  it("starts a new process instead when the loaded extension has no such command", async () => {
    const launcher = piLauncher([{ name: "turnpanel-permission-mode", source: "prompt" }]);
    const session = await adapter.start(launchFor(launcher));
    expect(await session.setPermissionMode?.("auto")).toBe("restart");
    expect(launcher.processes[0]?.written.some((r) => r.type === "prompt")).toBe(false);
    await session.close();
  });

  it("refuses a mode pi doesn't have", async () => {
    const session = await adapter.start(launchFor(piLauncher([])));
    await expect(session.setPermissionMode?.("bypassPermissions")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await session.close();
  });
});

async function asked(session: HarnessSession, count: number): Promise<JobEventDraft[]> {
  const out: JobEventDraft[] = [];
  const iterator = session.events[Symbol.asyncIterator]();
  while (out.length < count) {
    const next = await iterator.next();
    if (next.done) break;
    if (next.value.kind === "question.asked") out.push(next.value);
  }
  return out;
}

describe("another extension's dialogs", () => {
  it("are asked as questions and answered the way pi reads each kind", async () => {
    const launcher = piLauncher([]);
    const session = await adapter.start(launchFor(launcher));
    const process = launcher.processes[0];
    process?.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "confirm",
      title: "Publish?",
      message: "It goes live.",
    });
    process?.emit({
      type: "extension_ui_request",
      id: "ui-2",
      method: "select",
      title: "Which branch?",
      options: ["main", "dev"],
    });
    process?.emit({ type: "extension_ui_request", id: "ui-3", method: "input", title: "Release name?" });
    const [confirm, select, input] = await asked(session, 3);
    expect(confirm?.data).toMatchObject({
      text: "Publish?\n\nIt goes live.",
      choices: ["Yes", "No"],
      allowFreeText: false,
    });
    const id = (e: JobEventDraft | undefined) => (e?.kind === "question.asked" ? e.data.questionId : "");
    await session.respond(id(confirm), { kind: "question", answer: "Yes" });
    await session.respond(id(select), { kind: "question", answer: "dev" });
    await session.declineQuestion?.(id(input));
    expect(process?.written.filter((r) => r.type === "extension_ui_response")).toEqual([
      { type: "extension_ui_response", id: "ui-1", confirmed: true },
      { type: "extension_ui_response", id: "ui-2", value: "dev" },
      { type: "extension_ui_response", id: "ui-3", cancelled: true },
    ]);
    await expect(session.respond(id(select), { kind: "question", answer: "main" })).rejects.toMatchObject({
      code: "not_found",
    });
    await session.close();
  });
});

describe("the space's skills", () => {
  it("are given to pi where they are, so a skill pi saves or edits there is the space's", async () => {
    const launcher = piLauncher([]);
    const session = await adapter.start(launchFor(launcher, { skillsDir: "/space/skills" }));
    const argv = launcher.starts[0]?.argv ?? [];
    expect(argv[argv.indexOf("--skill") + 1]).toBe("/space/skills");
    expect(launcher.links).toEqual([]);
    await session.close();
  });

  it('run by their "/" name, as pi\'s /skill: command', async () => {
    const launcher = piLauncher([
      { name: "skill:build-apps", source: "skill" },
      { name: "review", source: "prompt" },
      { name: "skill:review", source: "skill" },
    ]);
    const session = await adapter.start(launchFor(launcher, { skillsDir: "/space/skills" }));
    for (const text of ["/build-apps make a timer app", "/review", "/missing now", "/build-apps"]) {
      await session.send({ text, attachments: [] }, { turnId: "trn_1", messageId: "msg_1" });
    }
    const process = launcher.processes[0];
    expect(process?.written.filter((r) => r.type === "prompt").map((r) => r.message)).toEqual([
      "/skill:build-apps make a timer app",
      "/review",
      "/missing now",
      "/skill:build-apps",
    ]);
    await session.close();
  });
});

describe("large attachments", () => {
  it("names a large image on disk without reading or inlining it", async () => {
    let reads = 0;
    const adapter = new PiAdapter({
      command: ["pi"],
      extension: "/opt/turnpanel/pi-extension.ts",
      models: () => [],
      readFile: async () => {
        reads++;
        return new Uint8Array();
      },
    });
    const launcher = piLauncher([]);
    const session = await adapter.start(launchFor(launcher));
    await session.send(
      {
        text: "Inspect this dataset image",
        attachments: [
          {
            name: "scan.tiff",
            path: "/space/.jobs/uploads/scan.tiff",
            mime: "image/tiff",
            bytes: 950 * 1024 ** 2,
          },
        ],
      },
      { turnId: "trn_1", messageId: "msg_1" },
    );
    expect(reads).toBe(0);
    expect(launcher.processes[0]?.written.find((r) => r.type === "prompt")?.message).toContain(
      "/space/.jobs/uploads/scan.tiff",
    );
    await session.close();
  });
});

it("scales Pi compaction to small context windows without changing large models", async () => {
  const launcher = piLauncher([]);
  const small = new PiAdapter({
    command: ["pi"],
    extension: "/opt/turnpanel/pi-extension.ts",
    models: () => [
      {
        id: "turnpanel",
        baseUrl: "https://models.example.org/v1",
        api: "openai-completions",
        apiKeyEnv: "TURNPANEL_TOKEN",
        models: [
          { id: "demo/short", contextWindow: 4096 },
          { id: "demo/long", contextWindow: 131072 },
        ],
      },
    ],
  });
  const session = await small.start(launchFor(launcher, { model: "demo/short" }));
  const settings = JSON.parse(
    launcher.files.get("/home/m-sam/.pi-turnpanel/job_test/settings.json")?.text ?? "{}",
  );
  expect(settings.compaction.modelOverrides).toEqual({
    "turnpanel/demo/short": { reserveTokens: 1024, keepRecentTokens: 1024 },
  });
  await session.close();
});
