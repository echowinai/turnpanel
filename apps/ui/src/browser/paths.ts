/** The address of a job's browser view: the space's browser in the main area, opened on the job's tab. */
export function jobBrowserPath(spaceId: string, jobId: string, tabId?: string): string {
  const base = `/spaces/${spaceId}/jobs/${jobId}/browser`;
  return tabId ? `${base}?tab=${encodeURIComponent(tabId)}` : base;
}
