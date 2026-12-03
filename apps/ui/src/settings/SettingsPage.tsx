import { Link, Navigate, useParams } from "react-router";
import { useCan } from "../api/capabilities";
import { useSession } from "../auth/session";
import { Callout, Sections } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { isWide, SettingsLayout } from "../design/SettingsLayout";
import { PortsPage } from "../ports/PortsPage";
import { HostBanner, onHost } from "../spaces/HostMarker";
import { useSpace } from "../spaces/SpaceLayout";
import { BrowserSettings } from "./BrowserSettings";
import { ExtensionsSettings } from "./Extensions";
import { FoldersSettings } from "./Folders";
import { GeneralSettings } from "./General";
import { HarnessSyncSettings } from "./HarnessSync";
import { IntegrationsSettings } from "./Integrations";
import { MigrateSettings } from "./Migrate";
import { ModelsSettings } from "./ModelsSettings";
import { NetworkSettings } from "./Network";
import { PeopleSettings } from "./People";
import { DangerSettings, PlacementSettings } from "./PlacementDanger";
import { RuntimeSettings } from "./Runtime";
import { KeysSettings } from "./Secrets";
import { groupsFor, type SettingsSectionId, sectionsFor } from "./sections";
import { ToolsSettings } from "./Tools";
import { WebSearchSettings } from "./WebSearch";

function Body({ id }: { id: SettingsSectionId }) {
  const space = useSpace();
  switch (id) {
    case "general":
      return <GeneralSettings />;
    case "people":
      return <PeopleSettings />;
    case "runtime":
      return <RuntimeSettings />;
    case "tools":
      return (
        <>
          <ToolsSettings />
          <HarnessSyncSettings />
        </>
      );
    case "models":
      return <ModelsSettings />;
    case "folders":
      return <FoldersSettings />;
    case "ports":
      return <PortsPage />;
    case "network":
      return <NetworkSettings />;
    case "browser":
      return <BrowserSettings />;
    case "web":
      return <WebSearchSettings />;
    case "integrations":
      return <IntegrationsSettings />;
    case "extensions":
      return <ExtensionsSettings />;
    case "keys":
      return <KeysSettings />;
    case "placement":
      return <PlacementSettings />;
    case "migrate":
      return <MigrateSettings />;
    case "danger":
      return <DangerSettings />;
    case "automations":
      return (
        <div className="flex flex-col gap-3">
          <p className="text-ui text-ink-muted">Computer's automations each keep their own settings.</p>
          <Link to={`/spaces/${space.id}/automations`} className={`${buttonLinkClass("neutral")} self-start`}>
            Open automations
          </Link>
        </div>
      );
  }
}

/** Space settings (screens.md §5): the same layout as Settings, with the space's sections in groups. */
export function SettingsPage() {
  const space = useSpace();
  const can = useCan(space);
  const session = useSession();
  const { section: asked } = useParams();
  // Harnesses was called Tools; its address still works.
  const section = asked === "github" ? "integrations" : asked === "harnesses" ? "tools" : asked;
  // Migrate is for organization admins (space-migration.md section 2), as is Web search's reading.
  const all = sectionsFor(space).filter(
    (s) =>
      (s.id !== "web" || can("web.settings.get")) &&
      (s.id !== "migrate" || can("space.migrate")) &&
      (s.id !== "ports" || can("ports.list")),
  );
  const current = all.find((s) => s.id === section);
  const base = `/spaces/${space.id}/settings`;
  if (asked === "github") return <Navigate to={`${base}/integrations`} replace />;
  if (!current && !session.isPending && (section || isWide()))
    return <Navigate to={`${base}/${all[0]?.id ?? "general"}`} replace />;
  return (
    <>
      {onHost(space) ? <HostBanner space={space} /> : null}
      <SettingsLayout
        title="Settings"
        groups={groupsFor(all)}
        basePath={base}
        section={current}
        banner={
          space.role === "viewer" ? (
            <Callout tone="info">You can look at these settings. Changing them needs more access.</Callout>
          ) : null
        }
      >
        {current ? (
          <Sections>
            <Body id={current.id} />
          </Sections>
        ) : null}
      </SettingsLayout>
    </>
  );
}
