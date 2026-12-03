import {
  ArrowRightStartOnRectangleIcon,
  ArrowTopRightOnSquareIcon,
  ArrowUpCircleIcon,
  ClockIcon,
  Cog6ToothIcon,
  ComputerDesktopIcon,
  MapIcon,
  UserCircleIcon,
} from "@heroicons/react/24/outline";
import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { isAdminRole, type Me } from "../auth/session";
import { TurnPanelMark } from "../auth/turnpanel";
import { PersonAvatar } from "../design/avatar";
import { floatLayer, menuItem } from "../design/button";
import { type DotLook, StatusDot } from "../design/status-dot";
import { Tip } from "../design/tip";
import { UpdateDot, useAppUpdate } from "../settings/app-update";
import { requestWalkthrough } from "../setup/tour";
import { BELOW_MD } from "../shell/frame-layout";
import { useMedia } from "../shell/persist";
import { ACTIVITY_PATH, settingsPath } from "../spaces/workspace-pages";

type TunnelState = ToolOutput<"tunnel.status">["state"];

const TUNNEL_LINE: Record<TunnelState, { word: string; dot: DotLook }> = {
  off: { word: "Off", dot: "off" },
  downloading: { word: "Connecting", dot: "running" },
  starting: { word: "Connecting", dot: "running" },
  connected: { word: "On", dot: "ok" },
  disconnected: { word: "Needs attention", dot: "attention" },
  error: { word: "Needs attention", dot: "attention" },
  not_front_door: { word: "Runs on another node", dot: "none" },
};

const statusRow =
  "flex min-h-9 w-full items-center gap-2 rounded-xs px-3 py-1.5 text-ui text-ink outline-none data-[highlighted]:bg-wash hover:bg-wash";

/** The two lines that matter most to a new workspace, as links into their Settings sections (admins only). */
export function StatusLines({ onNavigate }: { onNavigate?: (() => void) | undefined }) {
  const account = useTool("account.get", {});
  const tunnel = useTool("tunnel.status", {}, { refetchInterval: 10_000 });
  const a = account.data;
  const t = tunnel.data;
  const tunnelLine = t ? (t.enabled ? TUNNEL_LINE[t.state] : TUNNEL_LINE.off) : null;
  return (
    <div className="mb-1 flex flex-col rounded-sm bg-well p-1">
      <DropdownMenu.Item asChild>
        <Link to={settingsPath("account")} onClick={onNavigate} className={statusRow}>
          <StatusDot look={a?.connected ? "ok" : "off"} small />
          <span className="min-w-0 flex-1">
            <span className="block text-micro text-ink-subtle">TurnPanel account</span>
            <span className="block truncate">
              {!a ? "Checking" : a.connected ? `Connected${a.plan ? `, ${a.plan}` : ""}` : "Not connected"}
            </span>
          </span>
          {a && !a.connected ? <span className="text-micro font-medium text-splash-ink">Connect</span> : null}
        </Link>
      </DropdownMenu.Item>
      <DropdownMenu.Item asChild>
        <Link to={settingsPath("remote")} onClick={onNavigate} className={statusRow}>
          <StatusDot look={tunnelLine?.dot ?? "off"} small />
          <span className="min-w-0 flex-1">
            <span className="block text-micro text-ink-subtle">Tunnel</span>
            <span className="block truncate">
              {!tunnelLine
                ? "Checking"
                : t?.enabled && t.state === "connected" && t.address
                  ? t.address
                  : tunnelLine.word}
            </span>
          </span>
        </Link>
      </DropdownMenu.Item>
    </div>
  );
}

/**
 * Pages on TurnPanel's website for the person signed in with TurnPanel (screens.md section 1): their TurnPanel account, and on
 * a TurnPanel Cloud computer, managing the computer for the person whose account it belongs to. They open in a new
 * tab (in the desktop app, the browser). Nothing shows without a linked account or pages from the account readout.
 */
export function TurnPanelPages({ onNavigate }: { onNavigate?: (() => void) | undefined }) {
  const link = useTool("people.turnpanelLink", {});
  const pages = link.data?.linked ? link.data.pages : undefined;
  if (!pages?.account) return null;
  const page = (href: string, text: string, icon: ReactNode) => (
    <DropdownMenu.Item asChild>
      <a href={href} target="_blank" rel="noreferrer noopener" onClick={onNavigate} className={menuItem}>
        {icon}
        <span className="min-w-0 flex-1 truncate">{text}</span>
        <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4 text-ink-subtle" />
        <span className="sr-only">(opens TurnPanel's website)</span>
      </a>
    </DropdownMenu.Item>
  );
  return (
    <>
      {pages.computer
        ? page(
            pages.computer,
            "Manage this computer",
            <ComputerDesktopIcon aria-hidden="true" className="size-5 text-ink-muted" />,
          )
        : null}
      {page(pages.account, "TurnPanel account", <TurnPanelMark className="size-5 text-ink-muted" />)}
      <DropdownMenu.Separator className="my-1 h-px bg-line" />
    </>
  );
}

/** The person's avatar and the menu behind it (screens.md section 1). */
export function WorkspaceMenu({
  me,
  expanded,
  onSignOut,
  onNavigate,
}: {
  me: Me;
  expanded: boolean;
  onSignOut?: (() => void) | undefined;
  onNavigate?: () => void;
}) {
  const mobile = useMedia(BELOW_MD);
  const admin = isAdminRole(me.role);
  const update = useAppUpdate().found;
  const label = `Organization menu, ${me.name || me.email || "You"}${update ? ", update available" : ""}`;
  const trigger = (
    <DropdownMenu.Trigger
      aria-label={label}
      data-rail-tile={expanded ? undefined : ""}
      className={`flex items-center gap-3 rounded-sm hover:bg-wash ${expanded ? "h-12 w-full px-3" : "size-10 justify-center"}`}
    >
      <span className="relative shrink-0">
        <PersonAvatar name={me.name || me.email || "You"} id={me.id} image={me.image} className="!size-10" />
        {update ? <UpdateDot className="absolute -right-0.5 -top-0.5" /> : null}
      </span>
      {expanded ? (
        <span className="min-w-0 flex-1 truncate text-left text-ui text-ink">
          {me.name || me.email || "You"}
        </span>
      ) : null}
    </DropdownMenu.Trigger>
  );
  const item = (to: string, text: string, Icon: typeof UserCircleIcon) => (
    <DropdownMenu.Item asChild>
      <Link to={to} onClick={onNavigate} className={menuItem}>
        <Icon aria-hidden="true" className="size-5 text-ink-muted" />
        {text}
      </Link>
    </DropdownMenu.Item>
  );
  return (
    <DropdownMenu.Root>
      {expanded ? trigger : <Tip label="Organization menu">{trigger}</Tip>}
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          side={expanded ? "top" : "right"}
          align="end"
          sideOffset={8}
          className={`${floatLayer} pop-in z-[80] w-64 rounded-md p-1.5`}
        >
          <DropdownMenu.Item asChild>
            <Link
              to={`/people/${me.id}`}
              onClick={onNavigate}
              className={`${menuItem} mb-1 h-auto gap-3 py-2`}
            >
              <PersonAvatar
                name={me.name || me.email || "You"}
                id={me.id}
                image={me.image}
                className="!size-9"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui font-semibold">{me.name || me.email || "You"}</span>
                {me.email ? (
                  <span className="block truncate text-micro text-ink-subtle">{me.email}</span>
                ) : null}
              </span>
            </Link>
          </DropdownMenu.Item>
          {admin ? <StatusLines onNavigate={onNavigate} /> : null}
          {update ? (
            <DropdownMenu.Item asChild>
              <Link to={settingsPath("updates")} onClick={onNavigate} className={menuItem}>
                <ArrowUpCircleIcon aria-hidden="true" className="size-5 text-splash-ink" />
                <span className="min-w-0 flex-1">
                  <span className="block">Update available</span>
                  <span
                    className="block truncate font-mono text-micro text-ink-subtle tabular-nums"
                    title={update.version}
                  >
                    {update.version}
                  </span>
                </span>
              </Link>
            </DropdownMenu.Item>
          ) : null}
          <TurnPanelPages onNavigate={onNavigate} />
          {item(settingsPath("profile"), "Profile", UserCircleIcon)}
          {item("/settings", "Settings", Cog6ToothIcon)}
          {item(ACTIVITY_PATH, "Activity across spaces", ClockIcon)}
          {!mobile ? (
            <DropdownMenu.Item
              className={menuItem}
              onSelect={() => {
                onNavigate?.();
                // After the menu has closed, so the tour doesn't start under it.
                setTimeout(requestWalkthrough, 0);
              }}
            >
              <MapIcon aria-hidden="true" className="size-5 text-ink-muted" />
              Take the tour
            </DropdownMenu.Item>
          ) : null}
          {onSignOut ? (
            <DropdownMenu.Item className={menuItem} onSelect={onSignOut}>
              <ArrowRightStartOnRectangleIcon aria-hidden="true" className="size-5 text-ink-muted" />
              Sign out
            </DropdownMenu.Item>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
