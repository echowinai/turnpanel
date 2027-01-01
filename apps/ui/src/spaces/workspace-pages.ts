import {
  ArchiveBoxArrowDownIcon,
  ArrowUpCircleIcon,
  BellIcon,
  BoltIcon,
  BuildingOfficeIcon,
  ChartBarIcon,
  ChatBubbleLeftRightIcon,
  CommandLineIcon,
  ComputerDesktopIcon,
  CpuChipIcon,
  DocumentTextIcon,
  EnvelopeIcon,
  GlobeAltIcon,
  HeartIcon,
  KeyIcon,
  LockClosedIcon,
  ServerStackIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TruckIcon,
  UserCircleIcon,
  UsersIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import { canSeeAudit, isAdminRole } from "../auth/session";
import type { LayoutGroup, LayoutSection } from "../design/SettingsLayout";

/**
 * The sections of Settings (screens.md section 7), in their groups. `who` says who sees one: everyone, the
 * workspace's admins, or those who may read the audit log.
 */
const SECTIONS = {
  usage: {
    label: "Usage",
    icon: ChartBarIcon,
    description: "Historical token usage and estimated API cost.",
    who: "all",
  },
  profile: {
    label: "Profile",
    icon: UserCircleIcon,
    description:
      "Your name and photo, the TurnPanel account you sign in with, your harness accounts and GitHub.",
    who: "all",
  },
  notifications: {
    label: "Notifications",
    icon: BellIcon,
    description: "What reaches you, when it stays quiet, and which of your devices get pushes.",
    who: "all",
  },
  chat: {
    label: "Chat",
    icon: ChatBubbleLeftRightIcon,
    description: "How a job's chat shows its work. Kept for you on every device you sign in on.",
    who: "all",
  },
  director: {
    label: "Director",
    icon: SparklesIcon,
    description:
      "Your own agent for running this organization: when it works, what it uses and what it may spend.",
    who: "director",
  },
  device: {
    label: "This device",
    icon: ComputerDesktopIcon,
    description: "How TurnPanel looks and sounds on this browser or computer. Only you see these choices.",
    who: "all",
  },
  shortcuts: {
    label: "Keyboard shortcuts",
    icon: CommandLineIcon,
    description: "Customize your shortcuts across spaces on this device.",
    who: "all",
  },
  account: {
    label: "TurnPanel account",
    icon: BoltIcon,
    description: "Optional. Connect one to use hosted models, the tunnel and web search.",
    who: "admin",
  },
  remote: {
    label: "Remote access",
    icon: GlobeAltIcon,
    description: "How people reach this organization from other places.",
    who: "admin",
  },
  organization: {
    label: "Organization",
    icon: BuildingOfficeIcon,
    description: "The organization's name, which invitations use, and the machines it runs on.",
    who: "admin",
  },
  "signing-in": {
    label: "Signing in",
    icon: LockClosedIcon,
    description: "How people sign in to this organization.",
    who: "admin",
  },
  people: {
    label: "People",
    icon: UsersIcon,
    description: "Who is in this organization, and invitations that haven't been accepted.",
    who: "all",
  },
  models: {
    label: "Models",
    icon: CpuChipIcon,
    description: "Connect model providers, custom endpoints, and configure background agents.",
    who: "all",
  },
  keys: {
    label: "Keys and MCP",
    icon: KeyIcon,
    description: "Your API keys, and how to connect an MCP client.",
    who: "all",
  },
  email: {
    label: "Email",
    icon: EnvelopeIcon,
    description: "Send invitations and password resets by email.",
    who: "admin",
  },
  privacy: {
    label: "Privacy and security",
    icon: ShieldCheckIcon,
    description: "Air-gapped mode, and whether anonymous product events are sent.",
    who: "admin",
  },
  updates: {
    label: "Updates",
    icon: ArrowUpCircleIcon,
    description: "How updates arrive, which version this is, and the licences inside it.",
    who: "all",
  },
  backups: {
    label: "Backups",
    icon: ArchiveBoxArrowDownIcon,
    description: "Encrypted backups of every space to S3-compatible storage, and restoring from them.",
    who: "admin",
  },
  move: {
    label: "Move or import",
    icon: TruckIcon,
    description:
      "Copy this organization to a fresh TurnPanel on another machine, then switch over, with an undo.",
    who: "admin",
  },
  resources: {
    label: "Resources and cluster",
    icon: ServerStackIcon,
    description: "The nodes, and what spaces and models use of their memory.",
    who: "admin",
  },
  health: {
    label: "Health and logs",
    icon: HeartIcon,
    description: "Checks, logs, and a way to report a problem.",
    who: "admin",
  },
  developer: {
    label: "Developer",
    icon: WrenchScrewdriverIcon,
    description:
      "Tools for working on TurnPanel itself: the variant, onboarding replays, build details and diagnostics.",
    who: "developer",
  },
  audit: {
    label: "Audit",
    icon: DocumentTextIcon,
    description: "A record of who did what in this organization.",
    who: "auditors",
  },
} as const satisfies Record<
  string,
  Omit<LayoutSection, "id"> & { who: "all" | "admin" | "auditors" | "developer" | "director" }
>;

export type SettingsSectionId = keyof typeof SECTIONS;

const GROUPS: { label: string; ids: SettingsSectionId[] }[] = [
  { label: "You", ids: ["profile", "notifications", "chat", "director", "device", "shortcuts", "usage"] },
  {
    label: "Shared",
    ids: [
      "organization",
      "account",
      "remote",
      "signing-in",
      "people",
      "models",
      "keys",
      "email",
      "privacy",
      "updates",
    ],
  },
  {
    label: "Data",
    ids: ["backups", "move"],
  },
  {
    label: "Admin",
    ids: ["resources", "health", "audit", "developer"],
  },
];

/** The groups and sections this role sees; an empty group is left out. */
export function settingsGroups(
  role: Parameters<typeof isAdminRole>[0],
  developer = false,
  personal = false,
  /** Whether `director.get` says this person has a Director here (director.md section 1). */
  director = false,
): LayoutGroup[] {
  const sees = (id: SettingsSectionId) => {
    // Personal has one person and no accounts to sign in with (screens.md section 2).
    // Nor invitations, which the organization's name is for.
    if (personal && id === "signing-in") return false;
    const who = SECTIONS[id].who;
    if (who === "director") return director;
    if (who === "developer") return developer && isAdminRole(role);
    return who === "all" || (who === "admin" ? isAdminRole(role) : canSeeAudit(role));
  };
  return GROUPS.map((g) => ({
    label: g.label,
    sections: g.ids.filter(sees).map((id) => ({
      id,
      ...SECTIONS[id],
      ...(personal && id === "organization"
        ? { label: "Instance", description: "This instance's name, logo and title bar colour." }
        : {}),
    })),
  })).filter((g) => g.sections.length > 0);
}

export const settingsPath = (id: string) => `/settings/${id}`;
export const ACTIVITY_PATH = "/workspace/activity";

/** Where each old `/workspace/<page>` lives now (everything but activity, which stays a page of its own). */
export const OLD_WORKSPACE_PAGES: Record<string, SettingsSectionId> = {
  people: "people",
  resources: "resources",
  models: "models",
  keys: "keys",
  account: "account",
  audit: "audit",
  health: "health",
  notifications: "notifications",
  device: "device",
  settings: "remote",
};

/** Every page the command palette lists for the workspace: the sections, then Activity. */
export const settingsSectionList = (
  role: Parameters<typeof isAdminRole>[0],
  developer = false,
  personal = false,
  director = false,
) =>
  settingsGroups(role, developer, personal, director).flatMap((g) =>
    g.sections.map((s) => ({ ...s, group: g.label ?? "" })),
  );
