import { ArrowPathIcon, PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useEffect, useState } from "react";
import { Button, IconButton } from "../design/button";
import { Group, Page, SettingRow, SettingsList } from "../design/kit";
import {
  bindingFromEvent,
  bindingTakenBy,
  defaultKeys,
  formatBinding,
  isDesktopBinding,
  isModifierKey,
  loadShortcutOverrides,
  SHORTCUT_GROUPS,
  SHORTCUTS,
  SHORTCUTS_CHANGED,
  type ShortcutId,
  sameBinding,
  saveShortcutOverrides,
  shortcut,
} from "../shell/shortcuts";

export function ShortcutSettings() {
  const [overrides, setOverrides] = useState(loadShortcutOverrides);
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const update = () => {
      setOverrides(loadShortcutOverrides());
    };
    window.addEventListener(SHORTCUTS_CHANGED, update);
    return () => window.removeEventListener(SHORTCUTS_CHANGED, update);
  }, []);

  const setBindings = (id: ShortcutId, keys: readonly string[]) => {
    const next = { ...overrides };
    const defaults = defaultKeys(id);
    if (keys.length === defaults.length && keys.every((key, index) => key === defaults[index])) {
      delete next[id];
    } else {
      next[id] = keys;
    }
    saveShortcutOverrides(next);
    setOverrides(next);
  };

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.getModifierState("AltGraph")) return;
      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        setRecording(null);
        setMessage("");
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (isModifierKey(event.key) || event.repeat) return;
      if (event.key === "Escape") {
        setRecording(null);
        setMessage("");
        return;
      }
      const result = bindingFromEvent(event);
      if (result.kind === "needModifier") {
        setMessage("Include Command, Control or Alt in the shortcut.");
        return;
      }
      const keys = shortcut(recording).keys;
      if (keys.some((key) => sameBinding(key, result.binding))) {
        setMessage(`${formatBinding(result.binding)} is already assigned to this action.`);
        return;
      }
      const taken = bindingTakenBy(result.binding, recording);
      if (taken) {
        setMessage(`${formatBinding(result.binding)} is already used by "${taken.label}".`);
        return;
      }
      setBindings(recording, [...keys, result.binding]);
      setRecording(null);
      setMessage("");
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recording, overrides]);

  return (
    <Page
      title="Keyboard shortcuts"
      description="Add multiple shortcuts to an action. Your shortcuts apply across spaces in this browser or desktop app."
    >
      <div className="flex flex-col gap-6">
        <div>
          <Button
            size="sm"
            variant="ghost"
            disabled={Object.keys(overrides).length === 0}
            onClick={() => {
              setRecording(null);
              setMessage("");
              saveShortcutOverrides({});
              setOverrides({});
            }}
          >
            <ArrowPathIcon aria-hidden="true" className="size-4" />
            Reset all
          </Button>
        </div>
        {SHORTCUT_GROUPS.map((group) => (
          <Group key={group} title={group}>
            <SettingsList label={group}>
              {SHORTCUTS.filter((def) => def.group === group).map((def) => {
                const active = recording === def.id;
                return (
                  <SettingRow key={def.id} label={def.label}>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
                      {def.keys.map((binding) => (
                        <span
                          key={binding}
                          className="inline-flex items-center gap-1 rounded-sm bg-well pl-2"
                        >
                          <kbd
                            className="font-mono text-ui"
                            title={isDesktopBinding(binding) ? "Desktop app only" : undefined}
                          >
                            {formatBinding(binding)}
                          </kbd>
                          <IconButton
                            label={`Remove ${formatBinding(binding)} from ${def.label}`}
                            disabled={active}
                            onClick={() =>
                              setBindings(
                                def.id,
                                def.keys.filter((key) => key !== binding),
                              )
                            }
                            className="size-9"
                          >
                            <XMarkIcon aria-hidden="true" className="size-4" />
                          </IconButton>
                        </span>
                      ))}
                      <Button
                        size="sm"
                        variant={active ? "tonal" : "ghost"}
                        aria-label={`${active ? "Cancel recording" : "Add shortcut"} for ${def.label}`}
                        onClick={() => {
                          setMessage("");
                          setRecording(active ? null : def.id);
                        }}
                      >
                        <PlusIcon aria-hidden="true" className="size-4" />
                        {active ? "Press keys or Esc" : "Add shortcut"}
                      </Button>
                      {active && message ? (
                        <p role="alert" className="basis-full text-ui text-error-ink">
                          {message}
                        </p>
                      ) : null}
                    </div>
                  </SettingRow>
                );
              })}
            </SettingsList>
          </Group>
        ))}
      </div>
    </Page>
  );
}
