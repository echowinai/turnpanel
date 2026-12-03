import { useTool } from "../api/hooks";
import {
  Group,
  Loaded,
  Page,
  Sections,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import { usePreferences } from "./preferences";

/** Settings > Chat (screens.md section 7): how a job's chat shows its work, kept for you on every device. */
export function ChatPage() {
  const query = useTool("preferences.get", {}, { staleTime: 60_000 });
  const { setPreferences } = usePreferences();
  return (
    <Page title="Chat">
      <Sections>
        <Loaded
          query={query}
          label="Loading preferences"
          skeleton={<SettingsSkeleton label="Loading preferences" rows={2} />}
        >
          {(p) => (
            <>
              <Group
                title="Tool calls"
                note="Other tool calls stay folded. You can still open or close any call yourself."
              >
                <SettingsList label="Tool calls">
                  <SettingRow
                    label="Show edits and writes expanded"
                    hint="Open the file changes a job makes, so their diffs are in view without a click."
                  >
                    <Switch
                      label="Show edits and writes expanded"
                      checked={p.expandEdits}
                      onCheckedChange={(v) => setPreferences({ expandEdits: v })}
                    />
                  </SettingRow>
                </SettingsList>
              </Group>
              <Group
                title="Suggested replies"
                note="Some harnesses, such as Claude Code, suggest what you might say next when a turn ends. Nothing is sent until you press Send."
              >
                <SettingsList label="Suggested replies">
                  <SettingRow
                    label="Fill in suggested replies"
                    hint="Type the suggestion into an empty message box, selected, ready to send or replace. Off, suggestions aren't shown. A draft is never replaced."
                  >
                    <Switch
                      label="Fill in suggested replies"
                      checked={p.prefillSuggestions}
                      onCheckedChange={(v) => setPreferences({ prefillSuggestions: v })}
                    />
                  </SettingRow>
                </SettingsList>
              </Group>
            </>
          )}
        </Loaded>
      </Sections>
    </Page>
  );
}
