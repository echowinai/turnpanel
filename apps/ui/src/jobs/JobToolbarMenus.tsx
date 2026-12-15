import {
  ChevronDownIcon,
  ClipboardDocumentIcon,
  FolderIcon,
  FolderOpenIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { Dialog, Popover } from "radix-ui";
import { type ComponentProps, type ReactNode, useState } from "react";
import type { ToolOutput } from "../api/tools";
import type { JobPermission } from "../composer/job-slots";
import { PermissionList, type PermissionOption, usePermissionChoice } from "../composer/PermissionControl";
import { usePhoneComposer } from "../composer/Region";
import { floatLayer, menuItem } from "../design/button";
import { copyText } from "../design/clipboard";
import { ActiveBadge } from "../harnesses/accounts-live";
import { savedAccountName } from "../people/SavedAccounts";

type SavedAccount = ToolOutput<"accounts.list">["items"][number];

export type PillTone = "warning" | "accent" | undefined;

/** A toolbar pill's face: a quiet rounded pill, warning or accent tinted, with how it gives way when room runs out. */
export function pillClass(tone: PillTone, sizing: string): string {
  return `inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-full border px-2 ${sizing} ${
    tone === "warning"
      ? "border-[color-mix(in_oklab,var(--color-warning)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-warning)_12%,var(--color-sheet))] text-warning-ink"
      : tone === "accent"
        ? "border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))] text-accent-deep"
        : "border-line bg-well/80"
  }`;
}

/** What a pill that opens a menu adds: a pointer, a hover wash and a focus ring, so it reads as a control. */
const PILL_BUTTON =
  "cursor-pointer transition-colors duration-[140ms] hover:bg-wash focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 data-[state=open]:bg-wash";

/** A pill that opens a menu: the pill's face with a chevron at its end. */
function PillButton({
  tone,
  sizing,
  children,
  className,
  ...rest
}: { tone: PillTone; sizing: string; children: ReactNode } & ComponentProps<"button">) {
  return (
    <button
      type="button"
      {...rest}
      className={`${pillClass(tone, sizing)} ${PILL_BUTTON} ${className ?? ""}`}
    >
      {children}
      <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
    </button>
  );
}

/**
 * Where a top-bar pill's menu opens: under the pill as a popover, or on a phone as a bottom sheet over a scrim, above
 * every other layer (the composer's own sheet and popovers included), so nothing hides it. Escape, the scrim or a
 * choice closes it, and focus goes back to the pill.
 */
function ChipMenu({
  title,
  trigger,
  children,
}: {
  /** The menu's name, and the sheet's heading on a phone. */
  title: string;
  trigger: ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const phone = usePhoneComposer();
  const close = () => setOpen(false);
  if (phone)
    return (
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="fade-in fixed inset-0 z-[110] bg-scrim" />
          <Dialog.Content
            aria-describedby={undefined}
            className={`${floatLayer} pop-in fixed inset-x-0 bottom-0 z-[110] flex max-h-[82dvh] flex-col gap-2 overflow-y-auto overscroll-contain rounded-t-lg px-3 pt-2 pb-[calc(1rem+var(--safe-bottom,0px))] focus:outline-none dark:bg-well`}
          >
            <div aria-hidden="true" className="mx-auto mb-1 h-1 w-9 rounded-full bg-line" />
            <Dialog.Title className="px-3 font-display text-ui font-semibold text-ink">{title}</Dialog.Title>
            {children(close)}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    );
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label={title}
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className={`${floatLayer} pop-in z-[100] flex max-h-[min(28rem,var(--radix-popover-content-available-height))] w-[320px] flex-col gap-1 overflow-y-auto rounded-md p-1.5 dark:bg-well`}
        >
          <p className="px-3 pt-1.5 pb-1 text-micro font-semibold text-ink-subtle">{title}</p>
          {children(close)}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A quiet line at the foot of a menu. */
function MenuNote({ children, tone }: { children: ReactNode; tone?: "warning" }) {
  return (
    <p
      className={`px-3 pt-1 pb-1.5 text-micro leading-snug ${tone ? "text-warning-ink" : "text-ink-subtle"}`}
    >
      {children}
    </p>
  );
}

/**
 * The permission mode pill as a menu (ticket #226): the harness's modes with what each means, the current one
 * ticked, choosing through the same rule and confirmation as the composer's shield (`useJobPermission`,
 * `usePermissionChoice`). In `compact` form it is only the shield, for the phone's one line.
 */
export function PermissionPillMenu({
  modes,
  mode,
  permission,
  confirmScope,
  compact = false,
}: {
  modes: readonly PermissionOption[];
  mode: PermissionOption;
  permission: JobPermission & { onChange: (mode: string) => void };
  confirmScope: string;
  compact?: boolean;
}) {
  const { choose, ui } = usePermissionChoice({ value: mode.id, onChange: permission.onChange, confirmScope });
  const risky = mode.risk === "high";
  const anyRisky = modes.some((m) => m.risk === "high");
  const Icon = risky ? ShieldExclamationIcon : ShieldCheckIcon;
  const title = `Permission mode: ${mode.label}. ${mode.description}`;
  return (
    <>
      <ChipMenu
        title="Permission mode"
        trigger={
          compact ? (
            <button
              type="button"
              aria-label={`Permission mode: ${mode.label}`}
              aria-haspopup="dialog"
              title={title}
              className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-wash focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 coarse:size-8 ${risky ? "text-warning-ink" : "text-ink-muted"}`}
            >
              <Icon aria-hidden="true" className="size-3.5" />
            </button>
          ) : (
            <PillButton
              tone={risky ? "warning" : undefined}
              sizing="shrink-0"
              title={title}
              aria-label={`Permission mode: ${mode.label}`}
              aria-haspopup="dialog"
            >
              <Icon aria-hidden="true" className="size-3.5 shrink-0" />
              <span>{mode.label}</span>
            </PillButton>
          )
        }
      >
        {(close) => (
          <>
            <PermissionList
              modes={modes}
              value={mode.id}
              onPick={(m) => {
                close();
                choose(m);
              }}
            />
            {anyRisky ? (
              <MenuNote tone="warning">
                In a mode marked Acts without asking, the agent runs commands and edits files without asking
                you first.
              </MenuNote>
            ) : null}
            {permission.note ? <MenuNote>{permission.note}</MenuNote> : null}
          </>
        )}
      </ChipMenu>
      {ui}
    </>
  );
}

/**
 * The account pill as a menu, for your own job when you keep more than one account with its harness (harnesses.md
 * §6, "Several accounts"): the one in use marked Active, and the others to switch to (`accounts.switch`).
 */
export function AccountPillMenu({
  harnessLabel,
  text,
  title,
  avatar,
  accounts,
  onSwitch,
  busy,
}: {
  harnessLabel: string;
  text: string;
  title: string;
  avatar: ReactNode;
  accounts: readonly SavedAccount[];
  onSwitch: (accountId: string) => void;
  busy: boolean;
}) {
  return (
    <ChipMenu
      title={`Your ${harnessLabel} account`}
      trigger={
        <PillButton
          tone={undefined}
          sizing="min-w-[4.5rem] shrink"
          title={title}
          aria-label={`Account: ${text}`}
          aria-haspopup="dialog"
        >
          {avatar}
          <span className="truncate">{text}</span>
        </PillButton>
      }
    >
      {(close) => (
        <>
          <ul aria-label={`Your ${harnessLabel} accounts`} className="flex flex-col gap-0.5">
            {accounts.map((a) => {
              const name = savedAccountName(a);
              const detail = a.name && a.accountLabel ? a.accountLabel : null;
              return (
                <li key={a.id} aria-current={a.active ? "true" : undefined}>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={a.active ? `${name}, in use` : `Use ${name}`}
                    onClick={() => {
                      close();
                      if (!a.active) onSwitch(a.id);
                    }}
                    className={`${menuItem} h-auto min-h-9 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/50`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate" title={name}>
                        {name}
                      </span>
                      {detail ? (
                        <span className="block truncate text-micro text-ink-subtle">{detail}</span>
                      ) : null}
                    </span>
                    {a.active ? <ActiveBadge /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
          <MenuNote>
            Switches the account all your {harnessLabel} jobs use: new jobs at once, this one when{" "}
            {harnessLabel} next starts for it.
          </MenuNote>
        </>
      )}
    </ChipMenu>
  );
}

/**
 * The folder pill as a menu: its whole path, Copy path and Open in Files. A job keeps the folder it started in, so
 * it can't be changed here; the menu says so.
 */
export function FolderPillMenu({ path, onOpen }: { path: string; onOpen?: (() => void) | undefined }) {
  return (
    <ChipMenu
      title="Working folder"
      trigger={
        <PillButton
          tone={undefined}
          sizing="min-w-[4.5rem] shrink"
          title={`Folder: ${path}`}
          aria-label={`Folder: ${path}`}
          aria-haspopup="dialog"
        >
          <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="max-w-[24ch] truncate font-mono">{path}</span>
        </PillButton>
      }
    >
      {(close) => (
        <>
          <p className="mx-1.5 mb-1 rounded-sm bg-well px-2.5 py-1.5 font-mono text-micro break-all text-ink">
            {path}
          </p>
          <button
            type="button"
            className={`${menuItem} focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/50`}
            onClick={() => {
              close();
              void copyText(path, "Path");
            }}
          >
            <ClipboardDocumentIcon aria-hidden="true" className="size-5 text-ink-muted" />
            Copy path
          </button>
          {onOpen ? (
            <button
              type="button"
              className={`${menuItem} focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/50`}
              onClick={() => {
                close();
                onOpen();
              }}
            >
              <FolderOpenIcon aria-hidden="true" className="size-5 text-ink-muted" />
              Open in Files
            </button>
          ) : null}
          <MenuNote>A job keeps the folder it started in. Start a new job to work in another.</MenuNote>
        </>
      )}
    </ChipMenu>
  );
}
