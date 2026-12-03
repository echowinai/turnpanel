import { Link } from "react-router";
import { Page, Sections } from "../design/kit";
import { AudioSettings } from "../settings/AudioSettings";
import { AboutGroup, UpdatesGroup } from "../settings/UpdatesAbout";
import { AppearanceGroup, InstallGroup } from "./Appearance";

/**
 * Settings that belong to this browser or this desktop app rather than to a space or the workspace (v1's
 * per-machine Settings page): appearance, installing the app, keyboard shortcuts, audio devices, updates and About.
 */
export function DevicePage() {
  return (
    <Page title="This device" description="These choices are kept in this browser and apply to you only.">
      <Sections>
        <AppearanceGroup />
        <InstallGroup />
        <Link to="/settings/shortcuts" className="self-start text-ui text-splash-ink hover:underline">
          Configure keyboard shortcuts
        </Link>
        <AudioSettings />
        <UpdatesGroup />
        <AboutGroup />
      </Sections>
    </Page>
  );
}
