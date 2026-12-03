import {
  BoltIcon,
  BookOpenIcon,
  ChartBarIcon,
  ClockIcon,
  Cog6ToothIcon,
  CommandLineIcon,
  FolderIcon,
  GlobeAltIcon,
  InboxIcon,
  QueueListIcon,
  SparklesIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/solid";
import type { ComponentType, SVGProps } from "react";
import { Link, useLocation } from "react-router";
import { Tip } from "../design/tip";
import { InboxBadge, inboxLabel, useInboxCounts } from "../inbox/counts";
import { prefetchSection } from "../routes";
import { SECTIONS, type SectionId, spacePath } from "./sections";

/**
 * The space's pages as a toolbar under its name (Files, Browser, Terminal and so on), in the header's card with
 * the name (SpaceSelector's `footer`), the icons sharing its width in equal slots, the name on hover or focus, a click opens the
 * page, the open one on the well tone with its icon filled, in the ink colour. It scrolls sideways only when the slots can't fit.
 */
/** The filled form of each section's icon, for the open page. */
const FILLED: Record<SectionId, ComponentType<SVGProps<SVGSVGElement>>> = {
  usage: ChartBarIcon,
  jobs: QueueListIcon,
  inbox: InboxIcon,
  apps: Squares2X2Icon,
  files: FolderIcon,
  browser: GlobeAltIcon,
  terminal: CommandLineIcon,
  memory: BookOpenIcon,
  skills: SparklesIcon,
  automations: BoltIcon,
  activity: ClockIcon,
  settings: Cog6ToothIcon,
};

export function SpaceToolbar({
  spaceId,
  sections,
  onNavigate,
}: {
  spaceId: string;
  sections: readonly SectionId[];
  onNavigate?: (() => void) | undefined;
}) {
  const { pathname } = useLocation();
  const items = sections.flatMap((id) => SECTIONS.filter((s) => s.id === id));
  const counts = useInboxCounts(sections.includes("inbox"));
  const inbox = counts.data?.spaces[spaceId];
  if (items.length === 0) return null;
  return (
    <nav
      aria-label="Space pages"
      className="flex shrink-0 items-stretch gap-0.5 overflow-x-auto pt-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {items.map((section) => {
        const to = spacePath(spaceId, section.id);
        // Worked out here, not by NavLink: the tooltip's trigger merges `className` as text, so NavLink's
        // className function would arrive as its own source code and neither state's classes would apply.
        const open = pathname === to || pathname.startsWith(`${to}/`);
        const Icon = open ? FILLED[section.id] : section.icon;
        return (
          <Tip key={section.id} label={section.label} side="bottom" offset={4}>
            <Link
              to={to}
              aria-label={section.id === "inbox" ? inboxLabel(section.label, inbox) : section.label}
              title={section.id === "skills" ? section.label : undefined}
              aria-current={open ? "page" : undefined}
              onMouseEnter={() => prefetchSection(section.id)}
              onFocus={() => prefetchSection(section.id)}
              onClick={() => onNavigate?.()}
              className={`relative flex h-8 min-w-8 flex-1 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,transform] duration-100 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/40 coarse:h-10 coarse:min-w-10 ${
                open ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
              }`}
            >
              <Icon aria-hidden="true" className="block size-[18px] shrink-0" />
              {section.id === "inbox" ? (
                <InboxBadge counts={inbox} className="pointer-events-none absolute top-0 left-1/2 ml-0.5" />
              ) : null}
            </Link>
          </Tip>
        );
      })}
    </nav>
  );
}
