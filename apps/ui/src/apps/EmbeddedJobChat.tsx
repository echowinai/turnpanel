import { lazy, Suspense } from "react";
import { useTool } from "../api/hooks";

const JobView = lazy(() => import("../jobs/JobPage").then((m) => ({ default: m.JobView })));

const skeleton = (
  <div aria-busy="true" className="flex h-full flex-col gap-3 bg-sheet p-4">
    <span className="skeleton ml-auto h-12 w-1/2" />
    <span className="skeleton h-20 w-4/5" />
  </div>
);

/**
 * A job's chat an app embeds (`job.embed`, apps.md section 2), drawn by TurnPanel over the app's frame: the job
 * page's own transcript and composer, so it looks and behaves the same, in the person's theme. The server has already
 * said the job is one this app started. The app never sees what is in it.
 */
export function EmbeddedJobChat({
  spaceId,
  jobId,
  readOnly,
  compact,
}: {
  spaceId: string;
  jobId: string;
  readOnly: boolean;
  compact: boolean;
}) {
  // The shell's list, already loaded: an app can be open outside the space's own routes (the right column).
  const spaces = useTool("spaces.list", {});
  const space = spaces.data?.items.find((s) => s.id === spaceId);
  if (!space) return skeleton;
  return (
    <Suspense fallback={skeleton}>
      <JobView key={jobId} jobId={jobId} space={space} embed={{ readOnly, compact }} />
    </Suspense>
  );
}
