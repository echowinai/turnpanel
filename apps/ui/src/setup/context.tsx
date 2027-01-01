import type { Space } from "@turnpanel/api";
import { createContext, useContext } from "react";
import type { Me } from "../auth/session";
import type { StepId, StepStatus, Variant } from "./steps";

export interface SetupStep {
  id: StepId;
  label: string;
  skippable: boolean;
  status: StepStatus;
}

export interface SetupState {
  /** Which journey this is: the workspace's own variant, or the one a replay previews. */
  variant: Variant;
  /** The pages of this journey in order. Import is there only when a v1 install was found, models only when they apply. */
  steps: readonly SetupStep[];
  me: Me | null;
  ownerExists: boolean;
  /** The first regular space, once there is one. */
  firstSpace: Space | null;
  computer: Space | null;
  /** The coding agents chosen on the agents page (pi is always there and is not listed). */
  picked: readonly string[];
  setPicked: (ids: string[]) => void;
  /** What skipping this page costs, for the footer. */
  skipCost: (id: StepId) => string | undefined;
  /**
   * Records the page as done or skipped, then opens the next page, or after the last `then` (the first space's new
   * job page when not given).
   */
  advance: (from: StepId, status: "done" | "skipped", then?: string) => void;
  /** Records the page as done or skipped without opening another, for a page that chooses where to go itself. */
  mark: (id: StepId, status: "done" | "skipped") => void;
  /** Opens the page before this one. */
  back: (from: StepId) => void;
  /** Whether this is the last page. */
  isLast: (id: StepId) => boolean;
  /** Replaying onboarding (`/setup?replay=1`): every page is walked again; nothing is reset or deleted. */
  replay: boolean;
}

export const SetupContext = createContext<SetupState | null>(null);

export function useSetup(): SetupState {
  const value = useContext(SetupContext);
  if (!value) throw new Error("useSetup is used inside the setup layout");
  return value;
}
