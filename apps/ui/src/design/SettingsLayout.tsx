import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { type ComponentType, createContext, type ReactNode, type SVGProps, useContext } from "react";
import { Link, NavLink } from "react-router";

export interface LayoutSection {
  id: string;
  label: string;
  description: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** Drawn as a warning (the space's Danger zone). */
  tone?: "danger";
  /** A splash dot after the label: something new waits there, such as an update. */
  dot?: boolean;
}

export interface LayoutGroup {
  /** Null for a section that stands alone. */
  label: string | null;
  sections: LayoutSection[];
}

const Embedded = createContext(false);

/** True inside a settings section, where the layout already shows the title and description. */
export const useEmbedded = () => useContext(Embedded);

/** Whether the viewport is wide enough for the list and the section side by side (below it, one at a time). */
export function isWide(): boolean {
  return typeof window.matchMedia !== "function" || window.matchMedia("(min-width: 1024px)").matches;
}

/**
 * The layout shared by Settings and space settings (screens.md sections 5 and 7), after v1's Settings: a grouped
 * list of sections with icons on the left; the section's title, one-line description and content on the right.
 * On a phone the list is the first screen and a section opens over it with Back.
 */
export function SettingsLayout({
  title,
  groups,
  basePath,
  section,
  banner,
  children,
}: {
  title: string;
  groups: LayoutGroup[];
  basePath: string;
  /** The open section, if any. */
  section: LayoutSection | undefined;
  banner?: ReactNode;
  children: ReactNode;
}) {
  const open = section !== undefined;
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-[1100px] flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8 lg:flex-row lg:gap-10">
      <nav
        aria-label={`${title} sections`}
        className={`flex shrink-0 flex-col gap-5 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-6rem)] lg:w-60 lg:self-start lg:overflow-y-auto ${open ? "max-lg:hidden" : ""}`}
      >
        <h1 className="font-display text-h2 font-semibold lg:sr-only">{title}</h1>
        {groups.map((g) => (
          <div key={g.label ?? g.sections[0]?.id} className="flex flex-col gap-1">
            {g.label ? (
              <p className="px-3 pb-1 text-micro font-semibold uppercase tracking-wide text-ink-subtle">
                {g.label}
              </p>
            ) : null}
            {g.sections.map((s) => (
              <NavLink
                key={s.id}
                to={`${basePath}/${s.id}`}
                className={({ isActive }) =>
                  `flex min-h-9 items-center gap-3 rounded-sm px-3 py-1.5 text-ui outline-offset-[-2px] coarse:min-h-12 ${
                    isActive
                      ? "font-medium text-ink lg:bg-well"
                      : `${s.tone === "danger" ? "text-error-ink" : "text-ink-muted"} hover:bg-wash hover:text-ink`
                  }`
                }
              >
                <s.icon aria-hidden="true" className="size-5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
                {s.dot ? (
                  <>
                    <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-splash" />
                    <span className="sr-only">, new</span>
                  </>
                ) : null}
                <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-ink-subtle lg:hidden" />
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
      {section ? (
        <div className="flex min-w-0 max-w-[72ch] flex-1 flex-col gap-6">
          <Link
            to={basePath}
            className="-ml-2 flex h-9 coarse:min-h-11 w-fit items-center gap-1 rounded-sm px-2 text-ui text-ink-muted hover:bg-wash hover:text-ink lg:hidden"
          >
            <ChevronLeftIcon aria-hidden="true" className="size-4" />
            {title}
          </Link>
          <header className="flex flex-col gap-1">
            <h2 className="font-display text-h2 font-semibold">{section.label}</h2>
            <p className="max-w-[60ch] text-ui text-ink-muted">{section.description}</p>
          </header>
          {banner}
          <Embedded.Provider value={true}>
            <div className="flex min-w-0 flex-col gap-6">{children}</div>
          </Embedded.Provider>
        </div>
      ) : null}
    </div>
  );
}
