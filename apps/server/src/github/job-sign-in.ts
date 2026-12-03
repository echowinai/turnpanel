import type { githubTools } from "@turnpanel/api";
import type { z } from "zod";
import type { JobService } from "../jobs/job-service.js";
import type { GithubDeviceFlow } from "./device.js";

/** A URL request belongs to a turn; the sign-in belongs to the person and may outlive that turn. */
export async function requestGithubSignIn(input: {
  personId: string;
  spaceId: string;
  jobId: string;
  state: z.infer<typeof githubTools.githubDeviceState>;
  flow: Pick<GithubDeviceFlow, "onFinished" | "cancel">;
  jobs: Pick<JobService, "ask" | "get">;
}): Promise<void> {
  const { personId, spaceId, jobId, state, flow, jobs } = input;
  const controller = new AbortController();
  const unsubscribe = flow.onFinished(personId, spaceId, state.id, () => controller.abort());
  try {
    // Completion can precede the request being attached. Never create a stale needs-input request.
    if (controller.signal.aborted) return;
    const job = jobs.get(jobId);
    if (job.archivedAt || (job.status !== "running" && job.status !== "waiting")) return;
    const answer = await jobs.ask(
      jobId,
      {
        server: "GitHub",
        mode: "url",
        url: state.verificationUri,
        message: `Enter code ${state.userCode} on GitHub to connect your account. Requests repository, workflow, organization membership and gist access.`,
      },
      controller.signal,
    );
    // A normal turn ending, Stop, or Not now also resolves an ask as cancel. Only an explicit Decline revokes
    // this separate sign-in; its own timeout and Integrations' Cancel remain in charge otherwise.
    if (answer.action === "decline") flow.cancel(personId, spaceId, state.id);
  } finally {
    unsubscribe();
  }
}
