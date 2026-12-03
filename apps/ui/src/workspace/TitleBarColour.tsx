import { settingsTools } from "@turnpanel/api";
import { TITLE_BAR_PRESETS, titleBarVariables } from "@turnpanel/tokens";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { Group, Outcome } from "../design/kit";
import { TitleBar } from "../shell/TitleBar";
import { type Settings, useSave } from "./settings-common";

export function TitleBarColourGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const mayEdit = useCan()("settings.set");
  const [preview, setPreview] = useState<settingsTools.TitleBarColour | null>(null);
  const selected = settings.titleBarColour ?? "default";
  const colour = preview ?? selected;
  return (
    <Group
      title="Title bar colour"
      note={`${settings.variant === "personal" ? "Shared across this instance." : "Shared by everyone in this organization."} Preview a colour, then pick it to save.`}
    >
      <fieldset className="grid grid-cols-3 gap-2 sm:grid-cols-4" aria-label="Title bar colour">
        {settingsTools.TITLE_BAR_COLOURS.map((value) => (
          <button
            type="button"
            key={value}
            aria-pressed={selected === value}
            disabled={!mayEdit || save.isPending}
            onPointerEnter={() => setPreview(value)}
            onPointerLeave={() => setPreview(null)}
            onFocus={() => setPreview(value)}
            onBlur={() => setPreview(null)}
            onClick={() => {
              setPreview(null);
              save.mutate({ titleBarColour: value });
            }}
            className="flex min-h-16 flex-col gap-1 rounded-sm p-2 text-ui hover:bg-wash aria-pressed:ring-2 aria-pressed:ring-primary"
          >
            <span
              aria-hidden="true"
              className="h-6 w-full rounded-xs bg-rail"
              style={{
                ...titleBarVariables(value),
                background: value === "default" ? undefined : "var(--title-bar-background)",
              }}
            />
            {value === "default" ? "Default" : TITLE_BAR_PRESETS[value].name}
          </button>
        ))}
      </fieldset>
      <section aria-label="Title bar preview" className="overflow-hidden rounded-sm">
        <TitleBarPreview colour={colour} />
      </section>
      <Outcome error={save.error} done={save.isSuccess ? "Title bar colour saved." : undefined} />
    </Group>
  );
}

/** The real title bar, with inert controls. Its sample includes a long title and the attention state. */
export function TitleBarPreview({ colour }: { colour: settingsTools.TitleBarColour }) {
  return (
    <div className="title-bar-preview" data-title-bar-colour={colour} style={titleBarVariables(colour)}>
      <div inert>
        <TitleBar
          nav={null}
          searchHint="Ctrl K"
          onSearch={() => {}}
          recentsToggle={<span className="px-2 text-ui text-ink-muted">History</span>}
          openJob={{
            title: "Review the garden shop launch plan and prepare the next release",
            status: "waiting",
          }}
          previewColour={colour}
        />
      </div>
    </div>
  );
}
