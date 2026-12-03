import { ArrowTopRightOnSquareIcon, GlobeAltIcon, XMarkIcon } from "@heroicons/react/24/outline";
import type { BrowserLiveState } from "@turnpanel/api/browser-live";
import { useNavigate } from "react-router";
import { jobBrowserPath } from "../browser/paths";
import { type BrowserTab, tabLabel } from "../browser/useBrowserLive";
import { closeTabBlocked, workingTabId } from "../browser/useBrowserTabs";
import { SubRow, type SubRowDot } from "./SubRow";

/** What a tab's dot says: the job is waiting for a person in it, or is working in it, or nothing. */
export function tabDot(
  state: BrowserLiveState,
  jobId: string,
  tabId: string,
): { dot: SubRowDot; word: string | undefined } {
  if (state.handoff?.jobId === jobId) return { dot: "attention", word: "Needs you" };
  if (workingTabId(state, jobId) === tabId) return { dot: "running", word: "Working" };
  return { dot: "none", word: undefined };
}

/**
 * One tab a job has open in the space's browser, as a compact row under the job (v1's browser tab row): a globe,
 * the page's title else its host, and a dot while the job acts in it. It opens the job's browser view.
 */
export function BrowserTabRow({
  spaceId,
  jobId,
  tab,
  state,
  closeTab,
  onNavigate,
}: {
  spaceId: string;
  jobId: string;
  tab: BrowserTab;
  state: BrowserLiveState;
  closeTab: (tabId: string) => void;
  onNavigate?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const to = jobBrowserPath(spaceId, jobId, tab.tabId);
  const { dot, word } = tabDot(state, jobId, tab.tabId);
  const blocked = closeTabBlocked(state);
  const label = tabLabel(tab);
  return (
    <SubRow
      kind="browser-tab"
      id={tab.tabId}
      to={to}
      label={label}
      title={tab.url && tab.url !== "about:blank" ? `${label}\n${tab.url}` : label}
      icon={<GlobeAltIcon />}
      dot={dot}
      dotWord={word}
      onNavigate={onNavigate}
      menuLabel="Browser tab actions"
      items={(close) => [
        {
          kind: "action",
          id: "open",
          label: "Open",
          icon: ArrowTopRightOnSquareIcon,
          onSelect: () => {
            close();
            navigate(to);
            onNavigate?.();
          },
        },
        {
          kind: "action",
          id: "close-tab",
          label: "Close tab",
          icon: XMarkIcon,
          disabled: blocked !== null,
          title: blocked ?? undefined,
          onSelect: () => {
            close();
            closeTab(tab.tabId);
          },
        },
      ]}
    />
  );
}
