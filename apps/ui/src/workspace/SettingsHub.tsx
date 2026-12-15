import { Navigate, useLocation, useParams } from "react-router";
import { useSession } from "../auth/session";
import { usePersonalAccess } from "../auth/turnpanel";
import { BackupsSection } from "../backups/BackupsSettings";
import { isWide, SettingsLayout } from "../design/SettingsLayout";
import { useDeveloperMode } from "../developer/mode";
import { DirectorSettings } from "../director/DirectorSettings";
import { useDirector } from "../director/useDirector";
import { MoveSection } from "../move/MoveSettings";
import { ClearSearchHistory } from "../palette/ClearSearchHistory";
import { GithubIntegrationsLink, GithubSettingsRedirect } from "../people/GithubAccountCard";
import { HarnessAccountsCard } from "../people/HarnessAccountsCard";
import { TurnpanelAccountCard } from "../people/TurnpanelAccountCard";
import { YourProfileCard } from "../people/YourProfileCard";
import { useAppUpdate } from "../settings/app-update";
import { ShortcutSettings } from "../settings/ShortcutSettings";
import { Sheet } from "../shell/Sheet";
import {
  OLD_WORKSPACE_PAGES,
  type SettingsSectionId,
  settingsGroups,
  settingsPath,
} from "../spaces/workspace-pages";
import { UsagePage } from "../usage/UsagePage";
import { AccountPage } from "./Account";
import { AuditPage } from "./Audit";
import { ChatPage } from "./Chat";
import { DeveloperSection } from "./Developer";
import { DevicePage } from "./DevicePage";
import { EmailSection } from "./Email";
import { HealthPage } from "./Health";
import { KeysPage } from "./Keys";
import { ModelsPage } from "./Models";
import { NotificationsPage } from "./Notifications";
import { InstanceSection, OrganizationSection } from "./Organization";
import { PeoplePage } from "./People";
import { PrivacySection } from "./Privacy";
import { RemoteAccessSection } from "./RemoteAccess";
import { ResourcesPage } from "./Resources";
import { SigningInSection } from "./SigningIn";
import { UpdatesAndAboutSection } from "./UpdatesAndAbout";

/** Settings > Profile: your name and photo, your TurnPanel account link and your harness accounts. */
function ProfileSection({ personId }: { personId: string }) {
  // Personal has no accounts to link or sign in with (screens.md section 7, decided 2026-10-30).
  const { personal } = usePersonalAccess();
  return (
    <div className="flex flex-col gap-6">
      <YourProfileCard />
      <ClearSearchHistory />
      {personal ? null : <TurnpanelAccountCard personId={personId} self />}
      <HarnessAccountsCard personId={personId} self />
      {/* The GitHub sign-in jobs and terminals use for gh and git (secrets.md §6), as on the person's page. */}
      <GithubIntegrationsLink />
    </div>
  );
}

function Body({ id, personId }: { id: SettingsSectionId; personId: string }) {
  switch (id) {
    case "usage":
      return <UsagePage />;
    case "profile":
      return <ProfileSection personId={personId} />;
    case "notifications":
      return <NotificationsPage />;
    case "chat":
      return <ChatPage />;
    case "director":
      return <DirectorSettings />;
    case "device":
      return <DevicePage />;
    case "shortcuts":
      return <ShortcutSettings />;
    case "account":
      return <AccountPage />;
    case "remote":
      return <RemoteAccessSection />;
    case "organization":
      return <OrganizationAppearance />;
    case "signing-in":
      return <SigningInSection />;
    case "people":
      return <PeoplePage />;
    case "models":
      return <ModelsPage />;
    case "keys":
      return <KeysPage />;
    case "email":
      return <EmailSection />;
    case "privacy":
      return <PrivacySection />;
    case "updates":
      return <UpdatesAndAboutSection />;
    case "backups":
      return <BackupsSection />;
    case "move":
      return <MoveSection />;
    case "resources":
      return <ResourcesPage />;
    case "health":
      return <HealthPage />;
    case "audit":
      return <AuditPage />;
    case "developer":
      return <DeveloperSection />;
  }
}

/** `/settings/:section` (screens.md section 7): one page with the sections a person may see, in groups. */
export function SettingsHub() {
  const { section } = useParams();
  const me = useSession().data;
  const developer = useDeveloperMode();
  const update = useAppUpdate().found;
  const { personal } = usePersonalAccess();
  const hasDirector = useDirector().data?.available === true;
  if (!me) return <Sheet label="Settings">{null}</Sheet>;
  const groups = settingsGroups(me.role, developer, personal, hasDirector).map((g) => ({
    ...g,
    sections: g.sections.map((s) => (s.id === "updates" && update ? { ...s, dot: true } : s)),
  }));
  if (section === "github") return <GithubSettingsRedirect />;
  const current = groups.flatMap((g) => g.sections).find((s) => s.id === section);
  // A section the person can't see, or none: on a wide window open the first one; on a phone show the list.
  if (!current && (section || isWide())) {
    const first = groups[0]?.sections[0];
    return <Navigate to={settingsPath((first?.id ?? "profile") as SettingsSectionId)} replace />;
  }
  return (
    <Sheet label="Settings">
      <SettingsLayout title="Settings" groups={groups} basePath="/settings" section={current}>
        {current ? <Body id={current.id as SettingsSectionId} personId={me.id} /> : null}
      </SettingsLayout>
    </Sheet>
  );
}

/** `/workspace/<page>`, the old addresses: each opens its section (the query, such as Models' tab, goes along). */
export function OldWorkspaceAddress() {
  const { page = "" } = useParams();
  const { search } = useLocation();
  const target = OLD_WORKSPACE_PAGES[page];
  if (!target) return <Navigate to="/" replace />;
  return <Navigate to={`${settingsPath(target)}${search}`} replace />;
}

function OrganizationAppearance() {
  const { personal } = usePersonalAccess();
  return personal ? <InstanceSection /> : <OrganizationSection />;
}
