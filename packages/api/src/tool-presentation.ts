import { TOOLS } from "./registry.js";

/** Shared harness spelling and human copy for tool activity. Raw identifiers remain on events. */
export interface ToolIdentity {
  id: string;
  source: "turnpanel" | "app" | "mcp" | "native";
  server?: string;
  appId?: string;
  tool: string;
}

export function normalizeToolName(raw: string): ToolIdentity {
  let name = raw.trim();
  let server: string | undefined;
  const mcp = /^(?:mcp__(.+?)__|mcp\.([^.]+)\.)(.+)$/.exec(name);
  const colon = /^([^:]+):\s*(.+)$/.exec(name);
  if (mcp) {
    server = mcp[1] ?? mcp[2];
    name = mcp[3] ?? name;
  } else if (
    colon &&
    (colon[1] === "turnpanel" || colon[1] === `turnpanel-${colon[2]}` || colon[1]?.endsWith(`-${colon[2]}`))
  ) {
    server =
      colon[1] === "turnpanel" || colon[1] === `turnpanel-${colon[2]}`
        ? "turnpanel"
        : colon[1]?.slice(0, -(colon[2]?.length ?? 0) - 1);
    name = colon[2] ?? name;
  }
  if (name.startsWith("turnpanel.") || name.startsWith("turnpanel_")) {
    server = "turnpanel";
    name = name.slice(10);
  }
  if (server && server !== "turnpanel")
    return { id: `int.${server}.${name}`, source: "mcp", server, tool: name };
  const app = /^apps[._](app_[a-z0-9]{26})[._](.+)$/.exec(name);
  if (app) return { id: `apps.${app[1]}.${app[2]}`, source: "app", appId: app[1], tool: app[2] ?? "" };
  if (name.startsWith("int.") || name.startsWith("int_")) {
    const parts = /^int[._]([^._]+)[._](.+)$/.exec(name);
    if (parts)
      return { id: `int.${parts[1]}.${parts[2]}`, source: "mcp", server: parts[1], tool: parts[2] ?? "" };
  }
  const dotted = name.replaceAll("_", ".");
  const own = server === "turnpanel" || TOOLS.some((t) => t.name === dotted);
  return { id: own ? dotted : name, source: own ? "turnpanel" : "native", tool: own ? dotted : name };
}

interface ToolCallSource {
  name: string;
  title?: string;
  input?: unknown;
}
const record = (value: unknown): Record<string, unknown> => {
  if (typeof value === "string") {
    try {
      return record(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
};
/** Resolve transport meta-tools without changing the raw call or its arguments. */
export function resolveToolCall(call: ToolCallSource): ToolIdentity & { input: unknown } {
  let name = call.name;
  let input = typeof call.input === "string" ? record(call.input) : call.input;
  const fields = record(input);
  if (typeof fields.toolName === "string" && typeof fields.providerIdentifier === "string") {
    name = `mcp__${fields.providerIdentifier}__${fields.toolName}`;
    input = fields.args;
  } else if ((name === "other" || name === "tool") && call.title && /^(turnpanel|mcp[._])/.test(call.title)) {
    name = call.title;
  }
  let identity = normalizeToolName(name);
  for (let depth = 0; depth < 4 && identity.id === "tools.call"; depth++) {
    const wrapper = record(input);
    if (typeof wrapper.name !== "string") break;
    identity = normalizeToolName(wrapper.name);
    input = wrapper.input;
  }
  return { ...identity, input };
}

export function humanizeToolName(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const RAW_TOOL = /\bmcp__[A-Za-z0-9_.-]+/g;
/** Name any tool mentioned in free text in words, as a ToolSearch "select:mcp__turnpanel__terminal_stop" query. */
export function readableToolNames(text: string): string {
  if (!text.includes("mcp__")) return text;
  return text
    .replace(/^select:/, "")
    .replace(RAW_TOOL, (raw) => toolPresentation({ name: raw, status: "ok" }).toolName)
    .replace(/,(?=\S)/g, ", ");
}

export interface ToolDisplay {
  name?: string;
  title?: string;
  iconUrl?: string;
  objectName?: string;
}

type Copy = { running: string; done: string; failed: string; icon: string; args?: readonly string[] };
const copy = (running: string, done: string, failed: string, icon: string, ...args: string[]): Copy => ({
  running,
  done,
  failed,
  icon,
  args,
});
/** Copy is owned beside the API definitions, shared by every transcript consumer. */
const VERBS: Record<string, [string, string]> = {
  list: ["Listing", "Listed"],
  get: ["Reading", "Read"],
  read: ["Reading", "Read"],
  write: ["Writing", "Wrote"],
  create: ["Creating", "Created"],
  update: ["Updating", "Updated"],
  delete: ["Deleting", "Deleted"],
  remove: ["Removing", "Removed"],
  start: ["Starting", "Started"],
  stop: ["Stopping", "Stopped"],
  search: ["Searching", "Searched"],
  open: ["Opening", "Opened"],
  save: ["Saving", "Saved"],
  run: ["Running", "Ran"],
  enable: ["Enabling", "Enabled"],
  restart: ["Restarting", "Restarted"],
};
const FAMILY_ICONS: Record<string, string> = {
  files: "file",
  browser: "browser",
  web: "globe",
  jobs: "chat",
  memory: "memory",
  skills: "wrench",
  apps: "apps",
  automations: "calendar",
  services: "terminal",
  notify: "bell",
  notifications: "bell",
  github: "link",
  ports: "link",
  terminal: "terminal",
};
export const TOOL_LABELS: Readonly<Record<string, Copy>> = {
  ...Object.fromEntries(
    TOOLS.map((tool) => {
      const parts = tool.name.split(".");
      const action = parts.pop() ?? "";
      const subject = humanizeToolName(parts.join(" ")).toLowerCase();
      const verb = VERBS[action];
      const phrase = humanizeToolName(action);
      return [
        tool.name,
        copy(
          verb ? `${verb[0]} ${subject}…` : `Using ${subject}: ${phrase.toLowerCase()}…`,
          verb ? `${verb[1]} ${subject}` : `Used ${subject}: ${phrase.toLowerCase()}`,
          verb ? `${verb[0]} ${subject} failed` : `${phrase} ${subject} failed`,
          FAMILY_ICONS[parts[0] ?? ""] ?? "wrench",
          "name",
          "title",
          "query",
          "path",
        ),
      ];
    }),
  ),
  "director.overview": copy(
    "Checking spaces…",
    "Reviewed spaces and resources",
    "Workspace review failed",
    "chat",
  ),
  "wakes.create": copy("Setting a wake…", "Set a one-time wake", "Setting a wake failed", "calendar"),
  "wakes.list": copy("Checking wakes…", "Checked one-time wakes", "Wake check failed", "calendar"),
  "wakes.cancel": copy("Cancelling a wake…", "Cancelled a wake", "Cancelling a wake failed", "calendar"),
  "director.work": copy("Checking active work…", "Checked active work", "Work check failed", "chat"),
  "terminal.run": copy("Running a command…", "Ran a command", "Command failed", "terminal"),
  "terminal.start": copy(
    "Starting terminal…",
    "Started terminal",
    "Starting terminal failed",
    "terminal",
    "title",
    "command",
  ),
  "terminal.send": copy(
    "Typing into terminal…",
    "Typed into terminal",
    "Typing into terminal failed",
    "terminal",
    "title",
  ),
  "terminal.read": copy("Reading terminal…", "Read terminal", "Reading terminal failed", "terminal"),
  "terminal.handToPerson": copy(
    "Handing terminal to you…",
    "Terminal needs you",
    "Terminal handoff failed",
    "terminal",
  ),
  ...Object.fromEntries(
    [
      ["jobs.list", "Listing jobs", "Listed jobs", "Job listing"],
      ["jobs.recent", "Reading recent jobs", "Read recent jobs", "Recent jobs"],
      ["jobs.activity", "Reading job activity", "Read job activity", "Job activity"],
      ["jobs.get", "Reading the job", "Read the job", "Job read"],
      ["jobs.find", "Finding jobs", "Found jobs", "Job search"],
      ["jobs.search", "Searching jobs", "Searched jobs", "Job search"],
      ["jobs.send", "Sending a message", "Sent a message", "Message delivery"],
      ["jobs.resume", "Resuming the job", "Resumed the job", "Job resume"],
      ["jobs.stop", "Stopping the job", "Stopped the job", "Job stop"],
      ["jobs.stopTask", "Stopping the task", "Stopped the task", "Task stop"],
      ["jobs.archive", "Archiving the job", "Archived the job", "Job archive"],
      ["jobs.respond", "Answering the request", "Answered the request", "Request response"],
      ["jobs.rename", "Renaming the job", "Renamed the job", "Job rename"],
      ["jobs.delete", "Deleting the job", "Deleted the job", "Job deletion"],
      [
        "jobs.compact",
        "Compacting the conversation",
        "Compacted the conversation",
        "Conversation compaction",
      ],
      ["jobs.commands", "Listing job commands", "Listed job commands", "Command listing"],
      ["jobs.setModel", "Changing the model", "Changed the model", "Model change"],
      ["jobs.switchHarness", "Switching the harness", "Switched the harness", "Harness switch"],
      ["jobs.setPermissionMode", "Changing job permissions", "Changed job permissions", "Permission change"],
      [
        "jobs.permissionOptions",
        "Checking job permissions",
        "Checked job permissions",
        "Job permission options",
      ],
      ["jobs.edit", "Editing the message", "Edited the message", "Message edit"],
      ["jobs.retry", "Retrying the message", "Retried the message", "Message retry"],
      ["jobs.deleteMessage", "Deleting the message", "Deleted the message", "Message deletion"],
      ["jobs.fork", "Forking the conversation", "Forked the conversation", "Conversation fork"],
      ["jobs.takeOverCheck", "Checking job ownership", "Checked job ownership", "Ownership check"],
      ["jobs.movePlan", "Checking the job move", "Checked the job move", "Job move preview"],
      ["jobs.move", "Moving the job", "Moved the job", "Job move"],
      ["jobs.takeOver", "Taking over the job", "Took over the job", "Job takeover"],
      ["jobs.feedback", "Saving feedback", "Saved feedback", "Feedback save"],
      ["jobs.pins", "Listing pinned jobs", "Listed pinned jobs", "Pinned jobs"],
      ["jobs.pin", "Pinning the job", "Pinned the job", "Job pin"],
      ["jobs.subAgentOptions", "Checking helper options", "Checked helper options", "Helper options"],
      ["browser.pressKey", "Pressing a key", "Pressed a key", "Key press"],
      ["browser.scroll", "Scrolling the page", "Scrolled the page", "Page scroll"],
      ["browser.selectOption", "Selecting an option", "Selected an option", "Option selection"],
      ["browser.setDate", "Setting a date", "Set a date", "Date selection"],
      ["browser.screenshot", "Taking a screenshot", "Took a screenshot", "Screenshot"],
      ["browser.tabs", "Listing browser tabs", "Listed browser tabs", "Tab listing"],
      ["browser.selectTab", "Switching browser tabs", "Switched browser tabs", "Tab switch"],
      ["browser.closeTab", "Closing the browser tab", "Closed the browser tab", "Tab close"],
      ["browser.back", "Going back a page", "Went back a page", "Browser navigation"],
      ["browser.openFrame", "Opening a browser frame", "Opened a browser frame", "Frame open"],
      ["browser.requests", "Reading page requests", "Read page requests", "Page requests"],
      [
        "browser.handleDialog",
        "Answering the browser dialog",
        "Answered the browser dialog",
        "Dialog response",
      ],
      ["browser.chooseFiles", "Choosing files", "Chose files", "File selection"],
      ["browser.download", "Downloading a file", "Downloaded a file", "Download"],
      ["browser.handToPerson", "Handing the browser to you", "Handed the browser to you", "Browser handoff"],
      ["browser.pageTools", "Listing page tools", "Listed page tools", "Page tools"],
      ["browser.callPageTool", "Running a page tool", "Ran a page tool", "Page tool"],
      ["browser.clearData", "Clearing browser data", "Cleared browser data", "Browser data removal"],
      ["browser.sites", "Listing browser sites", "Listed browser sites", "Site listing"],
      ["browser.cdp", "Controlling the browser", "Controlled the browser", "Browser control"],
      ["browser.cdpEvents", "Reading browser events", "Read browser events", "Browser events"],
      ["tools.call", "Running a tool", "Ran a tool", "Tool call"],
      ["tools.describe", "Reading tool details", "Read tool details", "Tool details"],
      ["tools.list", "Listing available tools", "Listed available tools", "Tool listing"],
      ["context.get", "Reading the space context", "Read the space context", "Context read"],
      ["skills.find", "Finding skills", "Found skills", "Skill search"],
      ["state.get", "Reading saved state", "Read saved state", "State read"],
      ["state.set", "Saving state", "Saved state", "State save"],
      ["state.delete", "Deleting saved state", "Deleted saved state", "State deletion"],
      ["people.myProfile", "Reading your profile", "Read your profile", "Profile read"],
      [
        "integrations.catalogue",
        "Browsing available connections",
        "Browsed available connections",
        "Connection catalogue",
      ],
      ["integrations.list", "Listing connections", "Listed connections", "Connection listing"],
      ["integrations.connect", "Connecting a service", "Connected a service", "Service connection"],
      [
        "integrations.authorize",
        "Authorizing a connection",
        "Authorized a connection",
        "Connection authorization",
      ],
      ["integrations.update", "Updating a connection", "Updated a connection", "Connection update"],
      ["integrations.copy", "Copying a connection", "Copied a connection", "Connection copy"],
      [
        "integrations.disconnect",
        "Disconnecting a service",
        "Disconnected a service",
        "Service disconnection",
      ],
      ["integrations.linkSpace", "Linking a space", "Linked a space", "Space linking"],
      [
        "integrations.spaceGrants",
        "Listing space tool grants",
        "Listed space tool grants",
        "Space tool grants",
      ],
      [
        "integrations.setSpaceGrant",
        "Updating a space tool grant",
        "Updated a space tool grant",
        "Space tool grant update",
      ],
      ["integrations.tools", "Listing connected tools", "Listed connected tools", "Connected tool listing"],
      ["integrations.appView", "Opening a connected app", "Opened a connected app", "Connected app"],
      [
        "integrations.resources",
        "Listing connected resources",
        "Listed connected resources",
        "Resource listing",
      ],
      [
        "integrations.readResource",
        "Reading a connected resource",
        "Read a connected resource",
        "Resource read",
      ],
      ["integrations.prompts", "Listing connected prompts", "Listed connected prompts", "Prompt listing"],
      ["integrations.getPrompt", "Reading a connected prompt", "Read a connected prompt", "Prompt read"],
      ["integrations.run", "Running a connected tool", "Ran a connected tool", "Connected tool"],
      [
        "integrations.templates.list",
        "Listing connection templates",
        "Listed connection templates",
        "Connection templates",
      ],
      [
        "integrations.templates.set",
        "Saving a connection template",
        "Saved a connection template",
        "Connection template save",
      ],
    ].map(([id, running, done, failed]) => [
      id,
      copy(
        `${running}…`,
        done ?? "Used a tool",
        `${failed} failed`,
        FAMILY_ICONS[id?.split(".")[0] ?? ""] ?? "wrench",
        "name",
        "title",
        "query",
        "path",
      ),
    ]),
  ),
  "web.search": copy("Searching the web…", "Searched the web", "Web search failed", "search", "query"),
  "web.fetch": copy("Reading a web page…", "Read a web page", "Web page read failed", "globe", "url"),
  "browser.open": copy(
    "Opening in the browser…",
    "Opened in the browser",
    "Browser open failed",
    "browser",
    "url",
  ),
  "browser.click": copy("Clicking…", "Clicked", "Click failed", "cursor", "element", "ref", "selector"),
  "browser.type": copy(
    "Typing in a field…",
    "Typed in a field",
    "Typing failed",
    "cursor",
    "field",
    "ref",
    "selector",
  ),
  "browser.snapshot": copy("Looking at the page…", "Looked at the page", "Page snapshot failed", "browser"),
  "files.read": copy("Reading a file…", "Read a file", "File read failed", "file", "path", "file_path"),
  "files.write": copy("Writing a file…", "Wrote a file", "File write failed", "file", "path", "file_path"),
  "jobs.start": copy("Starting helper…", "Started helper", "Helper start failed", "chat", "title"),
  "jobs.setTitle": copy("Renaming the job…", "Renamed the job", "Job rename failed", "chat"),
  "memory.save": copy("Saving a memory…", "Saved a memory", "Memory save failed", "memory"),
  "memory.search": copy(
    "Searching memories…",
    "Searched memories",
    "Memory search failed",
    "search",
    "query",
  ),
  "skills.use": copy("Using skill…", "Used skill", "Skill failed", "wrench", "name"),
  "apps.create": copy("Building app…", "Built app", "App build failed", "apps", "name"),
  "apps.write": copy("Updating app…", "Updated app", "App update failed", "apps", "name", "appId"),
  "apps.test": copy("Testing app…", "Tested app", "App test failed", "apps", "name", "appId"),
  "apps.install": copy("Installing app…", "Installed app", "App install failed", "apps", "name", "appId"),
  "notify.send": copy(
    "Sending a notification…",
    "Sent a notification",
    "Notification failed",
    "bell",
    "title",
  ),
  "github.status": copy("Checking GitHub…", "Checked GitHub", "GitHub check failed", "link"),
  "ports.forward": copy("Forwarding a port…", "Forwarded a port", "Port forwarding failed", "link", "port"),
  "automations.create": copy(
    "Creating automation…",
    "Created automation",
    "Automation creation failed",
    "calendar",
    "name",
  ),
  "automations.update": copy(
    "Updating automation…",
    "Updated automation",
    "Automation update failed",
    "calendar",
    "name",
  ),
  "automations.run": copy("Running automation…", "Ran automation", "Automation failed", "calendar", "name"),
  "automations.delete": copy(
    "Deleting automation…",
    "Deleted automation",
    "Automation deletion failed",
    "calendar",
    "name",
  ),
};

export function toolPresentation(call: {
  name: string;
  title?: string;
  status: string;
  input?: unknown;
  summary?: string;
  display?: ToolDisplay;
}) {
  const identity = resolveToolCall(call);
  const entry = identity.source === "turnpanel" ? TOOL_LABELS[identity.id] : undefined;
  const fields = record(identity.input);
  const arg = (entry?.args ?? ["status", "query", "name", "title", "path", "url"])
    .map((k) => fields[k])
    .find((v) => (typeof v === "string" && v.trim()) || typeof v === "number");
  let meta =
    arg === undefined ? undefined : readableToolNames(String(arg).replace(/\s+/g, " ")).slice(0, 180);
  if (identity.id === "web.fetch" && meta) {
    try {
      const url = new URL(meta);
      meta = url.host + url.pathname;
    } catch {
      /* Keep a partial URL readable. */
    }
  }
  const base = call.display?.title || humanizeToolName(identity.tool);
  const source =
    call.display?.name ??
    (identity.source === "mcp"
      ? humanizeToolName(identity.server ?? "MCP")
      : identity.source === "app"
        ? "App"
        : undefined);
  const fallback = source ? `${source} · ${base}` : base;
  const title = entry
    ? call.status === "running"
      ? entry.running
      : call.status === "error"
        ? entry.failed
        : call.status === "cancelled"
          ? `${entry.failed.replace(/ failed$/, "")} cancelled`
          : entry.done
    : identity.source === "native"
      ? call.title && call.title !== call.name
        ? call.title
        : base
      : `${fallback}${call.status === "running" ? "…" : call.status === "error" ? " failed" : call.status === "cancelled" ? " cancelled" : ""}`;
  const object =
    identity.id.startsWith("apps.") && identity.source === "turnpanel"
      ? (call.display?.objectName ?? (typeof fields.name === "string" ? fields.name : undefined))
      : identity.id.startsWith("files.") && arg !== undefined
        ? String(arg)
        : meta;
  const fullObject = identity.id === "web.fetch" && typeof fields.url === "string" ? fields.url : object;
  const subject =
    identity.id.startsWith("files.") && object
      ? object.replaceAll("\\", "/").split("/").filter(Boolean).at(-1)
      : object;
  let phrase = title.replace(/…$/, "");
  if (subject && entry) {
    if (identity.id === "files.read" || identity.id === "files.write") phrase = phrase.replace(" a file", "");
    if (identity.id === "web.search") phrase += " for";
    if (identity.id === "files.list") phrase += " in";
    phrase += ` ${subject}`;
  }
  const sentence =
    identity.source === "turnpanel"
      ? `${phrase}${call.status === "running" ? "…" : " using TurnPanel"}`
      : title;
  return {
    ...identity,
    title,
    sentence,
    // The tool itself in words ("TurnPanel · Terminal stop"), shown where the raw name would be.
    toolName: identity.source === "turnpanel" ? `TurnPanel · ${base}` : fallback,
    object: subject,
    tooltip: fullObject,
    phrase,
    meta,
    icon: entry?.icon,
    iconUrl: call.display?.iconUrl,
    text: [
      sentence,
      identity.source === "turnpanel" ? undefined : meta,
      call.status === "error" && call.summary ? readableToolNames(call.summary) : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

// Director often reads several jobs before answering a request. Lead with the action and
// keep command text, request answers and other raw arguments inside the expanded calls.
const REPEATED_ACTIONS: Record<string, (n: number) => string> = {
  "jobs.respond": (n) => `Answered ${n} requests`,
  "jobs.send": (n) => `Sent ${n} messages`,
  "jobs.archive": (n) => `Archived ${n} jobs`,
  "jobs.get": (n) => `Checked job status ${n} times`,
  "terminal.run": (n) => `Ran ${n} commands`,
  "notify.send": (n) => `Sent ${n} notifications`,
};
const DIRECTOR_ACTIONS = new Set([
  "jobs.respond",
  "jobs.send",
  "jobs.start",
  "jobs.stop",
  "jobs.archive",
  "jobs.retry",
  "terminal.run",
  "notify.send",
  "spaces.create",
  "memory.save",
]);

export function directorToolSummary(
  calls: readonly Parameters<typeof toolPresentation>[0][],
  { highlightsOnly = false } = {},
): string | undefined {
  const actions = new Map<string, { rank: number; count: number; repeated?: (n: number) => string }>();
  for (const call of calls) {
    const label = toolPresentation(call);
    if (label.source !== "turnpanel") {
      if (highlightsOnly) continue;
      return undefined;
    }
    const rank =
      call.status === "error"
        ? 0
        : call.status === "running"
          ? 1
          : DIRECTOR_ACTIONS.has(label.id)
            ? 2
            : label.id.startsWith("tools.")
              ? 4
              : 3;
    // When a job headline already explains the check, only add outcomes and failures.
    if (highlightsOnly && rank > 2) continue;
    let text = label.title;
    if (label.id === "jobs.start" && label.object && call.status === "ok") {
      text = `Started ${label.object.length > 42 ? `${label.object.slice(0, 41)}…` : label.object}`;
    }
    const entry = actions.get(text);
    if (entry) entry.count++;
    else
      actions.set(text, {
        rank,
        count: 1,
        repeated: call.status === "ok" ? REPEATED_ACTIONS[label.id] : undefined,
      });
  }
  const ranked = [...actions].sort(([, a], [, b]) => a.rank - b.rank);
  const top = ranked
    .slice(0, 2)
    .map(([action, { count, repeated }]) =>
      count === 1 ? action : (repeated?.(count) ?? `${action} ×${count}`),
    );
  const more = ranked.slice(2).reduce((n, [, a]) => n + a.count, 0);
  if (more) top.push(`+${more} more`);
  return top.join(" · ") || undefined;
}

/** A concise summary shares the same wording as individual steps. */
export function toolGroupSummary(
  calls: readonly Parameters<typeof toolPresentation>[0][],
): string | undefined {
  if (!calls.length || calls.length > 4) return undefined;
  const labels = calls.map(toolPresentation);
  if (labels.some((label) => label.source !== "turnpanel" || !label.object)) return undefined;
  return `${labels.map((label, index) => label.phrase + (calls[index]?.status === "running" ? "…" : "")).join(" · ")}${calls.some((call) => call.status === "running") ? "" : " using TurnPanel"}`;
}

/** Permission requests and their receipts describe an action, never progress. */
export function toolPermissionPresentation(call: Parameters<typeof toolPresentation>[0]) {
  const label = toolPresentation({ ...call, status: "running" });
  const action =
    label.source === "turnpanel"
      ? label.phrase.charAt(0).toLowerCase() + label.phrase.slice(1)
      : humanizeToolName(label.tool).toLowerCase();
  const source =
    label.source === "turnpanel"
      ? "TurnPanel"
      : (call.display?.name ?? humanizeToolName(label.server ?? label.appId ?? "tool"));
  const sentence =
    label.source === "native" ? (call.title ?? label.title) : `Allow ${action} using ${source}`;
  return { ...label, sentence, text: sentence };
}
