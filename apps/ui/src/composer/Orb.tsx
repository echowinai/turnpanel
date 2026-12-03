import { type CSSProperties, useMemo } from "react";
import "./composer.css";

/**
 * The agent's orb, a Fibonacci dot sphere in the logo's tube order
 * (violet → cobalt → cyan), the same visual language as the landing globe
 * (`apps/web/app/components/globe-scene.client.ts`): points dim as they
 * approach the limb, and clusters come up and down so the field reads as
 * something THINKING rather than something spinning.
 *
 * It replaced `EngineSignalField` inside the working dock (2026-09-15): one
 * mark that says the agent is alive, sitting on the app's one deliberately
 * dark surface, where the cool hues are allowed to glow. The wave field is
 * unchanged everywhere else it is used (MachineBenchmark, BenchmarkPanel).
 *
 * Three decisions worth keeping:
 *
 *  - **Motion is CSS, not the kit.** Ambient state belongs to keyframes
 *    (design.md § Motion), so every point runs one `agentOrbFire` animation
 *    with a phase offset derived from its own position. Nothing re-renders
 *    per frame, which is the whole reason this is cheaper than the 28-bar
 *    waveform it also replaces.
 *  - **The swing is NARROW on purpose** (0.62 → 0.95, in `index.css`). A wide
 *    swing across ~170 points out of phase reads as a glitter ball, not a
 *    living surface, the first build did exactly that on the dark dock.
 *  - **Tube values are lifted for ink.** The logo's own stops are darker
 *    (violet 62% L); on the dock's near-black they read as jewels rather than
 *    light, so each stop is raised in L and dropped in chroma here.
 *
 * The whole field also turns, slowly, one revolution a minute, which is
 * under the threshold where a spiral lattice reads as spinning and over the
 * one where it reads as dead. It is a flat projection, so this is the spiral
 * turning rather than a sphere rotating; at this speed that is the point.
 *
 * Pure and renderer-safe: no Electron, no IPC, no timers. Reduced motion is
 * handled in `index.css`, where the points hold the BRIGHT end of their own
 * swing, brightness is the only channel left once the motion is gone, and
 * that ceiling is what keeps this under the attention dots (design.md
 * § Components, signal hierarchy).
 */

/** The logo's tube, lifted for a dark ground. Ordered top of the sphere down. */
const TUBE = [
  { l: 79, c: 0.105, h: 285 },
  { l: 83, c: 0.085, h: 262 },
  { l: 91, c: 0.055, h: 210 },
] as const;

const mixTube = (t: number): { l: number; c: number; h: number } => {
  const u = Math.max(0, Math.min(1, t)) * (TUBE.length - 1);
  const i = Math.min(TUBE.length - 2, Math.floor(u));
  const f = u - i;
  const a = TUBE[i] ?? TUBE[0];
  const b = TUBE[i + 1] ?? TUBE[2];
  return {
    l: a.l + (b.l - a.l) * f,
    c: a.c + (b.c - a.c) * f,
    h: a.h + (b.h - a.h) * f,
  };
};

interface OrbDot {
  key: number;
  /** 0 at the centre of the face, 1 at the horizon. Used to lift the rim out
   *  on its own while a session is still connecting. */
  limb: number;
  /** Position on the face, as a percentage of the orb's box. */
  left: number;
  top: number;
  /** Diameter as a FRACTION of the orb, so one lattice serves every size. */
  scale: number;
  color: string;
  rimColor: string;
  delay: number;
}

/**
 * Sample a sphere on a Fibonacci lattice and keep the face pointed at the
 * viewer. `samples` is the lattice density, not the dot count, roughly half
 * are behind the horizon and dropped.
 */
const buildOrbDots = (samples: number): OrbDot[] => {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const dots: OrbDot[] = [];
  for (let i = 0; i < samples; i++) {
    const y = 1 - (i / (samples - 1)) * 2;
    const ring = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    const x = Math.cos(theta) * ring;
    const z = Math.sin(theta) * ring;
    // Keep the front face plus a sliver past the horizon, so the edge reads
    // as a curved surface rather than a cut disc.
    if (z < -0.06) continue;
    const depth = (z + 1) / 2;
    const limb = Math.sqrt(x * x + y * y);
    const { l, c, h } = mixTube(1 - (y + 1) / 2);
    const alpha = (0.5 + depth * 0.38) * (1 - limb ** 3 * 0.45);
    dots.push({
      key: i,
      left: (0.5 + x / 2) * 100,
      top: (0.5 - y / 2) * 100,
      limb,
      scale: 0.024 + depth * 0.023,
      color: `oklch(${l.toFixed(1)}% ${c.toFixed(3)} ${h.toFixed(0)} / ${alpha.toFixed(3)})`,
      // The rim on its own has no sphere behind it to read against, so it
      // carries its colour at full strength rather than the limb falloff.
      rimColor: `oklch(${l.toFixed(1)}% ${c.toFixed(3)} ${h.toFixed(0)} / 0.9)`,
      // A travelling wave rather than a random twinkle: the offset follows
      // distance from the centre, so clusters rise and fall together.
      delay: -(limb * 1.1 + depth * 0.5 + (((i * 37) % 19) / 19) * 0.6),
    });
  }
  return dots;
};

export type AgentOrbState =
  /** A turn is in flight. */
  | "working"
  /** Reaching and not there yet: the outer shell alone, turning. */
  | "connecting"
  /** The microphone is open (voice). */
  | "listening"
  /** The agent is talking back (voice). */
  | "speaking"
  /** Waiting on a person: still and full strength, per the signal hierarchy. */
  | "attention"
  | "error"
  | "idle";

/** How fast the wave travels, per state. Still states carry no duration. */
const FIRE: Partial<Record<AgentOrbState, string>> = {
  working: "3s",
  listening: "2.6s",
  speaking: "2.2s",
};

const TINT: Partial<Record<AgentOrbState, string>> = {
  attention: "oklch(70% 0.16 62 / 0.2)",
  error: "oklch(62% 0.24 12 / 0.34)",
};

export function AgentOrb({
  size = 48,
  state = "working",
  level,
  className = "",
}: {
  /** Box size in px. The lattice is sized from it, so any value works. */
  size?: number;
  state?: AgentOrbState;
  /**
   * Live input level, 0..~0.5 (the same RMS the waveform consumed). The whole
   * sphere breathes on it, so the orb is a READING rather than a decoration ,
   * silence shrinks it to prove the microphone is open and hearing nothing.
   * One element changing scale, where the old waveform re-laid 28 bar heights
   * at the same ~15 updates a second.
   *
   * Those readings arrive ~66ms apart, which applied raw is a STEP every
   * frame and a half, it bumps. `.agent-orb` carries a slightly longer
   * transition with a little overshoot, so each reading is eased into rather
   * than snapped to, and the sphere reads as breathing instead of ticking.
   */
  level?: number;
  className?: string;
}) {
  // Density follows the box, tuned so the lattice reads as separate points
  // with air between them rather than a speckled shell.
  const samples = Math.max(110, Math.min(300, Math.round(size * 3.7)));
  const dots = useMemo(() => buildOrbDots(samples), [samples]);
  const fire = FIRE[state];
  const tint = TINT[state];
  // Speech RMS sits around 0.02-0.2; map that onto a gentle 0.92-1.06 swing.
  const breathe =
    typeof level === "number" && (state === "listening" || state === "speaking")
      ? 0.9 + Math.max(0, Math.min(1, level / 0.2)) * 0.18
      : 1;

  // Connecting is the SAME sphere, reduced to its rim and turned down small:
  // it grows into the full field when the session is actually up. The shell's
  // own transition carries that growth, so there is no second animation to
  // keep in step with it.
  //
  // The cut is high (0.97) because a sphere projected flat crowds its own
  // edge: at 0.78 two thirds of the lattice still qualified and it read as a
  // dimmer sphere rather than as a ring.
  const connecting = state === "connecting";
  const shown = connecting ? dots.filter((dot) => dot.limb >= 0.97) : dots;

  return (
    <span
      aria-hidden
      className={`agent-orb relative block ${fire ? "" : "agent-orb--still"} ${className}`}
      style={
        {
          width: size,
          height: size,
          ...(connecting
            ? { transform: "scale(0.58)", willChange: "transform" }
            : breathe === 1
              ? {}
              : { transform: `scale(${breathe.toFixed(3)})`, willChange: "transform" }),
          // The rim turns at a working pace; the settled sphere drifts.
          "--agent-orb-turn": connecting ? "2.2s" : "60s",
          ...(fire ? { "--agent-orb-fire": fire } : {}),
        } as CSSProperties
      }
    >
      {/* Keyed so the assemble replays once when the rim becomes a sphere,
          and never again as the session moves between its live states. */}
      <span key={connecting ? "rim" : "orb"} className="agent-orb-enter absolute inset-0">
        {!connecting && (
          <span className="agent-orb-field pointer-events-none absolute inset-[4%] rounded-full" />
        )}
        {/* The turn lives on its own wrapper: the shell owns the level scale
            and the enter owns the assemble, and three transforms on one
            element would fight. */}
        <span className="agent-orb-turn absolute inset-0">
          {shown.map((dot) => {
            const px = dot.scale * size;
            return (
              <span
                key={dot.key}
                className="agent-orb-dot absolute rounded-full"
                style={{
                  left: `${dot.left}%`,
                  top: `${dot.top}%`,
                  width: px,
                  height: px,
                  marginLeft: -px / 2,
                  marginTop: -px / 2,
                  background: connecting ? dot.rimColor : dot.color,
                  animationDelay: `${dot.delay.toFixed(2)}s`,
                }}
              />
            );
          })}
        </span>
      </span>
      {tint && (
        <span className="pointer-events-none absolute inset-0 rounded-full" style={{ background: tint }} />
      )}
    </span>
  );
}
