import type { ActionIcon } from "@turnpanel/api";
import type { Surface as SurfaceDocument, SurfaceLayout, SurfaceOutcome, Unit } from "@turnpanel/ui-schema";
import { createContext, type ReactNode, useContext } from "react";

export type FormValue = string | number | boolean;

/** What a host gives a surface so its units can do things: report an outcome, send a reply, show an app, find a file. */
export interface SurfaceHost {
  /** Reports a declared outcome. Resolves when the host has recorded it; rejects with a plain message to show. */
  onOutcome(outcome: SurfaceOutcome): Promise<void> | void;
  /** A reply chip: sends the text as the person's message. */
  onReply?(text: string): Promise<void> | void;
  /** Air-gapped mode: skip external map tile fetches and render the offline coordinate grid. */
  airGap?: boolean;
  /** Where a file in the space can be loaded from, for image and video units; `download` saves it instead. */
  fileUrl?(path: string, o?: { download?: boolean }): string;
  /** Opens a TurnPanel page (a button's `route`). */
  navigate?(route: string): void;
  /** Opens a file in the space (a button's `path`). */
  openPath?(path: string): void;
  pathLink?(path: string): string;
  /**
   * Whether a registered action (a button's `run`, actions.md section 3) can be done in this window, with its own
   * label and icon. Absent: action buttons are drawn inert.
   */
  describeAction?(
    id: string,
    params: Record<string, string>,
  ): { ok: boolean; reason?: string; label?: string; icon?: ActionIcon };
  /** Does a registered action in this window. */
  runAction?(id: string, params: Record<string, string>): void;
  /** Draws an installed app inline (the `app` unit). */
  renderApp?(app: {
    appId: string;
    view?: string | undefined;
    props?: Record<string, unknown> | undefined;
  }): ReactNode;
  /**
   * The faces of trusted units. They handle values the agent must not see, so this app supplies them and a
   * surface can't. A unit without one renders as unavailable.
   */
  trusted?: Partial<
    Record<
      "secret" | "connect" | "approve" | "setting",
      (unit: Unit, props: Record<string, unknown>) => ReactNode
    >
  >;
}

export interface SurfaceState {
  surface: SurfaceDocument;
  host: SurfaceHost;
  /** Current container pane layout mode (single sheet vs tiled bento grid). */
  layout: SurfaceLayout;
  /** Inputs are off: the job is archived, or someone already answered. */
  disabled: boolean;
  /** An outcome is on its way to the host. */
  pending: boolean;
  send(outcome: SurfaceOutcome): void;
}

const SurfaceContext = createContext<SurfaceState | null>(null);
export const SurfaceProvider = SurfaceContext.Provider;

export function useSurface(): SurfaceState {
  const s = useContext(SurfaceContext);
  if (!s) throw new Error("A surface unit rendered outside a Surface.");
  return s;
}

/** A group of inputs that submit together: a `fields` unit, or the surface itself for loose inputs. */
export interface FormState {
  values: Record<string, FormValue>;
  set(name: string, value: FormValue): void;
  /** Labels of required inputs that are still empty; a submit button waits for none to be left. */
  missing: string[];
}

const FormContext = createContext<FormState | null>(null);
export const FormProvider = FormContext.Provider;
export const useForm = () => useContext(FormContext);
