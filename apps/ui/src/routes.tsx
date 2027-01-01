import { type ComponentType, lazy, type ReactNode, Suspense } from "react";
import type { RouteObject } from "react-router";
import { Navigate } from "react-router";
import { AppSkeleton, ChatSkeleton, PageSkeleton } from "./design/kit";
import { SETUP_MOVE_ROUTE } from "./move/types";
import { Home, ShellGate } from "./shell/Shell";
import { SpaceIndex, SpaceLayout } from "./spaces/SpaceLayout";
import type { SectionId } from "./spaces/sections";

/**
 * A page whose code loads when it is first opened. Pages on the sheet pass the skeleton of their layout, shown while
 * the code arrives; pages before sign-in and setup have their own frame and show nothing meanwhile.
 */
function lazyPage<T extends Record<string, unknown>, K extends keyof T>(
  load: () => Promise<T>,
  pick: K,
  fallback: ReactNode = <PageSkeleton label="Loading the page" />,
): ComponentType {
  const Comp = lazy(() => load().then((m) => ({ default: m[pick] as ComponentType })));
  return function LazyRoute() {
    return (
      <Suspense fallback={fallback}>
        <Comp />
      </Suspense>
    );
  };
}

// Route loaders are kept in one place so hover/focus prefetching warms the exact same chunk.
const loadActivityPage = () => import("./activity/ActivityPage");
const loadAppsPage = () => import("./apps/AppsPage");
const loadAcceptInvite = () => import("./auth/AcceptInvite");
const loadPasswordLink = () => import("./auth/PasswordLink");
const loadForgotPassword = () => import("./auth/ForgotPassword");
const loadResetPassword = () => import("./auth/ResetPassword");
const loadSignIn = () => import("./auth/SignIn");
const loadSignInLink = () => import("./auth/SignInLink");
const loadAutomationDetail = () => import("./automations/AutomationDetail");
const loadAutomationsPage = () => import("./automations/AutomationsPage");
const loadServiceDetail = () => import("./automations/ServiceDetail");
const loadSetupRestore = () => import("./backups/SetupRestore");
const loadDesktopPage = () => import("./DesktopPage");
const loadFilesPage = () => import("./files/FilesPage");
const loadDirectorPage = () => import("./director/DirectorPage");
const loadDomainHelp = () => import("./help/DomainHelp");
const loadInboxPage = () => import("./inbox/InboxPage");
const loadJobList = () => import("./jobs/JobList");
const loadJobPage = () => import("./jobs/JobPage");
const loadJobsHome = () => import("./jobs/JobsHome");
const loadNewJob = () => import("./jobs/NewJob");
const loadMemoryPage = () => import("./memory/MemoryPage");
const loadSetupMove = () => import("./move/SetupMove");
const loadPersonProfile = () => import("./people/PersonProfilePage");
const loadPortsRedirect = () => import("./ports/PortsRedirect");
const loadSettingsPage = () => import("./settings/SettingsPage");
const loadSetupPages = () => import("./setup/pages");
const loadSetupLayout = () => import("./setup/SetupLayout");
const loadSkillsPage = () => import("./skills/SkillsPage");
const loadTerminalPage = () => import("./terminal/TerminalPage");
const loadUsagePage = () => import("./usage/UsagePage");
const loadAllActivity = () => import("./workspace/AllActivity");
const loadImportV1 = () => import("./workspace/ImportV1Page");
const loadSettingsHub = () => import("./workspace/SettingsHub");

const SECTION_LOADERS: Partial<Record<SectionId, () => Promise<unknown>>> = {
  inbox: loadInboxPage,
  jobs: loadNewJob,
  apps: loadAppsPage,
  files: loadFilesPage,
  desktop: loadDesktopPage,
  terminal: loadTerminalPage,
  memory: loadMemoryPage,
  skills: loadSkillsPage,
  automations: loadAutomationsPage,
  activity: loadActivityPage,
  usage: loadUsagePage,
  settings: loadSettingsPage,
};

const prefetched = new Set<() => Promise<unknown>>();
function warm(load: (() => Promise<unknown>) | undefined): void {
  if (!load || prefetched.has(load)) return;
  prefetched.add(load);
  void load().catch(() => prefetched.delete(load));
}

/** Prefetches a space section's route chunk on pointer/focus intent so navigation feels immediate. */
export function prefetchSection(section: SectionId): void {
  warm(SECTION_LOADERS[section]);
}

/** Prefetches the job page chunk (called when hovering a job row in the sidebar). */
export function prefetchJobPage(): void {
  warm(loadJobPage);
}

const ActivityPage = lazyPage(loadActivityPage, "ActivityPage");
const AppsPage = lazyPage(loadAppsPage, "AppsPage");
const AppPage = lazyPage(loadAppsPage, "AppPage", <AppSkeleton label="Opening the app" />);
const AcceptInvite = lazyPage(loadAcceptInvite, "AcceptInvite", null);
const PasswordLink = lazyPage(loadPasswordLink, "PasswordLink", null);
const ForgotPassword = lazyPage(loadForgotPassword, "ForgotPassword", null);
const ResetPassword = lazyPage(loadResetPassword, "ResetPassword", null);
const SignIn = lazyPage(loadSignIn, "SignIn", null);
const SignInLink = lazyPage(loadSignInLink, "SignInLink", null);
const AutomationDetail = lazyPage(loadAutomationDetail, "AutomationDetail");
const NewAutomation = lazyPage(loadAutomationDetail, "NewAutomation");
const ServiceDetail = lazyPage(loadServiceDetail, "ServiceDetail");
const AutomationsPage = lazyPage(loadAutomationsPage, "AutomationsPage");
const SetupRestorePage = lazyPage(loadSetupRestore, "SetupRestorePage", null);
const DesktopPage = lazyPage(loadDesktopPage, "DesktopPage");
const FilesPage = lazyPage(loadFilesPage, "FilesPage");
const DirectorPage = lazyPage(loadDirectorPage, "DirectorPage");
const DomainHelp = lazyPage(loadDomainHelp, "DomainHelp", null);
const InboxPage = lazyPage(loadInboxPage, "InboxPage");
const SpaceInboxPage = lazyPage(loadInboxPage, "SpaceInboxPage");
const JobList = lazyPage(loadJobList, "JobList");
const JobPage = lazyPage(loadJobPage, "JobPage", <ChatSkeleton label="Opening the job" />);
const JobsHome = lazyPage(loadJobsHome, "JobsHome");
const NewJob = lazyPage(loadNewJob, "NewJob");
const MemoryPage = lazyPage(loadMemoryPage, "MemoryPage");
const SetupMovePage = lazyPage(loadSetupMove, "SetupMovePage", null);
const PersonProfilePage = lazyPage(loadPersonProfile, "PersonProfilePage");
const PortsRedirect = lazyPage(loadPortsRedirect, "PortsRedirect");
const SettingsPage = lazyPage(loadSettingsPage, "SettingsPage");
const SetupLayout = lazyPage(loadSetupLayout, "SetupLayout", null);
const WelcomePage = lazyPage(loadSetupPages, "WelcomePage", null);
const OwnerPage = lazyPage(loadSetupPages, "OwnerPage", null);
const MachinePage = lazyPage(loadSetupPages, "MachinePage", null);
const EmailPage = lazyPage(loadSetupPages, "EmailPage", null);
const ReachingPage = lazyPage(loadSetupPages, "ReachingPage", null);
const ModelsPage = lazyPage(loadSetupPages, "ModelsPage", null);
const AgentsPage = lazyPage(loadSetupPages, "AgentsPage", null);
const FirstSpacePage = lazyPage(loadSetupPages, "FirstSpacePage", null);
const SignInPage = lazyPage(loadSetupPages, "SignInPage", null);
const HarnessesPage = lazyPage(loadSetupPages, "HarnessesPage", null);
const DonePage = lazyPage(loadSetupPages, "DonePage", null);
const InvitePage = lazyPage(loadSetupPages, "InvitePage", null);
const ImportPage = lazyPage(loadSetupPages, "ImportPage", null);
const SkillsPage = lazyPage(loadSkillsPage, "SkillsPage");
const TerminalPage = lazyPage(loadTerminalPage, "TerminalPage");
const UsagePage = lazyPage(loadUsagePage, "UsagePage");
const AllActivity = lazyPage(loadAllActivity, "AllActivity");
const ImportV1Page = lazyPage(loadImportV1, "ImportV1Page");
const SettingsHub = lazyPage(loadSettingsHub, "SettingsHub");
const OldWorkspaceAddress = lazyPage(loadSettingsHub, "OldWorkspaceAddress");

/** Every page. Pages that exist only as sections of a space are listed from SECTIONS, so a new one can't be forgotten. */
export const routes: RouteObject[] = [
  { path: "/sign-in", element: <SignIn /> },
  { path: "/password-link", element: <PasswordLink /> },
  { path: "/forgot-password", element: <ForgotPassword /> },
  { path: "/reset-password", element: <ResetPassword /> },
  { path: "/sign-in-link", element: <SignInLink /> },
  { path: "/invite/:token", element: <AcceptInvite /> },
  { path: "/help/domain", element: <DomainHelp /> },
  // Outside the wizard's frame: it runs before there is an organization to set up (backups.md section 7.4).
  { path: "/setup/restore", element: <SetupRestorePage /> },
  { path: SETUP_MOVE_ROUTE, element: <SetupMovePage /> },
  {
    path: "/setup",
    element: <SetupLayout />,
    children: [
      { path: "welcome", element: <WelcomePage /> },
      { path: "owner", element: <OwnerPage /> },
      { path: "machine", element: <MachinePage /> },
      { path: "email", element: <EmailPage /> },
      { path: "reaching", element: <ReachingPage /> },
      { path: "models", element: <ModelsPage /> },
      { path: "agents", element: <AgentsPage /> },
      { path: "first-space", element: <FirstSpacePage /> },
      { path: "sign-in", element: <SignInPage /> },
      { path: "harnesses", element: <HarnessesPage /> },
      { path: "done", element: <DonePage /> },
      { path: "invite", element: <InvitePage /> },
      { path: "import", element: <ImportPage /> },
      { path: "*", element: <Navigate to="/setup" replace /> },
    ],
  },
  {
    element: <ShellGate />,
    children: [
      { index: true, element: <Home /> },
      {
        path: "spaces/:spaceId",
        element: <SpaceLayout />,
        children: [
          { index: true, element: <SpaceIndex /> },
          { path: "inbox", element: <SpaceInboxPage /> },
          { path: "jobs", element: <JobsHome /> },
          { path: "jobs/all", element: <JobList /> },
          { path: "jobs/new", element: <NewJob /> },
          { path: "jobs/:jobId", element: <JobPage /> },
          {
            path: "jobs/:jobId/browser",
            element: <Navigate replace to="../../../desktop" relative="path" />,
          },
          { path: "apps", element: <AppsPage /> },
          { path: "apps/:appId", element: <AppPage /> },
          { path: "files", element: <FilesPage /> },
          { path: "browser", element: <Navigate replace to="../desktop" /> },
          { path: "desktop", element: <DesktopPage /> },
          { path: "terminal", element: <TerminalPage /> },
          { path: "ports", element: <PortsRedirect /> },
          // Integration notices sent before 2026-11-20 linked here; their connections are under Settings.
          { path: "tools", element: <Navigate to="../settings/integrations" relative="path" replace /> },
          { path: "memory", element: <MemoryPage /> },
          { path: "skills", element: <SkillsPage /> },
          { path: "automations", element: <AutomationsPage /> },
          { path: "automations/new", element: <NewAutomation /> },
          { path: "automations/services/:serviceId", element: <ServiceDetail /> },
          { path: "automations/:automationId", element: <AutomationDetail /> },
          { path: "activity", element: <ActivityPage /> },
          { path: "usage", element: <UsagePage /> },
          { path: "settings", element: <SettingsPage /> },
          { path: "settings/:section", element: <SettingsPage /> },
        ],
      },
      { path: "inbox", element: <InboxPage /> },
      { path: "director/*", element: <DirectorPage /> },
      { path: "usage", element: <UsagePage /> },
      { path: "people/:personId", element: <PersonProfilePage /> },
      { path: "settings", element: <SettingsHub /> },
      { path: "settings/developer/import-v1", element: <ImportV1Page /> },
      { path: "settings/:section", element: <SettingsHub /> },
      { path: "workspace/activity", element: <AllActivity /> },
      { path: "workspace/:page", element: <OldWorkspaceAddress /> },
      { path: "*", element: <Navigate to="/" replace /> },
    ],
  },
];
