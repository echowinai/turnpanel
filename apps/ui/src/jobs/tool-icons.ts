import {
  ArchiveBoxIcon,
  ArrowDownTrayIcon,
  ArrowsRightLeftIcon,
  BellIcon,
  BookOpenIcon,
  CalendarDaysIcon,
  ChatBubbleLeftRightIcon,
  CircleStackIcon,
  ClipboardDocumentListIcon,
  ClockIcon,
  CodeBracketSquareIcon,
  Cog6ToothIcon,
  CommandLineIcon,
  CubeIcon,
  CursorArrowRaysIcon,
  DocumentMagnifyingGlassIcon,
  DocumentPlusIcon,
  DocumentTextIcon,
  FolderOpenIcon,
  GlobeAltIcon,
  KeyIcon,
  LightBulbIcon,
  LinkIcon,
  ListBulletIcon,
  MagnifyingGlassCircleIcon,
  MagnifyingGlassIcon,
  MicrophoneIcon,
  PencilSquareIcon,
  PuzzlePieceIcon,
  QuestionMarkCircleIcon,
  ServerStackIcon,
  Squares2X2Icon,
  StopCircleIcon,
  TrashIcon,
  UserGroupIcon,
  WindowIcon,
  WrenchIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import { normalizeToolName, toolPresentation } from "@turnpanel/api";
import type { ComponentType, SVGProps } from "react";
import type { ToolCategory } from "./transcript";

export type ToolIcon = ComponentType<SVGProps<SVGSVGElement>>;

/** What a call of a kind looks like when its name says nothing more. */
export const CATEGORY_ICON: Record<ToolCategory, ToolIcon> = {
  read: DocumentTextIcon,
  edit: PencilSquareIcon,
  delete: TrashIcon,
  move: ArrowsRightLeftIcon,
  search: MagnifyingGlassIcon,
  execute: CommandLineIcon,
  fetch: GlobeAltIcon,
  browser: WindowIcon,
  think: LightBulbIcon,
  turnpanel: Squares2X2Icon,
  other: WrenchIcon,
};

/** The tools the harnesses bring (Claude Code, pi, Codex, ACP agents), by lower-case name. */
const BY_NAME: Record<string, ToolIcon> = {
  bash: CommandLineIcon,
  bashoutput: ClockIcon,
  killshell: StopCircleIcon,
  killbash: StopCircleIcon,
  powershell: CommandLineIcon,
  shell: CommandLineIcon,
  read: DocumentTextIcon,
  cat: DocumentTextIcon,
  edit: PencilSquareIcon,
  multiedit: PencilSquareIcon,
  apply_patch: PencilSquareIcon,
  write: DocumentPlusIcon,
  notebookedit: BookOpenIcon,
  glob: FolderOpenIcon,
  find: FolderOpenIcon,
  ls: FolderOpenIcon,
  grep: DocumentMagnifyingGlassIcon,
  webfetch: GlobeAltIcon,
  websearch: MagnifyingGlassIcon,
  task: UserGroupIcon,
  agent: UserGroupIcon,
  subagent: UserGroupIcon,
  todowrite: ListBulletIcon,
  taskcreate: ListBulletIcon,
  taskupdate: ListBulletIcon,
  taskget: ListBulletIcon,
  tasklist: ListBulletIcon,
  enterplanmode: ClipboardDocumentListIcon,
  exitplanmode: ClipboardDocumentListIcon,
  plan: ClipboardDocumentListIcon,
  skill: WrenchScrewdriverIcon,
  slashcommand: CommandLineIcon,
  toolsearch: MagnifyingGlassCircleIcon,
  askuserquestion: QuestionMarkCircleIcon,
};

/** A TurnPanel tool's family (`files.read`, `browser.click`), by the part before the first dot. */
const BY_FAMILY: Record<string, ToolIcon> = {
  files: FolderOpenIcon,
  jobs: ChatBubbleLeftRightIcon,
  memory: CircleStackIcon,
  browser: WindowIcon,
  web: GlobeAltIcon,
  secrets: KeyIcon,
  keys: KeyIcon,
  env: KeyIcon,
  skills: WrenchScrewdriverIcon,
  spaces: Squares2X2Icon,
  space: Squares2X2Icon,
  apps: Squares2X2Icon,
  automations: CalendarDaysIcon,
  notify: BellIcon,
  notifications: BellIcon,
  push: BellIcon,
  terminal: CommandLineIcon,
  db: CircleStackIcon,
  storage: CircleStackIcon,
  state: CircleStackIcon,
  models: CubeIcon,
  providers: CubeIcon,
  harnesses: WrenchScrewdriverIcon,
  extensions: PuzzlePieceIcon,
  integrations: LinkIcon,
  people: UserGroupIcon,
  voice: MicrophoneIcon,
  settings: Cog6ToothIcon,
  ui: CursorArrowRaysIcon,
  tools: MagnifyingGlassCircleIcon,
  nodes: ServerStackIcon,
  machine: ServerStackIcon,
  resources: ServerStackIcon,
  health: ServerStackIcon,
  tunnel: LinkIcon,
  import: ArrowDownTrayIcon,
  audit: DocumentMagnifyingGlassIcon,
  activity: ClockIcon,
  hardware: ServerStackIcon,
  context: DocumentTextIcon,
  account: KeyIcon,
  blobs: ArchiveBoxIcon,
};

/** Specific TurnPanel tools whose action says more than their family. */
const BY_ACTION: Record<string, ToolIcon> = {
  "files.write": DocumentPlusIcon,
  "files.list": FolderOpenIcon,
  "web.search": MagnifyingGlassIcon,
  "jobs.search": MagnifyingGlassIcon,
  "memory.search": MagnifyingGlassIcon,
  "models.search": MagnifyingGlassIcon,
  "skills.find": MagnifyingGlassIcon,
  "jobs.find": MagnifyingGlassIcon,
  "db.exec": CodeBracketSquareIcon,
  "db.query": CodeBracketSquareIcon,
  "db.batch": CodeBracketSquareIcon,
  "browser.click": CursorArrowRaysIcon,
  "browser.type": CursorArrowRaysIcon,
};

const MCP_PREFIX = /^mcp__(.+?)__/;

/**
 * The icon for one tool call: its name first (Claude Code's `Bash`, pi's `grep`, a TurnPanel tool's `files.read`,
 * however the harness spelled them), then its category, then a wrench. An MCP tool no family claims is a cube.
 */
export function toolIcon(call: { name: string; category: ToolCategory }): ToolIcon {
  const identity = normalizeToolName(call.name);
  const key = toolPresentation({ name: call.name, status: "ok" }).icon;
  const icons: Record<string, ToolIcon> = {
    search: MagnifyingGlassIcon,
    globe: GlobeAltIcon,
    browser: WindowIcon,
    terminal: CommandLineIcon,
    cursor: CursorArrowRaysIcon,
    file: DocumentTextIcon,
    chat: ChatBubbleLeftRightIcon,
    memory: CircleStackIcon,
    wrench: WrenchScrewdriverIcon,
    apps: Squares2X2Icon,
    bell: BellIcon,
    link: LinkIcon,
    calendar: CalendarDaysIcon,
  };
  if (key && icons[key]) return icons[key];
  const raw = (identity.source === "mcp" ? call.name : identity.id).trim().toLowerCase();
  const mcp = MCP_PREFIX.exec(raw);
  const bare = (mcp ? raw.slice(mcp[0].length) : raw).replace(/^tools_/, "");
  const exact = BY_NAME[bare];
  if (exact && !mcp) return exact;
  const dotted = bare.replace("_", ".");
  const action = BY_ACTION[bare] ?? BY_ACTION[dotted];
  if (action) return action;
  const family = bare.split(/[._]/)[0] ?? "";
  if (identity.source === "turnpanel" || call.category === "turnpanel" || (mcp && mcp[1] === "turnpanel")) {
    const known = BY_FAMILY[family];
    if (known) return known;
  }
  const byCategory = CATEGORY_ICON[call.category];
  if (byCategory && call.category !== "other") return byCategory;
  if (exact) return exact;
  return identity.source === "mcp" || mcp
    ? CubeIcon
    : identity.source === "app"
      ? Squares2X2Icon
      : WrenchIcon;
}
