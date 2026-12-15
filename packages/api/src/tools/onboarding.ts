import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * First-run onboarding (screens.md section 3): the setup wizard's pages, and what an admin did with each. Kept on the
 * server so leaving the wizard and coming back, on any device, resumes at the same page, and so a program or an agent
 * can drive the same journey through the tools each page uses (`settings.set`, `spaces.create`, `harnesses.install`,
 * `space.settings.set`, `people.invite`) and record its steps here.
 */
export const ONBOARDING_STEPS = [
  "welcome",
  "owner",
  "import",
  "machine",
  "reaching",
  "email",
  "agents",
  "first-space",
  "sign-in",
  "harnesses",
  "models",
  "invite",
  "done",
] as const;
export const onboardingStep = z.enum(ONBOARDING_STEPS);
export type OnboardingStep = z.infer<typeof onboardingStep>;

export const onboardingMark = z.enum(["done", "skipped"]);
export type OnboardingMark = z.infer<typeof onboardingMark>;

export const onboardingView = z.object({
  /** The pages an admin finished or skipped; a page left out is still to do. Empty for someone who isn't an admin. */
  steps: z.partialRecord(onboardingStep, onboardingMark),
  /** When the last page was finished, or null while the journey is open. */
  finishedAt: z.string().nullable(),
  /** Whether the caller may set the organization up (an owner or admin). */
  canSetUp: z.boolean(),
  /**
   * Whom to ask to be added to a space, for someone who isn't in any: the owner's name, or null when there is no
   * owner yet.
   */
  contact: z.object({ name: z.string() }).nullable(),
});
export type OnboardingView = z.infer<typeof onboardingView>;

export const onboardingGet = defineTool({
  name: "onboarding.get",
  annotations: { readOnlyHint: true },
  description:
    "Read where first-run onboarding stands: which setup pages an admin finished or skipped, whether it is finished, whether you may set the organization up, and whom to ask to be added to a space.",
  input: z.object({}),
  output: onboardingView,
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "key", "job"),
  scope: "workspace",
});

export const onboardingSet = defineTool({
  name: "onboarding.set",
  description:
    "Record a first-run onboarding page as done or skipped, or null to open it again. Marking `done` as done finishes onboarding. Saying the same thing twice changes nothing.",
  input: z.object({ step: onboardingStep, status: onboardingMark.nullable() }),
  output: onboardingView,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session", "key", "job"),
  scope: "workspace",
  auditInput: ["step", "status"],
});
