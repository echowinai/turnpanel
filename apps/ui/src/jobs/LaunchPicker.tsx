import { ChevronDownIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { Popover } from "radix-ui";
import { type Dispatch, type ReactNode, type SetStateAction, useEffect, useRef } from "react";
import { usePhoneComposer } from "../composer/Region";
import { floatLayer } from "../design/button";
import { FormDialog } from "../design/kit";

export type LaunchMenu = { label: string; preview: boolean } | null;

/** A mouse preview never steals focus from the draft. Clicking pins it for interaction. */
export function LaunchPicker({
  label,
  value,
  icon,
  menu,
  change,
  warning,
  aside,
  children,
}: {
  label: string;
  value: string;
  icon: ReactNode;
  menu: LaunchMenu;
  change: Dispatch<SetStateAction<LaunchMenu>>;
  warning?: boolean;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const phone = usePhoneComposer();
  const open = menu?.label === label;
  const preview = open && menu.preview;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const button = useRef<HTMLButtonElement>(null);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), [menu, phone]);
  const pin = () => {
    cancel();
    change({ label, preview: false });
  };
  const close = () => {
    cancel();
    change((current) => (current?.label === label ? null : current));
  };
  const leave = () => {
    cancel();
    if (preview) timer.current = setTimeout(close, 240);
  };
  const trigger = (
    <button
      type="button"
      ref={button}
      aria-label={`${label}: ${value}`}
      data-launch-picker=""
      aria-haspopup="dialog"
      aria-expanded={open}
      className={`inline-flex h-9 max-w-full min-w-0 items-center justify-center gap-1.5 rounded-full px-3 text-ui font-medium transition-colors hover:bg-well aria-expanded:bg-well coarse:h-11 ${warning ? "bg-warning/10 text-warning-ink" : "text-ink-muted hover:text-ink aria-expanded:text-ink"}`}
      onPointerEnter={(e) => {
        cancel();
        if (!phone && e.pointerType === "mouse" && !open && (!menu || menu.preview))
          timer.current = setTimeout(() => change({ label, preview: true }), 180);
      }}
      onPointerLeave={leave}
      onClick={(e) => {
        e.preventDefault();
        if (open && !preview) close();
        else pin();
      }}
    >
      {icon}
      <span className="max-w-44 truncate">{value}</span>
      <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 text-ink-subtle" />
    </button>
  );
  if (phone)
    return (
      <>
        {trigger}
        {open && (
          <FormDialog
            open
            title={label}
            onOpenChange={(next) => {
              if (!next) {
                close();
                button.current?.focus();
              }
            }}
          >
            {aside}
            {children}
            <button
              type="button"
              className="min-h-11 shrink-0 rounded-sm bg-well text-ui font-medium"
              onClick={() => {
                close();
                button.current?.focus();
              }}
            >
              Done
            </button>
          </FormDialog>
        )}
      </>
    );
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && open) close();
      }}
    >
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label={label}
          sideOffset={6}
          collisionPadding={12}
          className={`${floatLayer} pop-in z-40 flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[min(27rem,calc(100vw-1.5rem))] flex-col gap-3 overflow-y-auto overscroll-contain rounded-lg p-4`}
          onOpenAutoFocus={(e) => {
            if (preview) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (e.target instanceof Element && e.target.closest("[data-launch-picker]")) e.preventDefault();
          }}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onEscapeKeyDown={() => {
            if (!preview) button.current?.focus();
          }}
          onPointerEnter={cancel}
          onPointerLeave={leave}
          onPointerDownCapture={() => {
            if (preview) pin();
          }}
          onFocusCapture={() => {
            if (preview) pin();
          }}
        >
          <div className="flex shrink-0 items-center gap-2">
            <h2 className="mr-auto text-ui font-semibold text-ink">{label}</h2>
            {aside}
            <Popover.Close
              aria-label={`Close ${label}`}
              className="grid size-8 place-items-center rounded-sm text-ink-muted hover:bg-wash coarse:size-11"
            >
              <XMarkIcon aria-hidden="true" className="size-4" />
            </Popover.Close>
          </div>
          <div className="shrink-0">{children}</div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
