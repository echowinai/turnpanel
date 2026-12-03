import { XMarkIcon } from "@heroicons/react/24/outline";
import { Dialog } from "radix-ui";
import { Link } from "react-router";
import { floatLayer, IconButton } from "../design/button";
import {
  isDesktopBinding,
  isMac,
  keyLabels,
  NATIVE_KEYS,
  SHORTCUT_GROUPS,
  SHORTCUTS,
  type ShortcutDef,
} from "./shortcuts";

function Keys({ binding, mac }: { binding: string; mac: boolean }) {
  return (
    <span className="flex shrink-0 gap-1">
      {keyLabels(binding, mac).map((k, i) => (
        <kbd
          key={i}
          className="min-w-6 rounded-xs bg-well px-1.5 text-center font-mono text-micro text-ink-muted"
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

function Row({ def, mac }: { def: ShortcutDef; mac: boolean }) {
  return (
    <li className="flex min-h-9 items-center gap-3 py-1.5 text-ui">
      <span className="min-w-0 flex-1">
        {def.label}
        {def.emptyInput ? (
          <span className="block text-micro text-ink-subtle">Available in empty text fields.</span>
        ) : null}
      </span>
      <span className="flex flex-wrap items-center justify-end gap-1.5">
        {def.keys.map((binding) => (
          <span key={binding} className="flex items-center gap-1">
            <Keys binding={binding} mac={mac} />
            {isDesktopBinding(binding) ? <span className="text-micro text-ink-subtle">Desktop</span> : null}
          </span>
        ))}
        {def.keys.length === 0 ? <span className="text-micro text-ink-subtle">Not set</span> : null}
      </span>
    </li>
  );
}

/** The keyboard shortcuts, read from the registry, with the labels for this computer. */
export function ShortcutsSheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const mac = isMac();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          className={`${floatLayer} pop-in fixed left-1/2 top-[8vh] z-50 flex max-h-[84vh] w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 flex-col rounded-lg p-4 max-sm:bottom-0 max-sm:left-0 max-sm:top-auto max-sm:w-full max-sm:translate-x-0 max-sm:rounded-b-none`}
        >
          <div className="flex items-center justify-between">
            <Dialog.Title className="font-display text-h3 font-semibold">Keyboard shortcuts</Dialog.Title>
            <Dialog.Close asChild>
              <IconButton label="Close shortcuts">
                <XMarkIcon aria-hidden="true" className="size-6" />
              </IconButton>
            </Dialog.Close>
          </div>
          <Link
            to="/settings/shortcuts"
            onClick={() => onOpenChange(false)}
            className="self-start text-ui text-splash-ink hover:underline"
          >
            Configure shortcuts
          </Link>
          <div className="mt-2 grid min-h-0 gap-x-8 overflow-y-auto sm:grid-cols-2">
            {SHORTCUT_GROUPS.map((group) => {
              const defs = SHORTCUTS.filter((s) => s.group === group);
              if (defs.length === 0) return null;
              return (
                <section key={group} aria-label={group} className="pb-3">
                  <h3 className="pb-1 pt-3 text-micro font-semibold text-ink-subtle">{group}</h3>
                  <ul>
                    {defs.map((def) => (
                      <Row key={def.id} def={def} mac={mac} />
                    ))}
                  </ul>
                </section>
              );
            })}
            <section aria-label="Handled by the browser or dialogs" className="pb-3">
              <h3 className="pb-1 pt-3 text-micro font-semibold text-ink-subtle">Also works</h3>
              <ul>
                {NATIVE_KEYS.map((n) => (
                  <li key={n.label} className="flex min-h-9 items-center gap-3 py-1.5 text-ui">
                    <span className="min-w-0 flex-1">{n.label}</span>
                    <span className="font-mono text-micro text-ink-subtle">
                      {n.keys.replaceAll("Mod", mac ? "⌘" : "Ctrl")}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
