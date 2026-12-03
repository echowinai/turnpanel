/**
 * Whether this computer can run local models well, and the model to start with (screens.md section 3.1, step 6;
 * models.md section 9). A pure function of facts the machine probe already has, so the setup wizard can decide
 * whether to show its Models page without trying anything.
 */

export interface LocalFitFacts {
  platform: NodeJS.Platform;
  arch: string;
  /** Memory a program can use now: free plus what the OS gives back on request. */
  availableMiB: number;
  /** The first GPU, when there is one. */
  gpu: { name: string | null; memoryMiB: number | null };
}

export interface RecommendedModel {
  name: string;
  repo: string;
  file: string;
  approxGiB: number;
}

export interface LocalFit {
  eligible: boolean;
  reason: string;
  recommended: RecommendedModel | null;
}

/** Apple silicon needs this much memory free (it is shared with everything else running). */
export const APPLE_MIN_FREE_MIB = 5 * 1024;
/** A dedicated GPU needs this much video memory of its own. */
export const GPU_MIN_VRAM_MIB = 6 * 1024;

/** Small instruction-tuned coding models, smallest first, in a 4-bit quantisation. */
const LADDER: readonly RecommendedModel[] = [
  {
    name: "Qwen2.5 Coder 3B Instruct",
    repo: "Qwen/Qwen2.5-Coder-3B-Instruct-GGUF",
    file: "qwen2.5-coder-3b-instruct-q4_k_m.gguf",
    approxGiB: 2,
  },
  {
    name: "Qwen2.5 Coder 7B Instruct",
    repo: "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
    file: "qwen2.5-coder-7b-instruct-q4_k_m.gguf",
    approxGiB: 4.7,
  },
  {
    name: "Qwen2.5 Coder 14B Instruct",
    repo: "Qwen/Qwen2.5-Coder-14B-Instruct-GGUF",
    file: "qwen2.5-coder-14b-instruct-q4_k_m.gguf",
    approxGiB: 9,
  },
];

/** Integrated or virtual graphics share system memory, so they don't count as a dedicated GPU. */
const INTEGRATED = /intel|basic (render|display)|microsoft|llvmpipe|virtio|vmware|qxl|parallels|apple/i;

/** The largest model whose file takes at most `fraction` of `budgetMiB`, leaving room for the context. */
function pick(budgetMiB: number, fraction: number): RecommendedModel {
  const room = (budgetMiB / 1024) * fraction;
  const fitting = LADDER.filter((m) => m.approxGiB <= room);
  return fitting[fitting.length - 1] ?? (LADDER[0] as RecommendedModel);
}

export function localModelFit(f: LocalFitFacts): LocalFit {
  const gib = (mib: number) => Math.round((mib / 1024) * 10) / 10;
  if (f.platform === "darwin" && f.arch === "arm64") {
    if (f.availableMiB >= APPLE_MIN_FREE_MIB) {
      return {
        eligible: true,
        reason: `This Mac has ${gib(f.availableMiB)} GB of memory free, enough to run a model on its own chip.`,
        recommended: pick(f.availableMiB, 0.6),
      };
    }
    return {
      eligible: false,
      reason: `Only ${gib(f.availableMiB)} GB of memory is free on this Mac; local models need at least 5 GB.`,
      recommended: null,
    };
  }
  const vram = f.gpu.memoryMiB;
  if (f.gpu.name && vram !== null && !INTEGRATED.test(f.gpu.name) && vram >= GPU_MIN_VRAM_MIB) {
    return {
      eligible: true,
      reason: `${f.gpu.name} has ${gib(vram)} GB of video memory, enough to run a model on the graphics card.`,
      recommended: pick(vram, 0.8),
    };
  }
  return {
    eligible: false,
    reason: "This computer has no dedicated graphics card with 6 GB or more of video memory.",
    recommended: null,
  };
}

/** Free + inactive + speculative + purgeable pages from `vm_stat`, in MiB: what macOS can hand a program at once. */
export function parseVmStat(text: string): number | undefined {
  const size = /page size of (\d+) bytes/.exec(text)?.[1];
  if (!size) return undefined;
  let pages = 0;
  for (const label of ["Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"]) {
    const m = new RegExp(`${label}:\\s+(\\d+)`).exec(text);
    if (m?.[1]) pages += Number(m[1]);
  }
  return pages > 0 ? Math.round((pages * Number(size)) / 1024 ** 2) : undefined;
}
