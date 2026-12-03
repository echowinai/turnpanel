import { z } from "zod";

/** Stable guest or host identity, cached for the lifetime of its sampler. */
export const machineSpecs = z.object({
  processor: z.string(),
  architecture: z.string(),
  hostCores: z.number().int().positive(),
  os: z.string(),
  kernel: z.string(),
  gpus: z.array(z.object({ name: z.string(), memoryBytes: z.number().optional() })),
});
export type MachineSpecs = z.infer<typeof machineSpecs>;
