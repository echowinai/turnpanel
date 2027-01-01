import { z } from "zod";

/**
 * The harness catalogue (harnesses.md §1, §6, §7, §8): which harnesses TurnPanel can run, how each
 * is installed, checked, signed in to and connected to, as data. Adding an ACP harness is mostly an
 * entry here plus its conformance run. Nothing in this file runs anything: the server's install and
 * login tools, the adapters and `turnpanel connect` read it.
 */

/**
 * What a harness is to TurnPanel: pi has its own adapter; every other harness is driven by the ACP adapter, and
 * `claude-code` and `codex` say which harness-specific readers of models and usage apply (harnesses.md section 1).
 */
export const HARNESS_ADAPTER_KINDS = ["pi", "claude-code", "codex", "acp"] as const;
export type HarnessAdapterKind = (typeof HARNESS_ADAPTER_KINDS)[number];

/** What a harness can do; the UI shows only controls it supports (harnesses.md §3). */
export const harnessCapabilities = z.object({
  steering: z.boolean(),
  modelSwitch: z.boolean(),
  anyModel: z.boolean(),
  approvals: z.boolean(),
  questions: z.boolean(),
  compaction: z.boolean(),
  resume: z.boolean(),
  /** Can continue a session from an earlier user message, or from a copy of it: edit, retry, delete a message, fork (jobs.md §5b). */
  rewind: z.boolean(),
  images: z.boolean(),
  nativeSkills: z.boolean(),
  hooks: z.boolean(),
  /**
   * Whether a running job's permission mode can change (jobs.setPermissionMode): "now" inside the running turn,
   * "next_turn" from the next turn. Absent means only a new job can use another mode.
   */
  permissionSwitch: z.enum(["now", "next_turn"]).optional(),
  /** Can stop one of its background tasks (jobs.stopTask) while the job goes on. Absent means it can't. */
  stopTask: z.boolean().optional(),
});
export type HarnessCapabilitiesInfo = z.infer<typeof harnessCapabilities>;

/**
 * The model id that means "the harness's own default": the harness is started without a model, so it uses the
 * one its account or config chooses.
 */
export const HARNESS_DEFAULT_MODEL = "default";

/** One setting a harness model takes beside its id (harnesses.md section 3, Models). */
export const harnessModelOption = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("select"),
    id: z.string(),
    label: z.string(),
    choices: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean().optional() })),
  }),
  z.object({ kind: z.literal("boolean"), id: z.string(), label: z.string(), default: z.boolean() }),
]);
export type HarnessModelOption = z.infer<typeof harnessModelOption>;

/** One of a harness's own models, as its picker shows it. */
export const harnessModel = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  /** The model the harness starts on when none is chosen. */
  isDefault: z.boolean().optional(),
  /** For the default entry: the model it currently means, when the harness says so ("Opus 5.5"). */
  resolvesTo: z.string().optional(),
  options: z.array(harnessModelOption),
});
export type HarnessModel = z.infer<typeof harnessModel>;

/** Where a harness's model list came from: the harness itself just now, what a running job reported, or TurnPanel's own list. */
export const HARNESS_MODEL_SOURCES = ["harness", "reported", "catalogue", "none"] as const;

/**
 * Where a mode sits on TurnPanel's shared scale, so every harness offers the same choices under the same names
 * (harnesses.md §7, ticket #133): `ask` asks before acting, `edits` changes files without asking, `plan` changes
 * nothing, `auto` lets the harness's own judgement decide what to ask, `always` never asks.
 */
export const PERMISSION_LEVELS = ["ask", "edits", "plan", "auto", "always"] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export const harnessPermissionMode = z.object({
  id: z.string(),
  label: z.string(),
  /** One plain sentence for the picker: what the harness does without asking. */
  description: z.string(),
  /** "high" for a mode that acts without asking: the picker marks it and asks before switching to it. */
  risk: z.enum(["high"]).optional(),
  /** Where the mode sits on the shared scale; what a sub-job on another harness inherits by. */
  level: z.enum(PERMISSION_LEVELS).optional(),
  /**
   * The harness has no native flag for this mode, so TurnPanel answers its permission requests itself with its
   * allow-once option (`all`), or only those that edit or write files (`edits`), and records each one as
   * auto-allowed. The harness itself runs as in its asking mode.
   */
  autoApprove: z.enum(["all", "edits"]).optional(),
});
export type HarnessPermissionMode = z.infer<typeof harnessPermissionMode>;

/**
 * How a harness is put on the space's data disk under `/opt/harnesses/<id>`. Versions are pinned
 * here: nothing updates on its own, and a harness update that breaks its adapter is held back by
 * changing the pin (harnesses.md §9).
 */
export const harnessInstall = z.discriminatedUnion("kind", [
  /** Part of the base image (pi). */
  z.object({ kind: z.literal("builtin") }),
  /** `npm install --prefix /opt/harnesses/<id> <package>@<version>`; the executable is `bin` under node_modules/.bin. */
  z.object({
    kind: z.literal("npm"),
    package: z.string(),
    version: z.string(),
    bin: z.string(),
  }),
  /**
   * A vendor's installer script, run as the installing user with the install folder as its target.
   * `version` is the version the adapter was tested against; the script decides what it installs. It runs
   * with HOME set to the install folder, so everything it writes lands on the space's data disk.
   */
  z.object({
    kind: z.literal("vendor_script"),
    url: z.string().url(),
    version: z.string(),
    /** Path of the executable relative to the install folder (the script's HOME) after the script ran. */
    bin: z.string(),
    /** The script takes the version to install as its first argument, so it installs `version` and not its latest. */
    versionArg: z.boolean().optional(),
  }),
]);
export type HarnessInstall = z.infer<typeof harnessInstall>;

/** How the member's login is started and read (harnesses.md §6). */
export const HARNESS_LOGIN_FLOWS = [
  /** The harness prints a URL and a short code; the person enters the code on the web page. */
  "device_code",
  /** The harness prints a URL; the person signs in there and pastes a code back. */
  "copy_code",
  /** The harness waits for a browser redirect to its own loopback port (only works when the browser is on the node). */
  "local_callback",
  /** The person gives an API key through secrets; there is no browser step. */
  "api_key",
  "none",
] as const;
export type HarnessLoginFlow = (typeof HARNESS_LOGIN_FLOWS)[number];

/** One provider's API key a harness reads from its environment, delivered through the proxy (vm-networking.md §4). */
export const harnessApiKey = z.object({
  /** The provider's name: "Anthropic". */
  label: z.string(),
  /** The variable the harness reads; the job sees a placeholder in it. */
  env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  /** The hosts the real key is sent to. */
  hosts: z.array(z.string()).min(1),
  /** Where the person makes a key. */
  keyUrl: z.string().url(),
});
export type HarnessApiKey = z.infer<typeof harnessApiKey>;

export const harnessLogin = z.object({
  flow: z.enum(HARNESS_LOGIN_FLOWS),
  /** The login command, as arguments after the executable. Empty for flows with no command. */
  argv: z.array(z.string()),
  /** The login command draws a terminal screen and prints nothing without one (Claude Code's setup-token), so it runs on a pty. */
  terminal: z.boolean().optional(),
  /** Prints the person's login state and exits 0 when signed in. Empty when the harness has no such command. */
  statusArgv: z.array(z.string()),
  /** Regular expressions (source text) the server reads the login command's output with. */
  urlPattern: z.string().optional(),
  codePattern: z.string().optional(),
  /** When set, the status command's output must match this for the person to count as signed in; otherwise exit code 0 decides. */
  signedInPattern: z.string().optional(),
  /** Reads the account label (an email, a plan) from the status command's output. */
  accountPattern: z.string().optional(),
  /** Credential files in the member's home, for redaction and for deleting a login. */
  credentialPaths: z.array(z.string()),
  /**
   * How the person's sign-in is kept for every space (harnesses.md §6, "Accounts belong to the person"). `env`: the
   * login command prints a token (matched by `tokenPattern`), which TurnPanel keeps and hands every process of the
   * harness in this variable; nothing is written to the home folder. `file`: the login command writes this file
   * (relative to the person's home); TurnPanel keeps one copy and writes it into the home before each process,
   * reading it back afterwards. Omitted: the sign-in stays in the home folder of the space it was made in.
   */
  credential: z
    .discriminatedUnion("kind", [
      z.object({
        kind: z.literal("env"),
        env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
        tokenPattern: z.string(),
      }),
      z.object({
        kind: z.literal("file"),
        path: z.string().regex(/^[^/~]/),
        /** Where the file is on a host of another platform, when it differs there (Cursor's on a Mac). */
        paths: z
          .object({
            darwin: z
              .string()
              .regex(/^[^/~]/)
              .optional(),
          })
          .optional(),
        /** Environment every process of the harness gets, so it keeps its sign-in in that file (not a keychain). */
        env: z.record(z.string(), z.string()).optional(),
      }),
    ])
    .optional(),
  /** Signs the person out of a sign-in kept in a space's home folder (no `credential`). */
  logoutArgv: z.array(z.string()).optional(),
  /** What the person signs in with, as the sign-in dialog says it: "your Claude account". */
  account: z.string().optional(),
  /**
   * The providers' keys the harness reads, saved as the person's own secret for every space. For `api_key` flows the
   * only way in; for a browser flow the sign-in dialog offers one instead (Codex's `CODEX_API_KEY`).
   */
  apiKeys: z.array(harnessApiKey).optional(),
  /**
   * Extra environment for the login and status commands. `{home}` is the member's home. A harness that runs in a
   * home folder of its own (`acp.isolation`) signs in there too, so its jobs find the sign-in.
   */
  env: z.record(z.string(), z.string()).optional(),
});
export type HarnessLogin = z.infer<typeof harnessLogin>;

/** `turnpanel connect <harness>` writes one marked entry into the harness's own MCP config (harnesses.md §8). */
export const harnessConnectRecipe = z.object({
  /** The config file, `~/` meaning the person's home folder on every platform. */
  file: z.string(),
  format: z.enum(["json", "toml"]),
  /** Where the entry goes: the object (JSON) or table (TOML) that holds the MCP servers. */
  servers: z.array(z.string()),
  /** The entry's name; `{space}` becomes the space's short name so several spaces can be connected. The name is the marker `disconnect` and `doctor` look for. */
  entryName: z.string(),
  /** The entry's fields. `{url}` and `{token}` are replaced by the space's MCP address and the API key. */
  entry: z.record(z.string(), z.unknown()),
  /** The harness's own memory feature, turned off so TurnPanel's memory is the only one (memory-and-skills.md). */
  disableMemory: z
    .object({
      file: z.string(),
      format: z.enum(["json", "toml"]),
      path: z.array(z.string()),
      value: z.unknown(),
    })
    .optional(),
});
export type HarnessConnectRecipe = z.infer<typeof harnessConnectRecipe>;

/**
 * What the generic ACP adapter needs beyond the standard protocol (docs/spikes/acp.md §5):
 * launch config that makes a permission mode real, because an ACP harness's own default may
 * allow everything.
 */
export const acpProfile = z.object({
  /** The command that starts the agent, as arguments after the executable. */
  args: z.array(z.string()),
  /** An `authMethods` id that needs no browser (an API key variable): used when the harness answers "authentication required". Omitted when login happens out of band, because ACP's browser methods can't finish in a VM. */
  authMethodId: z.string().optional(),
  /** Per permission mode: the session mode to select and the launch config that enforces it. */
  modes: z.record(
    z.string(),
    z.object({
      /** An ACP session mode id for `session/set_mode`, when the harness has one for this mode. */
      sessionMode: z.string().optional(),
      /** Arguments before `args`, for this mode only (Cursor's `--force`). */
      args: z.array(z.string()).optional(),
      /** Extra environment. `{jobDir}` is a per-job folder in the member's home, `{home}` the member's home. */
      env: z.record(z.string(), z.string()).optional(),
      /** Files written (as the member) before the harness starts. Same placeholders. */
      files: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
      /**
       * Fields for `_meta` on `session/new` and on every resume (Grok's `autoMode`). A harness that keeps them with
       * the session needs every mode to state all of them, so a resume in another mode turns the old one off.
       */
      sessionMeta: z.record(z.string(), z.unknown()).optional(),
      /** The session allows what the harness still asks in this mode itself, as the mode means it to. */
      allowAll: z.boolean().optional(),
    }),
  ),
  /**
   * Variables that point the harness at its per-job config folder, or at a home folder of its own, so the member's
   * own config can't loosen a mode. Same placeholders as a mode's `env`.
   */
  isolation: z.record(z.string(), z.string()).optional(),
  /**
   * For a harness started with its project config off (it would also run what a repo's config names): the instruction
   * files TurnPanel reads for it instead, in order of preference. In every folder from the root down to the job's,
   * the first that exists goes into the starting instructions.
   */
  projectInstructions: z.array(z.string()).optional(),
  /**
   * Keep the harness's "always allow" options. They are dropped by default: some harnesses write them
   * to the shared project folder, where another person's job would meet them. Set it only for a
   * harness whose "always" is verified to stay in the owner's home or the session.
   */
  keepAllowAlways: z.boolean().default(false),
  /**
   * Ids of the harness's "always" options that it keeps for the session alone, in memory (Codex's "don't ask again for
   * this command in this session"): kept when the others are dropped, since they can't outlive the job.
   */
  sessionAlways: z.array(z.string()).optional(),
  /** A regular expression for the labels of "always" options the harness keeps for its session alone. */
  sessionAlwaysLabel: z.string().optional(),
  /**
   * Where the harness's own "always" for a command would be kept in the shared working folder (dropped), TurnPanel
   * offers one of its own that lasts the job: the session allows that exact command itself from then on.
   */
  jobAlways: z.boolean().optional(),
  /**
   * A person's message that starts with `/` reaches the model as text, never as one of the harness's own commands,
   * for a harness with a command that changes what TurnPanel decides (Grok's `/always-approve`). Only the job's
   * permission mode (jobs.setPermissionMode) may change approvals.
   */
  escapeSlashCommands: z.boolean().optional(),
  /**
   * For a harness that speaks ACP through an adapter package of its own (Claude Code's `claude-agent-acp`, Codex's
   * `codex-acp`): that package, pinned, installed next to the harness in `/opt/harnesses/<id>-acp`, and the variable
   * that points it at the harness's own executable, so the version the catalogue pins is the one that runs.
   */
  wrapper: z
    .object({
      package: z.string(),
      version: z.string(),
      bin: z.string(),
      harnessEnv: z.string(),
    })
    .optional(),
  /**
   * The harness resolves a model id it doesn't list itself (Claude Code's `claude-agent-acp` takes a full model id or
   * an alias), so a model TurnPanel names is passed on rather than refused.
   */
  anyModelId: z.boolean().optional(),
  /**
   * The variable that starts the harness on the job's model (Claude Code's `ANTHROPIC_MODEL`). claude-agent-acp
   * refuses to switch to a model its own list leaves out (Fable 5.2, Opus 4.6), but a session it starts or resumes
   * pinned to one runs it. A switch the running harness refuses then takes a new process (harnesses.md section 3).
   */
  modelEnv: z.string().optional(),
  /**
   * The harness's own skills folder(s), linked to the space's skills (`/space/skills`, including TurnPanel's built-in
   * skills) before it starts (`{home}` is the member's home, `{jobDir}` is the job's isolated config folder).
   */
  skills: z.object({ link: z.string(), links: z.array(z.string()).optional() }).optional(),
  /**
   * TurnPanel's MCP server is named in the launch config (a mode's `env`, with `{mcpUrl}`), not sent with the session,
   * and its token goes only in this variable: Codex reads it from there (`bearer_token_env_var`), so it is in no
   * request or file.
   */
  mcpTokenEnv: z.string().optional(),
  /**
   * TurnPanel's MCP server lists only its core tools to the harness (`?tools=core`, api.md section 6): the proxy tools
   * reach the rest. For a harness whose model refuses a first message once the tool definitions take its budget
   * (Antigravity: "maxMessageTokens must be positive, got 0" in a space with many apps and integrations).
   */
  mcpTools: z.enum(["core"]).optional(),
  /**
   * The harness keeps commands in a sandbox of its own (Codex's, on Linux through user namespaces), which every mode
   * but its "always" one needs: TurnPanel checks the space can run it before starting one (harnesses.md section 7).
   */
  innerSandbox: z.boolean().optional(),
  /**
   * The project's own Claude Code commands (`.claude/commands`), which a harness started with only the person's own
   * settings doesn't read: a message that runs one is sent as its prompt.
   */
  projectCommands: z.boolean().optional(),
  /** The slash command that compacts the conversation, sent as a turn of its own by `jobs.compact`. */
  compactCommand: z.string().optional(),
  /**
   * Claude Code's raw SDK messages (`_claude/sdkMessage`, asked for on `session/new`) for what `claude-agent-acp`
   * gives only to JetBrains' own client: background tasks, the predicted next prompt, and the end of a turn Claude
   * Code started by itself.
   */
  claudeSdkMessages: z.boolean().optional(),
  /**
   * The slash command that reconnects one of the harness's MCP servers, `{server}` for its name (claude-agent-acp's
   * `/mcp reconnect <server>`). When the harness says TurnPanel's server didn't start, the adapter sends it by itself,
   * out of the job's sight, and shows what came of it (harnesses.md section 5c).
   */
  mcpReconnectCommand: z.string().optional(),
  /**
   * The harness takes a message into a running turn as another `session/prompt` (Antigravity, checked against agy
   * 1.5.18): the prompt that was running answers `end_turn` at once and the new one carries on the same work with the
   * message in it, ending when the turn does. The adapter steers this way where the harness doesn't advertise
   * `_session/steering`, and the superseded prompt's answer doesn't end the turn.
   */
  steerByPrompt: z.boolean().optional(),
});
export type AcpProfile = z.infer<typeof acpProfile>;

export const harnessCatalogueEntry = z.object({
  id: z.string(),
  label: z.string(),
  adapter: z.enum(HARNESS_ADAPTER_KINDS),
  install: harnessInstall,
  /** Prints the installed version; `pattern` captures it in group 1. Arguments after the executable. */
  versionCheck: z.object({ argv: z.array(z.string()), pattern: z.string() }),
  login: harnessLogin,
  /**
   * Where the harness keeps its sessions, the jobs' other half: `~/` is the member's home, an absolute path is in the
   * space. A migration leaves them out (space-migration.md §1.2).
   */
  sessionPaths: z.array(z.string()).optional(),
  permissionModes: z.array(harnessPermissionMode).min(1),
  /** The safest interactive mode, which a space uses until its admin chooses another (harnesses.md §7). */
  defaultPermissionMode: z.string(),
  capabilities: harnessCapabilities,
  /**
   * How the ACP adapter drives the harness: every harness but pi has one (Claude Code and Codex through their ACP
   * packages, `wrapper`).
   */
  acp: acpProfile.optional(),
  /** Absent for harnesses that can't be connected from outside (none today). */
  connect: harnessConnectRecipe.optional(),
  /**
   * The vendor's own models, which this harness runs on the person's own sign-in (harnesses.md §1): `name` for the
   * family as people say it, `prefixes` for how its model ids begin. A job is told to use this harness for them
   * rather than Pi through a provider.
   */
  ownModels: z.object({ name: z.string(), prefixes: z.array(z.string()).min(1) }).optional(),
});
export type HarnessCatalogueEntry = z.infer<typeof harnessCatalogueEntry>;

const ANSI_FREE_URL = "https?://[^\\s\\u001b\\u0007]+";

const piEntry: HarnessCatalogueEntry = {
  id: "pi",
  label: "Pi",
  adapter: "pi",
  install: { kind: "builtin" },
  versionCheck: { argv: ["--version"], pattern: "(\\d+\\.\\d+\\.\\d+\\S*)" },
  sessionPaths: ["/space/.pi/sessions"],
  login: { flow: "none", argv: [], statusArgv: [], credentialPaths: [] },
  permissionModes: [
    {
      id: "approve",
      label: "Ask first",
      description: "Asks before running commands and changing files.",
      level: "ask",
    },
    {
      id: "auto",
      label: "Always allow",
      description: "Runs commands and changes files without asking.",
      risk: "high",
      level: "always",
    },
  ],
  defaultPermissionMode: "approve",
  capabilities: {
    steering: true,
    modelSwitch: true,
    anyModel: true,
    approvals: true,
    questions: false,
    compaction: true,
    resume: true,
    rewind: true,
    images: true,
    nativeSkills: true,
    hooks: true,
    permissionSwitch: "now",
  },
  connect: {
    file: "~/.pi/agent/mcp.json",
    format: "json",
    servers: ["mcpServers"],
    entryName: "turnpanel-{space}",
    entry: { url: "{url}", headers: { Authorization: "Bearer {token}" } },
  },
};

/**
 * What `claude-agent-acp` passes to Claude Code for a session: only the person's own user settings and only
 * TurnPanel's MCP server (Claude Code's `--setting-sources user --strict-mcp-config`: a cloned repo's hooks, widened
 * rules and .mcp.json must not load), and bypass offered only to a session started in it.
 */
const claudeSessionMeta = (bypass: boolean): Record<string, unknown> => ({
  claudeCode: {
    options: { settingSources: ["user"], strictMcpConfig: true, allowDangerouslySkipPermissions: bypass },
  },
});

/**
 * What codex-acp gives Codex for a session (`CODEX_CONFIG`, merged into the session's config): TurnPanel's MCP server
 * as the only one, its token in an environment variable, its tools asked about as the mode says (a person's own
 * per-tool rule still asks, and Always allow answers that itself); TurnPanel's memory as the one memory; and the
 * multiple-choice questions Codex otherwise refuses outside plan mode.
 */
const codexConfig = (toolsApproval: "prompt" | "auto" | "approve"): string =>
  JSON.stringify({
    mcp_servers: {
      turnpanel: {
        url: "{mcpUrl}",
        bearer_token_env_var: "TURNPANEL_MCP_TOKEN",
        default_tools_approval_mode: toolsApproval,
      },
    },
    features: { memories: false, default_mode_request_user_input: true },
    suppress_unstable_features_warning: true,
  });

const claudeCodeEntry: HarnessCatalogueEntry = {
  id: "claude-code",
  ownModels: { name: "Claude", prefixes: ["claude"] },
  label: "Claude Code",
  adapter: "claude-code",
  install: { kind: "npm", package: "@anthropic-ai/claude-code", version: "2.1.333", bin: "claude" },
  versionCheck: { argv: ["--version"], pattern: "(\\d+\\.\\d+\\.\\d+)" },
  sessionPaths: ["~/.claude/projects"],
  login: {
    // `setup-token` prints a link, takes the code the page shows back, and prints a long-lived subscription token.
    // TurnPanel keeps the token and hands it to every Claude Code process as CLAUDE_CODE_OAUTH_TOKEN, so nothing
    // about the sign-in is in the home folder or a keychain.
    flow: "copy_code",
    argv: ["setup-token"],
    terminal: true,
    statusArgv: [],
    urlPattern: ANSI_FREE_URL,
    credentialPaths: [],
    credential: {
      kind: "env",
      env: "CLAUDE_CODE_OAUTH_TOKEN",
      tokenPattern: "sk-ant-[A-Za-z0-9_-]+",
    },
    account: "your Claude account",
  },
  permissionModes: [
    {
      id: "default",
      label: "Ask first",
      description: "Asks before running commands and changing files.",
      level: "ask",
    },
    {
      id: "acceptEdits",
      label: "Allow edits",
      description: "Changes files without asking; still asks before commands.",
      level: "edits",
    },
    {
      id: "plan",
      label: "Plan only",
      description: "Reads and plans; changes nothing until the plan is approved.",
      level: "plan",
    },
    {
      id: "bypassPermissions",
      label: "Always allow",
      description: "Runs everything without asking. Use it only where the job can't do harm.",
      risk: "high",
      level: "always",
    },
  ],
  defaultPermissionMode: "default",
  capabilities: {
    steering: true,
    modelSwitch: true,
    anyModel: false,
    approvals: true,
    questions: true,
    compaction: true,
    resume: true,
    rewind: false,
    images: true,
    nativeSkills: true,
    hooks: true,
    permissionSwitch: "now",
    stopTask: true,
  },
  acp: {
    args: [],
    wrapper: {
      package: "@agentclientprotocol/claude-agent-acp",
      version: "0.113.0",
      bin: "claude-agent-acp",
      harnessEnv: "CLAUDE_CODE_EXECUTABLE",
    },
    // Claude Code's own network calls a space doesn't want (updates, telemetry, error reports), and its own memory:
    // TurnPanel's memory is the one memory (memory-and-skills.md).
    isolation: {
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    },
    // Only the person's own user settings load, so TurnPanel reads the project's instruction files itself.
    projectInstructions: ["CLAUDE.md", "AGENTS.md"],
    modes: {
      default: { sessionMode: "default", sessionMeta: claudeSessionMeta(false) },
      acceptEdits: { sessionMode: "acceptEdits", sessionMeta: claudeSessionMeta(false) },
      plan: { sessionMode: "plan", sessionMeta: claudeSessionMeta(false) },
      bypassPermissions: { sessionMode: "bypassPermissions", sessionMeta: claudeSessionMeta(true) },
    },
    // Claude Code's "always" for a command goes to the project's .claude/settings.local.json, in the shared working
    // folder: dropped, and TurnPanel's own for the job offered instead. One it keeps for the session stays.
    keepAllowAlways: false,
    sessionAlwaysLabel: "\\b(during|for) this session\\b",
    jobAlways: true,
    anyModelId: true,
    modelEnv: "ANTHROPIC_MODEL",
    skills: { link: "{home}/.claude/skills" },
    compactCommand: "/compact",
    projectCommands: true,
    claudeSdkMessages: true,
    mcpReconnectCommand: "/mcp reconnect {server}",
  },
  connect: {
    file: "~/.claude.json",
    format: "json",
    servers: ["mcpServers"],
    entryName: "turnpanel-{space}",
    entry: { type: "http", url: "{url}", headers: { Authorization: "Bearer {token}" } },
    disableMemory: {
      file: "~/.claude/settings.json",
      format: "json",
      path: ["autoMemoryEnabled"],
      value: false,
    },
  },
};

const codexEntry: HarnessCatalogueEntry = {
  id: "codex",
  ownModels: { name: "GPT", prefixes: ["gpt", "codex"] },
  label: "Codex",
  adapter: "codex",
  install: { kind: "npm", package: "@openai/codex", version: "0.172.0", bin: "codex" },
  versionCheck: { argv: ["--version"], pattern: "(\\d+\\.\\d+\\.\\d+)" },
  sessionPaths: ["~/.codex/sessions"],
  login: {
    flow: "device_code",
    argv: ["login", "--device-auth"],
    statusArgv: ["login", "status"],
    urlPattern: ANSI_FREE_URL,
    codePattern: "\\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\\b",
    accountPattern: "Logged in using (.+)",
    credentialPaths: ["~/.codex/auth.json"],
    credential: { kind: "file", path: ".codex/auth.json" },
    account: "your ChatGPT account",
    apiKeys: [
      {
        label: "OpenAI",
        env: "CODEX_API_KEY",
        hosts: ["api.openai.com"],
        keyUrl: "https://platform.openai.com/api-keys",
      },
    ],
  },
  permissionModes: [
    {
      id: "untrusted",
      label: "Ask first",
      description: "Reads without asking; asks before it changes files or uses the network.",
      level: "ask",
    },
    {
      id: "on-request",
      label: "Ask when unsure",
      description: "Runs commands it judges safe and asks about the rest.",
      level: "auto",
    },
    {
      id: "never",
      label: "Always allow",
      description: "Runs everything without asking. Use it only where the job can't do harm.",
      risk: "high",
      level: "always",
    },
  ],
  defaultPermissionMode: "untrusted",
  capabilities: {
    steering: true,
    modelSwitch: true,
    anyModel: false,
    approvals: true,
    questions: true,
    compaction: true,
    resume: true,
    rewind: false,
    images: true,
    nativeSkills: true,
    hooks: true,
    permissionSwitch: "next_turn",
  },
  acp: {
    args: [],
    wrapper: {
      package: "@agentclientprotocol/codex-acp",
      version: "2.12.1",
      bin: "codex-acp",
      harnessEnv: "CODEX_PATH",
    },
    // An API key the person saved is used when Codex asks; a browser sign-in can't finish in a VM.
    authMethodId: "api-key",
    isolation: { NO_BROWSER: "1" },
    // codex-acp's modes pair an approval policy with a sandbox: read-only asks before it changes anything (a command
    // that would write fails in the sandbox until Codex asks to run it outside), workspace-write asks before
    // anything outside the working folder, full access asks nothing. The rest of each is Codex's own config for the
    // session (`CODEX_CONFIG`, which replaces the person's MCP servers with TurnPanel's).
    modes: {
      untrusted: { sessionMode: "read-only", env: { CODEX_CONFIG: codexConfig("prompt") } },
      "on-request": { sessionMode: "workspace-write", env: { CODEX_CONFIG: codexConfig("auto") } },
      // A person's own per-tool rule may still ask; the session answers it (ticket #158).
      never: {
        sessionMode: "agent-full-access",
        env: { CODEX_CONFIG: codexConfig("approve") },
        allowAll: true,
      },
    },
    mcpTokenEnv: "TURNPANEL_MCP_TOKEN",
    innerSandbox: true,
    // Its "always" for commands is a rule in the person's ~/.codex/rules (kept out); "for this session" stays in memory.
    keepAllowAlways: false,
    sessionAlways: ["allow_for_session", "allow_session", "allow_permissions_session"],
    skills: { link: "{home}/.codex/skills/space" },
    compactCommand: "/compact",
  },
  connect: {
    file: "~/.codex/config.toml",
    format: "toml",
    servers: ["mcp_servers"],
    entryName: "turnpanel-{space}",
    entry: { url: "{url}", http_headers: { Authorization: "Bearer {token}" } },
    disableMemory: {
      file: "~/.codex/config.toml",
      format: "toml",
      path: ["features", "memories"],
      value: false,
    },
  },
};

/**
 * OpenCode's launch config for one permission mode. It goes in `OPENCODE_CONFIG_CONTENT`, which overrides the person's
 * own config. An agent's own rules beat the top-level ones, so the rules are stated for both agents and the agent is
 * named: without that, a config with `agent.build.permission.bash: allow` ran commands unasked in Ask first (OpenCode
 * 1.19.4). Sharing a session to OpenCode's site is off.
 */
const openCodeConfig = (edit: string, bash: string, webfetch: string): string => {
  const permission = { edit, bash, webfetch };
  return JSON.stringify({
    share: "disabled",
    default_agent: "build",
    permission,
    agent: { build: { permission }, plan: { permission } },
  });
};

const openCodeEntry: HarnessCatalogueEntry = {
  id: "opencode",
  label: "OpenCode",
  adapter: "acp",
  install: { kind: "npm", package: "opencode-ai", version: "1.19.6", bin: "opencode" },
  versionCheck: { argv: ["--version"], pattern: "(\\d+\\.\\d+\\.\\d+)" },
  sessionPaths: ["~/.local/share/opencode/storage"],
  login: {
    // OpenCode keeps this sign-in in its session database, beside the sessions, so it stays in the space's home folder
    // (no `credential`). A provider's API key is offered beside it (harnesses.md §6, "API-key harness access").
    flow: "device_code",
    argv: ["console", "login"],
    // Exits 0 either way: it lists the account's organizations, or says "No accounts found".
    statusArgv: ["console", "orgs"],
    urlPattern: ANSI_FREE_URL,
    codePattern: "Enter code:\\s+(\\S+)",
    signedInPattern: "[\\w.+-]+@[\\w.-]+\\.\\w+",
    accountPattern: "([\\w.+-]+@[\\w.-]+\\.\\w+)",
    credentialPaths: ["~/.local/share/opencode/auth.json"],
    logoutArgv: ["console", "logout"],
    account: "your OpenCode account",
    apiKeys: [
      {
        label: "OpenCode",
        env: "OPENCODE_API_KEY",
        hosts: ["opencode.ai"],
        keyUrl: "https://opencode.ai/auth",
      },
      {
        label: "Anthropic",
        env: "ANTHROPIC_API_KEY",
        hosts: ["api.anthropic.com"],
        keyUrl: "https://console.anthropic.com/settings/keys",
      },
      {
        label: "OpenAI",
        env: "OPENAI_API_KEY",
        hosts: ["api.openai.com"],
        keyUrl: "https://platform.openai.com/api-keys",
      },
      {
        label: "OpenRouter",
        env: "OPENROUTER_API_KEY",
        hosts: ["openrouter.ai"],
        keyUrl: "https://openrouter.ai/settings/keys",
      },
    ],
  },
  permissionModes: [
    {
      id: "ask",
      label: "Ask first",
      description: "Asks before running commands, changing files and fetching pages.",
      level: "ask",
    },
    {
      id: "accept-edits",
      label: "Allow edits",
      description: "Changes files without asking; still asks before commands and fetching pages.",
      level: "edits",
    },
    { id: "plan", label: "Plan only", description: "Reads and plans; changes nothing.", level: "plan" },
    {
      id: "auto",
      label: "Always allow",
      description: "Runs everything without asking. Use it only where the job can't do harm.",
      risk: "high",
      level: "always",
    },
  ],
  defaultPermissionMode: "ask",
  capabilities: {
    steering: false,
    modelSwitch: true,
    anyModel: false,
    approvals: true,
    questions: false,
    compaction: false,
    resume: true,
    rewind: false,
    images: true,
    nativeSkills: true,
    hooks: false,
    permissionSwitch: "next_turn",
  },
  acp: {
    args: ["acp"],
    // A repo's config would loosen a mode and run its own MCP commands and plugins as OpenCode starts, so it stays
    // out, as for Claude Code. That also stops OpenCode reading AGENTS.md, so TurnPanel reads it (`projectInstructions`).
    isolation: { OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" },
    projectInstructions: ["AGENTS.md", "CLAUDE.md"],
    // OpenCode's default allows edits and commands with no prompt, so "ask" has to be made real.
    modes: {
      ask: { env: { OPENCODE_CONFIG_CONTENT: openCodeConfig("ask", "ask", "ask") } },
      "accept-edits": { env: { OPENCODE_CONFIG_CONTENT: openCodeConfig("allow", "ask", "ask") } },
      plan: { sessionMode: "plan", env: { OPENCODE_CONFIG_CONTENT: openCodeConfig("deny", "ask", "ask") } },
      auto: {
        sessionMode: "build",
        env: { OPENCODE_CONFIG_CONTENT: openCodeConfig("allow", "allow", "allow") },
      },
    },
    skills: { link: "{home}/.config/opencode/skills" },
    keepAllowAlways: false,
  },
  connect: {
    file: "~/.config/opencode/opencode.json",
    format: "json",
    servers: ["mcp"],
    entryName: "turnpanel-{space}",
    entry: { type: "remote", url: "{url}", enabled: true, headers: { Authorization: "Bearer {token}" } },
  },
};

const cursorEntry: HarnessCatalogueEntry = {
  id: "cursor",
  label: "Cursor",
  adapter: "acp",
  install: {
    kind: "vendor_script",
    url: "https://cursor.com/install",
    version: "2026.12.01-2cce722",
    bin: ".local/bin/cursor-agent",
  },
  versionCheck: { argv: ["--version"], pattern: "(\\d{4}\\.\\d{2}\\.\\d{2}\\S*)" },
  sessionPaths: ["~/.cursor/chats"],
  login: {
    flow: "device_code",
    argv: ["login"],
    statusArgv: ["status"],
    urlPattern: ANSI_FREE_URL,
    signedInPattern: "(?<!not )logged in",
    accountPattern: "([\\w.+-]+@[\\w.-]+)",
    credentialPaths: ["~/.cursor/auth.json", "~/.config/cursor/auth.json"],
    // Kept for every space: with its file store Cursor keeps its sign-in in auth.json, under ~/.config/cursor on
    // Linux and ~/.cursor on a Mac, instead of the Mac's keychain.
    credential: {
      kind: "file",
      path: ".config/cursor/auth.json",
      paths: { darwin: ".cursor/auth.json" },
      env: { AGENT_CLI_CREDENTIAL_STORE: "file" },
    },
    logoutArgv: ["logout"],
    account: "your Cursor account",
  },
  permissionModes: [
    {
      id: "ask",
      label: "Ask first",
      description: "Asks before running commands and changing files.",
      level: "ask",
    },
    {
      id: "accept-edits",
      label: "Allow edits",
      description: "Changes files without asking; still asks before commands.",
      level: "edits",
      autoApprove: "edits",
    },
    { id: "plan", label: "Plan only", description: "Reads and plans; changes nothing.", level: "plan" },
    {
      id: "auto",
      label: "Always allow",
      description: "Runs everything without asking. Use it only where the job can't do harm.",
      risk: "high",
      level: "always",
    },
  ],
  defaultPermissionMode: "ask",
  capabilities: {
    steering: false,
    modelSwitch: true,
    anyModel: false,
    approvals: true,
    questions: true,
    compaction: false,
    resume: true,
    rewind: false,
    images: true,
    nativeSkills: true,
    hooks: false,
    permissionSwitch: "now",
  },
  acp: {
    args: ["acp"],
    // The person's global approval mode could be unrestricted, so each job gets its own config folder.
    isolation: { CURSOR_CONFIG_DIR: "{jobDir}/config", CURSOR_DATA_DIR: "{jobDir}/data" },
    skills: { link: "{home}/.cursor/skills", links: ["{home}/.cursor/skills", "{jobDir}/config/skills"] },
    modes: {
      ask: {
        sessionMode: "agent",
        files: [
          {
            path: "{jobDir}/config/cli-config.json",
            content: '{"version":1,"permissions":{"allow":[],"deny":[]}}',
          },
        ],
      },
      // Runs as Ask first; TurnPanel allows its edit and write requests itself (`autoApprove`).
      "accept-edits": {
        sessionMode: "agent",
        files: [
          {
            path: "{jobDir}/config/cli-config.json",
            content: '{"version":1,"permissions":{"allow":[],"deny":[]}}',
          },
        ],
      },
      plan: {
        sessionMode: "plan",
        files: [
          {
            path: "{jobDir}/config/cli-config.json",
            content: '{"version":1,"permissions":{"allow":[],"deny":[]}}',
          },
        ],
      },
      // `--force` is Cursor's Run Everything: it approves every call itself and sends no permission requests.
      auto: {
        sessionMode: "agent",
        args: ["--force"],
        files: [
          {
            path: "{jobDir}/config/cli-config.json",
            content: '{"version":1,"permissions":{"allow":[],"deny":[]}}',
          },
        ],
      },
    },
    // Cursor keeps "Allow always" in its config folder's permissions.allow (`Shell(cmd)`, `Mcp(server:tool)`,
    // `Write(path)`), and each job has its own config folder (`isolation`), so it lasts for this job only.
    keepAllowAlways: true,
  },
  connect: {
    file: "~/.cursor/mcp.json",
    format: "json",
    servers: ["mcpServers"],
    entryName: "turnpanel-{space}",
    entry: { url: "{url}", headers: { Authorization: "Bearer {token}" } },
  },
};

/**
 * Grok's own settings, written before every Grok process into its home folder of its own. Grok reads the
 * permission rules in `~/.claude/settings.json` and the MCP servers in `~/.claude.json` and `~/.cursor/mcp.json`,
 * so it runs with HOME set to that folder, where none of them are, and the commands it runs get the member's
 * real home back. Its updater is off, so the catalogue's pin is the version that runs.
 */
const GROK_HOME_DIR = "{home}/.grok-turnpanel";
const GROK_CONFIG = `# Written by TurnPanel before each Grok job; changes here are replaced.
[cli]
auto_update = false

[features]
telemetry = false

[ui]
remember_tool_approvals = false

[compat.claude]
mcps = false
hooks = false

[compat.cursor]
mcps = false
hooks = false

[shell_environment_policy]
set = { HOME = '{home}' }
`;
const GROK_FILES = [{ path: `${GROK_HOME_DIR}/.grok/config.toml`, content: GROK_CONFIG }];
const GROK_QUIET = { GROK_DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" };

const grokEntry: HarnessCatalogueEntry = {
  id: "grok",
  ownModels: { name: "Grok", prefixes: ["grok"] },
  label: "Grok Build",
  adapter: "acp",
  install: {
    kind: "vendor_script",
    url: "https://x.ai/cli/install.sh",
    version: "1.0.97",
    bin: ".grok/bin/grok",
    versionArg: true,
  },
  versionCheck: { argv: ["--version"], pattern: "grok (\\d+\\.\\d+\\.\\d+\\S*)" },
  sessionPaths: ["~/.grok-turnpanel/.grok/sessions"],
  login: {
    flow: "device_code",
    argv: ["login", "--device-auth"],
    // `grok models` exits 0 either way and says which.
    statusArgv: ["models"],
    urlPattern: ANSI_FREE_URL,
    codePattern: "Confirm this code in your browser:\\s+([A-Z0-9]{4}-[A-Z0-9]{4})",
    signedInPattern: "You are logged in",
    credentialPaths: ["~/.grok-turnpanel/.grok/auth.json"],
    credential: { kind: "file", path: ".grok-turnpanel/.grok/auth.json" },
    account: "your Grok account",
    env: { HOME: GROK_HOME_DIR, ...GROK_QUIET },
  },
  permissionModes: [
    {
      id: "ask",
      label: "Ask first",
      description: "Asks before running commands and changing files.",
      level: "ask",
    },
    {
      id: "accept-edits",
      label: "Allow edits",
      description: "Changes files without asking; still asks before commands.",
      level: "edits",
      autoApprove: "edits",
    },
    {
      id: "auto",
      label: "Auto",
      description: "Runs what Grok's own safety check allows and asks about the rest.",
      level: "auto",
    },
    {
      id: "always",
      label: "Always allow",
      description:
        "Runs commands, changes files and uses tools without asking; TurnPanel allows each request. Use it only where the job can't do harm.",
      risk: "high",
      level: "always",
      autoApprove: "all",
    },
  ],
  defaultPermissionMode: "ask",
  capabilities: {
    steering: false,
    modelSwitch: true,
    anyModel: false,
    approvals: true,
    questions: false,
    compaction: false,
    resume: true,
    rewind: false,
    images: true,
    nativeSkills: true,
    hooks: false,
    permissionSwitch: "next_turn",
  },
  acp: {
    // `--no-leader`: one Grok process per job, never a shared one that outlives it.
    args: ["agent", "--no-leader", "stdio"],
    // Memory, `/goal`, background workflows and server-sent experiments are off: TurnPanel's memory is the only one,
    // work runs inside a turn, and nothing changes Grok's settings under the pin.
    isolation: {
      HOME: GROK_HOME_DIR,
      GROK_MEMORY: "0",
      GROK_GOAL: "0",
      GROK_WORKFLOWS: "0",
      GROK_DISABLE_EXPERIMENTS: "1",
      ...GROK_QUIET,
    },
    skills: { link: `${GROK_HOME_DIR}/.grok/skills` },
    // Grok has no ACP session modes and ignores plan mode in `grok agent`. It keeps these with the session, so each
    // mode states both. Its always-approve (`yoloMode`) isn't used: turning it off again on a resume is unverified.
    // Allow edits and Always allow run as Ask first, and TurnPanel allows the requests itself (`autoApprove`), so a
    // switch between them holds inside the session.
    modes: {
      ask: { files: GROK_FILES, sessionMeta: { autoMode: false, yoloMode: false } },
      "accept-edits": { files: GROK_FILES, sessionMeta: { autoMode: false, yoloMode: false } },
      auto: { files: GROK_FILES, sessionMeta: { autoMode: true, yoloMode: false } },
      always: { files: GROK_FILES, sessionMeta: { autoMode: false, yoloMode: false } },
    },
    // Grok's "always" allows every shell command from then on.
    keepAllowAlways: false,
    // A message starting `/always-approve on` would turn approvals off inside Grok, even after a leading space.
    escapeSlashCommands: true,
  },
  connect: {
    file: "~/.grok/config.toml",
    format: "toml",
    servers: ["mcp_servers"],
    entryName: "turnpanel-{space}",
    entry: { url: "{url}", headers: { Authorization: "Bearer {token}" } },
  },
};

/**
 * Antigravity keeps its sign-in, sessions and settings in a Gemini folder of its own (`--gemini-dir`, resolved under
 * HOME), never the person's `~/.gemini`, whose settings hold their own `permissions.allow` rules. HOME stays the
 * person's, so the commands it runs see their real home. Checked against agy 1.5.0.
 */
const ANTIGRAVITY_DIR = ".antigravity-turnpanel";
const ANTIGRAVITY_FLAGS = ["--disable-telemetry", "--gemini-dir", ANTIGRAVITY_DIR];
const ANTIGRAVITY_FILES = [
  {
    path: `{home}/${ANTIGRAVITY_DIR}/antigravity-cli/settings.json`,
    content: '{"permissions":{"allow":[],"deny":[]}}',
  },
];

const antigravityEntry: HarnessCatalogueEntry = {
  id: "antigravity",
  ownModels: { name: "Gemini", prefixes: ["gemini"] },
  label: "Antigravity",
  adapter: "acp",
  // The script takes no version and installs its latest into $HOME/.local/bin.
  install: {
    kind: "vendor_script",
    url: "https://antigravity.google/cli/install.sh",
    version: "1.5.20",
    bin: ".local/bin/agy",
  },
  versionCheck: { argv: ["--version"], pattern: "^(\\d+\\.\\d+\\.\\d+\\S*)" },
  sessionPaths: [`~/${ANTIGRAVITY_DIR}/antigravity-cli/conversations`],
  login: {
    // Prints a Google link and reads the pasted code (or the page's whole address) from stdin.
    flow: "copy_code",
    argv: ["acp", "--login", ...ANTIGRAVITY_FLAGS],
    // `agy models` doesn't take `--gemini-dir`, so the kept file is the signed-in check.
    statusArgv: [],
    urlPattern: "https://accounts\\.google\\.com/\\S+",
    credentialPaths: [`~/${ANTIGRAVITY_DIR}/antigravity-cli/antigravity-oauth-token`],
    credential: {
      kind: "file",
      path: `${ANTIGRAVITY_DIR}/antigravity-cli/antigravity-oauth-token`,
      // agy keeps the sign-in in the system keyring unless it sees an SSH session or has no D-Bus (a VM), so on a
      // Mac host too it uses the file.
      env: { SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0" },
    },
    account: "your Google account",
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
  },
  permissionModes: [
    {
      id: "ask",
      label: "Ask first",
      description: "Asks before running commands and changing files.",
      level: "ask",
    },
    {
      id: "accept-edits",
      label: "Allow edits",
      description: "Changes files in the workspace without asking; asks before running commands.",
      level: "edits",
    },
    {
      id: "always",
      label: "Always allow",
      description:
        "Runs commands and changes files without asking; TurnPanel allows each request. Use it only where the job can't do harm.",
      risk: "high",
      level: "always",
      autoApprove: "all",
    },
  ],
  defaultPermissionMode: "ask",
  capabilities: {
    steering: true,
    modelSwitch: true,
    anyModel: false,
    approvals: true,
    questions: false,
    compaction: false,
    resume: true,
    rewind: false,
    images: true,
    nativeSkills: true,
    hooks: false,
    permissionSwitch: "now",
  },
  acp: {
    args: ["acp", ...ANTIGRAVITY_FLAGS],
    isolation: { AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
    skills: {
      link: `{home}/${ANTIGRAVITY_DIR}/antigravity-cli/skills`,
      links: [`{home}/${ANTIGRAVITY_DIR}/antigravity-cli/skills`, `{home}/${ANTIGRAVITY_DIR}/skills`],
    },
    // agy's `plan` still runs commands and writes files once allowed, so it isn't offered as a plan-only mode, and
    // `--dangerously-skip-permissions` isn't used until a job leaving it is shown to ask again: Always allow runs
    // as Ask first and TurnPanel allows each request itself (`autoApprove`).
    modes: {
      ask: { sessionMode: "default", files: ANTIGRAVITY_FILES },
      "accept-edits": { sessionMode: "accept-edits", files: ANTIGRAVITY_FILES },
      always: { sessionMode: "default", files: ANTIGRAVITY_FILES },
    },
    // agy offers only allow-once and reject-once.
    keepAllowAlways: false,
    // `/schedule`, `/teamwork` and `/boost` start work that outlives the job's turn.
    escapeSlashCommands: true,
    steerByPrompt: true,
    // agy gives the first message only what its budget leaves after the tool definitions: a space's full list (apps,
    // integrations) left it 0 and every turn failed, even "hi".
    mcpTools: "core",
  },
  // The person's own agy, in their own `~/.gemini`: what `agy mcp add` writes for an http server.
  connect: {
    file: "~/.gemini/config/mcp_config.json",
    format: "json",
    servers: ["mcpServers"],
    entryName: "turnpanel-{space}",
    entry: { serverUrl: "{url}", headers: { Authorization: "Bearer {token}" } },
  },
};

/** Every harness TurnPanel can run, pi first. */
export const HARNESS_CATALOGUE: readonly HarnessCatalogueEntry[] = [
  piEntry,
  claudeCodeEntry,
  codexEntry,
  openCodeEntry,
  cursorEntry,
  grokEntry,
  antigravityEntry,
];

/**
 * The harness whose vendor makes this model (its `ownModels`), read from the model id's last part, so
 * `openrouter/x-ai/grok-4.7` and `grok-4.7` are both Grok Build's.
 */
export function ownHarnessOf(model: string): HarnessCatalogueEntry | undefined {
  const name = model.toLowerCase().split("/").pop() ?? "";
  return HARNESS_CATALOGUE.find((h) => h.ownModels?.prefixes.some((p) => name.startsWith(p)));
}

export function findHarness(id: string): HarnessCatalogueEntry | undefined {
  return HARNESS_CATALOGUE.find((h) => h.id === id);
}

/**
 * Whether a person's sign-in to a harness counts in every space (`person`: TurnPanel keeps it, or it is an API key
 * saved for every space, or there is none) or only in the space it was made in (`space`), harnesses.md §6.
 */
export type HarnessAccountScope = "person" | "space";

export function accountScopeOf(entry: Pick<HarnessCatalogueEntry, "login">): HarnessAccountScope {
  const { login } = entry;
  return login.credential || login.flow === "api_key" || login.flow === "none" ? "person" : "space";
}

/** The pinned version of an installable harness, or undefined for the built-in one. */
export function pinnedVersion(entry: HarnessCatalogueEntry): string | undefined {
  return entry.install.kind === "builtin" ? undefined : entry.install.version;
}

/**
 * Whether installing gives exactly the pinned version. A vendor's script that isn't given the version installs its
 * own latest, so its `version` is the oldest one the adapter was tested with (see `behindPin`).
 */
export function installsPinnedVersion(entry: HarnessCatalogueEntry): boolean {
  return (
    entry.install.kind === "npm" ||
    (entry.install.kind === "vendor_script" && entry.install.versionArg === true)
  );
}

/**
 * Whether a space may install the harness from the latest channel (harnesses.md §6, "Release channel"): only an npm
 * install, whose newest release the registry names exactly. A vendor's script can't be asked for its latest version.
 */
export function offersLatest(entry: HarnessCatalogueEntry): boolean {
  return entry.install.kind === "npm";
}

/**
 * Whether an installed version is behind what this TurnPanel pins. An install that takes the pin must be exactly it.
 * A vendor's script that installs its latest is behind only when it is older than the pin, so a reinstall (which gives
 * the latest) brings it current: agy 1.5.0 ended its turns while its background commands still ran, which 1.5.x after
 * it fixed, and with its updater off an old install never moved on its own.
 */
export function behindPin(entry: HarnessCatalogueEntry, installed: string): boolean {
  const pinned = pinnedVersion(entry);
  if (pinned === undefined) return false;
  if (installsPinnedVersion(entry)) return installed !== pinned;
  const a = versionNumbers(installed);
  const b = versionNumbers(pinned);
  if (a.length === 0 || b.length === 0) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return x < y;
  }
  return false;
}

/** The leading numbers of a version (`2026.10.22-27dcf5f` is 2026, 10, 22), up to the first part that isn't one. */
function versionNumbers(version: string): number[] {
  const out: number[] = [];
  for (const part of version.trim().split(/[.-]/)) {
    if (!/^\d+$/.test(part)) break;
    out.push(Number(part));
  }
  return out;
}

/** Where a harness lives on a space's data disk (harnesses.md §6). */
export function harnessInstallDir(id: string): string {
  return `/opt/harnesses/${id}`;
}

/** The install id of a harness's ACP adapter package (`acp.wrapper`), a folder next to the harness's own. */
export function acpWrapperId(id: string): string {
  return `${id}-acp`;
}

/** The name and body of the one marked entry `turnpanel connect` writes, with the space's address and key filled in. */
export function connectEntry(
  recipe: HarnessConnectRecipe,
  values: { space: string; url: string; token: string },
): { name: string; entry: Record<string, unknown> } {
  const fill = (v: unknown): unknown =>
    typeof v === "string"
      ? v
          .replaceAll("{url}", values.url)
          .replaceAll("{token}", values.token)
          .replaceAll("{space}", values.space)
      : Array.isArray(v)
        ? v.map(fill)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]))
          : v;
  return {
    name: recipe.entryName.replaceAll("{space}", values.space),
    entry: fill(recipe.entry) as Record<string, unknown>,
  };
}

/** A harness's mode by id, or undefined. */
export function permissionModeOf(harness: string, mode: string): HarnessPermissionMode | undefined {
  return findHarness(harness)?.permissionModes.find((m) => m.id === mode);
}

/** Whether a harness's mode acts without asking (Always allow): what admins may turn off (harnesses.md §7). */
export function isAlwaysAllow(harness: string, mode: string): boolean {
  return permissionModeOf(harness, mode)?.risk === "high";
}

/**
 * The mode a sub-job on `harness` inherits from a parent on `parentHarness` in `parentMode` (harnesses.md §7): the
 * same mode on the same harness, else the child's mode at the same level. Undefined when the child has none there.
 */
export function inheritedPermissionMode(
  parentHarness: string,
  parentMode: string,
  harness: string,
): string | undefined {
  const child = findHarness(harness);
  if (!child) return undefined;
  if (parentHarness === harness && child.permissionModes.some((m) => m.id === parentMode)) return parentMode;
  const level = permissionModeOf(parentHarness, parentMode)?.level;
  return level ? child.permissionModes.find((m) => m.level === level)?.id : undefined;
}
