import {
  BoltIcon,
  BookOpenIcon,
  ChartBarIcon,
  ClockIcon,
  Cog6ToothIcon,
  CommandLineIcon,
  ComputerDesktopIcon,
  FolderIcon,
  InboxIcon,
  QueueListIcon,
  SparklesIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import type { ComponentType, SVGProps } from "react";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/** The sections inside a space (screens.md §2), in panel order. Jobs is the default. */
export const SECTIONS = [
  { id: "jobs", label: "Jobs", icon: QueueListIcon },
  { id: "inbox", label: "Inbox", icon: InboxIcon },
  { id: "apps", label: "Apps", icon: Squares2X2Icon },
  { id: "files", label: "Files", icon: FolderIcon },
  { id: "desktop", label: "Desktop", icon: ComputerDesktopIcon },
  { id: "terminal", label: "Terminal", icon: CommandLineIcon },
  { id: "memory", label: "Memory", icon: BookOpenIcon },
  { id: "skills", label: "Skills", icon: SparklesIcon },
  { id: "automations", label: "Automations", icon: BoltIcon },
  { id: "usage", label: "Usage", icon: ChartBarIcon },
  { id: "activity", label: "Activity", icon: ClockIcon },
  { id: "settings", label: "Settings", icon: Cog6ToothIcon },
] as const satisfies readonly { id: string; label: string; icon: Icon }[];

export type SectionId = (typeof SECTIONS)[number]["id"];

export const spacePath = (spaceId: string, section: SectionId = "jobs") => `/spaces/${spaceId}/${section}`;
export const sectionLabel = (id: string) => SECTIONS.find((s) => s.id === id)?.label ?? id;
