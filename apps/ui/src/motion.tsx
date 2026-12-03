import type { Transition, Variants } from "motion/react";
import { AnimatePresence, domAnimation, LazyMotion, MotionConfig, m, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";

export type { Transition, Variants };
/**
 * The motion kit: the one way TurnPanel UI animates (docs/design.md, Motion). Import from here, never
 * from "motion/react", so the lean feature set, the reduced-motion setting and the springs stay in one place.
 * Animate transform and opacity only; geometry that changes reserves its space first.
 */
export { AnimatePresence, m, useReducedMotion };

/** Shared spring vocabulary: pick by role. */
export const springs = {
  /** Hover and press feedback: crisp, never bouncy. */
  micro: { type: "spring", stiffness: 480, damping: 34, mass: 0.6 },
  /** Panels and cards arriving, and the rail's travelling selection: quick settle, a hint of life. */
  card: { type: "spring", stiffness: 240, damping: 28 },
  /** Hero elements: unhurried. */
  gentle: { type: "spring", stiffness: 140, damping: 22 },
  /** Sidebar columns and drawers: a playful overshoot that still lands clean (v1's bouncy spring). */
  bouncy: { type: "spring", bounce: 0.38, duration: 0.52 },
} as const satisfies Record<string, Transition>;

/** The standard entrance: rise 12px and fade in. Pair with `staggerGroup` on the parent. */
export const rise: Variants = {
  hidden: { opacity: 0, y: 12 },
  show: { opacity: 1, y: 0, transition: springs.card },
};

/** Cascades `rise` children 60ms apart. */
export const staggerGroup: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.06 } },
};

/** Small elements (icons, dots) scaling into place. */
export const pop: Variants = {
  hidden: { opacity: 0, scale: 0.85 },
  show: { opacity: 1, scale: 1, transition: springs.card },
};

/**
 * Disclosure: a pane a person folds open or shut is the one place geometry itself animates, because
 * the change of space is what they asked for. `fold` is height 0 to auto; `fill` is flex-grow 0 to 1 on
 * a `basis-0 min-h-0` accordion body. Use under `<AnimatePresence initial={false}>`.
 */
export const fold: Variants = {
  closed: { height: 0, opacity: 0 },
  open: { height: "auto", opacity: 1 },
};
export const fill: Variants = {
  closed: { flexGrow: 0, opacity: 0 },
  open: { flexGrow: 1, opacity: 1 },
};

/** `reducedMotion="user"` only stills transforms, so geometry snaps here and only the fade remains. */
export const useDisclosureTransition = (): Transition =>
  useReducedMotion() === true
    ? { height: { duration: 0 }, flexGrow: { duration: 0 }, opacity: springs.card }
    : springs.card;

/** Mount once at the root. LazyMotion is `strict`, so a full-size `motion.*` import throws in development. */
export function MotionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={domAnimation} strict>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </LazyMotion>
  );
}
