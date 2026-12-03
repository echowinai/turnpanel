import {
  ArchiveBoxIcon,
  ArrowsRightLeftIcon,
  Cog6ToothIcon,
  CpuChipIcon,
  ExclamationTriangleIcon,
  FolderIcon,
  GlobeAltIcon,
  KeyIcon,
  MagnifyingGlassIcon,
  PuzzlePieceIcon,
  ServerIcon,
  SignalIcon,
  Square2StackIcon,
  SquaresPlusIcon,
  UsersIcon,
  WindowIcon,
  WrenchIcon,
} from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import type { LayoutGroup, LayoutSection } from "../design/SettingsLayout";

/**
 * Space settings sections (screens.md section 5), with the group each sits in. The Super Space has only General,
 * Harnesses, Models, Browser, Automations, Keys and Migrate; a local space has a regular space's, less Folders (it reaches
 * the host's own) and Placement (it can't move). The `tools` id is what Harnesses was called, and keeps its address.
 */
export const SETTINGS_SECTIONS = [
  {
    id: "general",
    label: "General",
    group: "Space",
    icon: Cog6ToothIcon,
    description: "Name, icon, description and the instructions every job here starts with.",
  },
  {
    id: "people",
    label: "People",
    group: "Space",
    icon: UsersIcon,
    description: "Who can use this space, and what each person may do.",
  },
  {
    id: "automations",
    label: "Automations",
    group: "Space",
    icon: Square2StackIcon,
    description: "Automation defaults for this space.",
  },
  {
    id: "tools",
    label: "Harnesses",
    group: "Agents",
    icon: WrenchIcon,
    description: "The agents this space can run, and your sign-in to each.",
  },
  {
    id: "models",
    label: "Models",
    group: "Agents",
    icon: CpuChipIcon,
    description: "Which harness and model new jobs start with, and what sub-agents may use.",
  },
  {
    id: "runtime",
    label: "Runtime",
    group: "Machine",
    icon: ServerIcon,
    description: "The space's virtual machine: its state, size and limits.",
  },
  {
    id: "folders",
    label: "Folders",
    group: "Machine",
    icon: FolderIcon,
    description: "Folders from the host computer shared into this space.",
  },
  {
    id: "placement",
    label: "Placement and backups",
    group: "Machine",
    icon: ArchiveBoxIcon,
    description:
      "Which node this space lives on, its restore points, and which shared folders are backed up.",
  },
  {
    id: "migrate",
    label: "Migrate",
    group: "Machine",
    icon: ArrowsRightLeftIcon,
    description: "Copy this space into a new one that runs somewhere else. Organization admins only.",
  },
  {
    id: "network",
    label: "Network",
    group: "Internet",
    icon: GlobeAltIcon,
    description: "What this space may reach, and what is listening inside it.",
  },
  {
    id: "ports",
    label: "Ports",
    group: "Internet",
    icon: SignalIcon,
    description: "Servers running in this space, and TCP forwards on your selected host.",
  },
  {
    id: "browser",
    label: "Browser",
    group: "Internet",
    icon: WindowIcon,
    description: "What sites have saved in this space's browser.",
  },
  {
    id: "web",
    label: "Web search",
    group: "Internet",
    icon: MagnifyingGlassIcon,
    description: "Which search provider jobs here use.",
  },
  {
    id: "integrations",
    label: "Integrations",
    group: "Connections",
    icon: PuzzlePieceIcon,
    description: "Services this space is connected to.",
  },
  {
    id: "extensions",
    label: "Extensions",
    group: "Connections",
    icon: SquaresPlusIcon,
    description: "Extra abilities added to this space.",
  },
  {
    id: "keys",
    label: "Keys and secrets",
    group: "Connections",
    icon: KeyIcon,
    description: "Secrets, environment variables and MCP access for this space.",
  },
  {
    id: "danger",
    label: "Danger zone",
    group: "",
    icon: ExclamationTriangleIcon,
    tone: "danger",
    description: "Archive or delete this space.",
  },
] as const satisfies readonly (LayoutSection & { group: string })[];

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

const SUPER: readonly SettingsSectionId[] = [
  "general",
  "tools",
  "models",
  "migrate",
  "browser",
  "automations",
  "keys",
];
const REGULAR: readonly SettingsSectionId[] = SETTINGS_SECTIONS.map((s) => s.id).filter(
  (id) => id !== "automations",
);

const LOCAL: readonly SettingsSectionId[] = REGULAR.filter((id) => id !== "folders" && id !== "placement");

export function sectionsFor(space: Pick<Space, "kind">) {
  const ids = space.kind === "super" ? SUPER : space.kind === "local" ? LOCAL : REGULAR;
  return SETTINGS_SECTIONS.filter((s) => ids.includes(s.id));
}

/** The sections a space has, in their groups (a group with none left is left out; Danger zone stands apart). */
export function groupsFor(sections: readonly (LayoutSection & { group: string })[]): LayoutGroup[] {
  const out: LayoutGroup[] = [];
  for (const s of sections) {
    const label = s.group || null;
    const last = out[out.length - 1];
    if (last && last.label === label) last.sections.push(s);
    else out.push({ label, sections: [s] });
  }
  return out;
}
