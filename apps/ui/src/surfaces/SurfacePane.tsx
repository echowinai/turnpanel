import {
  ArrowsPointingOutIcon,
  CheckIcon,
  ClipboardDocumentIcon,
  Squares2X2Icon,
  XMarkIcon,
} from "@heroicons/react/20/solid";
import type { Surface as SurfaceDocument, SurfaceLayout } from "@turnpanel/ui-schema";
import { Dialog } from "radix-ui";
import { type ReactNode, useState } from "react";
import { Button, floatLayer } from "../design/button";
import { SurfaceIcon } from "./icons";

export interface SurfacePaneProps {
  title?: string | undefined;
  surfaceId?: string | undefined;
  surface: SurfaceDocument;
  layout: SurfaceLayout;
  canSwitchLayout: boolean;
  onLayoutChange: (layout: SurfaceLayout) => void;
  status: string;
  isError: boolean;
  interactive: boolean;
  children: ReactNode;
}

const SEG_BTN =
  "h-7 rounded-xs px-2.5 text-micro font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:bg-sheet data-[active=true]:font-semibold data-[active=true]:text-ink";

/**
 * Default Generative UI container pane (surfaces.md section 2).
 * Frames tool-emitted surfaces in TurnPanel's Prism Substrate surface hierarchy with optional
 * Single vs Tiled pane switching, Copy, Expand focus dialog, and a reserved status footer.
 */
export function SurfacePane({
  title,
  surfaceId,
  surface,
  layout,
  canSwitchLayout,
  onLayoutChange,
  status,
  isError,
  interactive,
  children,
}: SurfacePaneProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const heading = title || "Interactive view";

  const copySurface = () => {
    void navigator.clipboard
      ?.writeText(JSON.stringify({ ...(surfaceId ? { surfaceId } : {}), title, surface }, null, 2))
      .catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const renderPane = (inModal: boolean) => (
    <div data-surface-pane data-layout={layout} className="tp-surface-pane">
      <div className="tp-surface-pane-head">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-7 shrink-0 items-center justify-center rounded-xs bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
          >
            {surface.icon ? (
              <SurfaceIcon name={surface.icon} className="size-4" />
            ) : (
              <Squares2X2Icon className="size-4" />
            )}
          </span>
          <div className="min-w-0">
            <p className="truncate font-display text-ui font-semibold text-ink">{heading}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {canSwitchLayout ? (
            <fieldset
              aria-label="Pane layout"
              className="m-0 inline-flex gap-0.5 rounded-sm border border-line bg-well p-0.5"
            >
              <button
                type="button"
                data-active={layout === "tiled"}
                aria-pressed={layout === "tiled"}
                onClick={() => onLayoutChange("tiled")}
                className={SEG_BTN}
              >
                Tiled
              </button>
              <button
                type="button"
                data-active={layout === "single"}
                aria-pressed={layout === "single"}
                onClick={() => onLayoutChange("single")}
                className={SEG_BTN}
              >
                Single
              </button>
            </fieldset>
          ) : null}

          <Button size="sm" variant="ghost" onClick={copySurface} aria-label="Copy surface JSON">
            {copied ? <CheckIcon className="size-3.5" /> : <ClipboardDocumentIcon className="size-3.5" />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </Button>

          {inModal ? (
            <Dialog.Close asChild>
              <Button size="sm" variant="neutral">
                <XMarkIcon className="size-3.5" />
                <span>Done</span>
              </Button>
            </Dialog.Close>
          ) : (
            <Button size="sm" variant="neutral" onClick={() => setExpanded(true)} aria-label="Expand surface">
              <ArrowsPointingOutIcon className="size-3.5" />
              <span>Expand</span>
            </Button>
          )}
        </div>
      </div>

      <div className="tp-surface-pane-body">{children}</div>

      {interactive || canSwitchLayout ? (
        <div className="tp-surface-pane-foot text-micro">
          <p
            role={isError ? "alert" : "status"}
            className={`min-h-5 ${isError ? "text-error-ink" : "text-ink-subtle"}`}
          >
            {status || (layout === "tiled" ? "Tiled panes" : "Single pane")}
          </p>
          {surfaceId ? <span className="font-mono text-ink-subtle">{surfaceId}</span> : null}
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      {renderPane(false)}
      <Dialog.Root open={expanded} onOpenChange={setExpanded}>
        <Dialog.Portal>
          <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
          <Dialog.Content
            aria-describedby={undefined}
            className={`${floatLayer} pop-in fixed top-1/2 left-1/2 z-50 max-h-[90vh] w-[min(78rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-lg bg-frame p-4`}
          >
            <Dialog.Title className="sr-only">{heading}</Dialog.Title>
            {renderPane(true)}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
