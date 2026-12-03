import type { InstallRequests } from "../apps/tools.js";
import type { AutomationServiceDeps } from "../automations/service.js";
import type { AutomationToolsDeps } from "../automations/tools.js";
import type { RequestService } from "./request-service.js";

/** What the apps module needs of the requests module: open on needs_approval, close on install. */
export function appInstallRequests(requests: RequestService): InstallRequests {
  return {
    open: (spaceId, jobId, request) => void requests.open(spaceId, jobId, request),
    installed: (spaceId, appId, personId) =>
      requests.resolve(
        spaceId,
        "app_install",
        appId,
        "approved",
        personId ? { type: "person", id: personId } : "system",
      ),
  };
}

/** What the automations module needs: open when a job's automation waits on consent. */
export function automationConsentRequests(
  requests: RequestService,
): NonNullable<AutomationToolsDeps["requests"]> {
  return { open: (spaceId, jobId, request) => void requests.open(spaceId, jobId, request) };
}

/** The service's callback for a consent decided or ended: close what jobs left for it. */
export function consentDecidedFor(
  requests: RequestService,
  spaceId: string,
): NonNullable<AutomationServiceDeps["consentDecided"]> {
  return (automationId, outcome, personId) => {
    void requests
      .resolve(
        spaceId,
        "automation_consent",
        automationId,
        outcome,
        outcome === "superseded" || !personId ? "system" : { type: "person", id: personId },
      )
      .catch(() => {});
  };
}
