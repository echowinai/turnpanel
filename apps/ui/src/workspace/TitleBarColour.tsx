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
      note={`${settings.variant === "personal" ? "Shared across this instance." : "Shared by everyone in this organization."} Preview a shade, then pick it to save.`}
    >
      <fieldset className="grid grid-cols-3 gap-1.5 sm:grid-cols-5" aria-label="Title bar colour">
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
            className="flex min-h-14 flex-col items-start gap-1.5 rounded-sm p-2 text-micro font-medium text-ink transition-colors duration-100 hover:bg-wash aria-pressed:bg-well aria-pressed:ring-2 aria-pressed:ring-primary"
          >
            <span
              aria-hidden="true"
              className="flex h-6 w-full flex-col overflow-hidden rounded-xs border border-line bg-rail"
              style={titleBarVariables(value)}
            >
              {value === "default" ? null : (
                <span className="h-2 w-full shrink-0" style={{ background: "var(--title-bar-background)" }} />
              )}
            </span>
            <span className="truncate">
              {value === "default" ? "Default" : TITLE_BAR_PRESETS[value].name}
            </span>
          </button>
        ))}
      </fieldset>
      <section
        aria-label="Title bar preview"
        className="overflow-hidden rounded-md border border-line bg-rail pb-2"
      >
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
