import { Button } from "../design/button";
import { useInstallPrompt } from "../design/install-prompt";
import { Callout, Group, RadioGroup, SettingRow, SettingsList } from "../design/kit";
import { type ThemeChoice, useThemeChoice } from "../design/theme";
import { inDesktopShell } from "../shell/desktop";

const OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: ThemeChoice; label: string }[];

const HINTS: Record<ThemeChoice, string> = {
  system: "Follow the operating system's setting.",
  light: "Luminous Pearl light surfaces, always.",
  dark: "Prism Obsidian dark surfaces, always (default).",
};

/** Theme (System, Light or Dark), remembered in this browser, as v1's Settings > Appearance. */
export function AppearanceGroup() {
  const [choice, setChoice] = useThemeChoice();
  return (
    <Group title="Appearance">
      <SettingsList label="Appearance">
        <SettingRow label="Theme" hint={HINTS[choice]}>
          <RadioGroup
            variant="segmented"
            label="Theme"
            value={choice}
            onValueChange={setChoice}
            options={OPTIONS}
          />
        </SettingRow>
      </SettingsList>
    </Group>
  );
}

/** Install TurnPanel as an app: the browser's own prompt where there is one, written steps on iOS. */
export function InstallGroup() {
  const { state, install } = useInstallPrompt();
  if (inDesktopShell() || state.kind === "none") return null;
  return (
    <Group
      title="Install the app"
      note="Open TurnPanel from your home screen or dock, and start it even when you're offline."
    >
      {state.kind === "prompt" ? (
        <SettingsList label="Install">
          <SettingRow label="TurnPanel" hint="Adds it to this device.">
            <Button onClick={() => void install()}>Install</Button>
          </SettingRow>
        </SettingsList>
      ) : (
        <Callout tone="info">
          In Safari, tap Share, then Add to Home Screen, then Add. Other iOS browsers can't install web apps.
        </Callout>
      )}
    </Group>
  );
}
