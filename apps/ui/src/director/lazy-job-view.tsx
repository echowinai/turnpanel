import { lazy } from "react";

/** The job view, loaded when the Director page first needs it (as an app's embedded chat does). */
export const lazyJobView = lazy(() =>
  import("../jobs/JobPage").then((m) => ({ default: m.JobConversation })),
);
