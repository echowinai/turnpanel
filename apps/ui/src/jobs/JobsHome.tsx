import { useShellLayout } from "../shell/context";
import { JobList } from "./JobList";
import { NewJob } from "./NewJob";

/**
 * What the main area shows when no job is open. Beside the panel (wide windows) the panel already lists the
 * jobs, so the main area is where the next one starts. Without the panel (below 768px) there is no list on
 * screen, so it is the list, with New job at its top. The full, filterable list is `jobs/all`.
 */
export function JobsHome() {
  const { panelInline } = useShellLayout();
  return panelInline ? <NewJob /> : <JobList />;
}
