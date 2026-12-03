/** The dock's rotating headline while a turn runs (v1's working-status), and the clock format for the run timer. */

export const STREAMING_MESSAGES = [
  "Warming up the neurons",
  "Spinning up the lattices",
  "Aligning the manifolds",
  "Charging the tensor cores",
  "Mapping the latent space",
  "Collapsing the waveform",
  "Igniting the thought forge",
  "Routing through the mesh",
  "Seeding the latent field",
  "Unfolding possibility space",
  "Tuning the resonance",
  "Priming the quantum well",
  "Crystallizing the answer",
  "Traversing the graph",
  "Lighting the plasma cores",
  "Splicing the signal stream",
  "Bootstrapping cognition",
  "Engaging neural pathways",
  "Distilling the signal",
  "Synchronizing timelines",
] as const;

/** Shuffle-bag order for one cycle. It avoids opening with the previous cycle's last phrase. */
export const shuffleLoadingPhrases = (
  phrases: readonly string[],
  previous?: string,
  random: () => number = Math.random,
): string[] => {
  const bag = [...phrases];
  for (let i = bag.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const a = bag[i] as string;
    bag[i] = bag[j] as string;
    bag[j] = a;
  }
  if (bag.length > 1 && bag[0] === previous) {
    const a = bag[0] as string;
    bag[0] = bag[1] as string;
    bag[1] = a;
  }
  return bag;
};

/** How long a phrase stays: half a second to a little over three. */
export const randomLoadingPhraseDelay = (random: () => number = Math.random): number =>
  500 + Math.floor(random() * 2701);

/** 0:07, 12:03 or 1:02:03. */
export const formatRunElapsed = (elapsedMs: number): string => {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  const two = (n: number) => n.toString().padStart(2, "0");
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
};
