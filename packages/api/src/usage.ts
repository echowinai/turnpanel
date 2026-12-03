import { z } from "zod";

export const usageDimensions = [
  "org",
  "space",
  "harness",
  "model",
  "account",
  "user",
  "automation",
  "app",
  "job",
  "root",
  "subagent",
  "speed",
  "status",
  "day",
  "week",
  "month",
  "tokenType",
] as const;
export const usageDimension = z.enum(usageDimensions);
export const usageTokenTypes = [
  "input",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
  "output",
  "reasoning",
  "toolCalls",
  "webSearchCalls",
] as const;
const count = z.number().finite().nonnegative();
export const usageTokens = z.object({
  input: count.default(0),
  cacheRead: count.default(0),
  cacheWrite: count.default(0),
  cacheWrite5m: count.default(0),
  cacheWrite1h: count.default(0),
  output: count.default(0),
  /** A subset of output, never added to processed tokens or billed twice. */
  reasoning: count.default(0),
  toolCalls: count.default(0),
  webSearchCalls: count.default(0),
});
export type UsageTokens = z.infer<typeof usageTokens>;
/** USD per million tokens, or per individual billed tool/search call. Missing prices are unknown. */
export const usageRates = z.object({
  input: count.optional(),
  cacheRead: count.optional(),
  cacheWrite: count.optional(),
  cacheWrite5m: count.optional(),
  cacheWrite1h: count.optional(),
  output: count.optional(),
  toolCalls: count.optional(),
  webSearchCalls: count.optional(),
});
export const usagePrice = z.object({
  model: z.string().min(1).max(200),
  speed: z.enum(["standard", "fast", "premium"]).default("standard"),
  effectiveAt: z.iso.datetime(),
  rates: usageRates,
});
export type UsagePrice = z.infer<typeof usagePrice>;
export const usageFilters = z.object({
  org: z.string().optional(),
  space: z.string().optional(),
  harness: z.string().optional(),
  model: z.string().optional(),
  account: z.string().optional(),
  user: z.string().optional(),
  automation: z.string().optional(),
  app: z.string().optional(),
  job: z.string().optional(),
  root: z.string().optional(),
  subagent: z.string().optional(),
  speed: z.string().optional(),
  status: z.string().optional(),
});
export const usageQueryInput = z
  .object({
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    filters: usageFilters.default({}),
    groupBy: usageDimension.default("model"),
    stackBy: usageDimension.exclude(["tokenType"]).default("harness"),
    secondDimension: usageDimension.optional(),
    limit: z.number().int().min(1).max(1000).default(100),
  })
  .refine(
    (v) => Date.parse(v.from) < Date.parse(v.to) && Date.parse(v.to) - Date.parse(v.from) <= 366 * 86400000,
    "Choose a date range of at most 366 days.",
  )
  .refine((v) => v.secondDimension !== v.groupBy, "Choose a different secondary dimension.")
  .refine((v) => [v.from, v.to].every((at) => Date.parse(at) % 3600000 === 0), "Choose complete UTC hours.")
  .transform((v) => ({ ...v, from: new Date(v.from).toISOString(), to: new Date(v.to).toISOString() }));
export type UsageQuery = z.infer<typeof usageQueryInput>;
export const usageMetrics = usageTokens.extend({
  cost: count,
  savings: count,
  tokens: count,
  jobs: count,
  calls: count,
  unpriced: count,
  gaps: count,
  cacheHitRate: count,
});
export type UsageMetrics = z.infer<typeof usageMetrics>;
export const usageBucket = z.object({
  key: z.string(),
  name: z.string(),
  parent: z.string().optional(),
  space: z.string().optional(),
  harness: z.string().optional(),
  metrics: usageMetrics,
  trend: z.array(z.object({ day: z.string(), cost: count })),
});
export type UsageBucket = z.infer<typeof usageBucket>;
export const usageQueryOutput = z.object({
  label: z.literal("API estimate"),
  from: z.string(),
  to: z.string(),
  totals: usageMetrics,
  previous: usageMetrics,
  breakdown: z.array(usageBucket),
  details: z.array(usageBucket),
  harnesses: z.array(usageBucket),
  timeline: z.array(usageBucket),
  types: z.array(usageBucket),
  speeds: z.array(usageBucket),
  truncated: z.boolean(),
  incompleteSpaces: z.array(z.string()),
  backfillPending: z.boolean(),
});
export type UsageResult = z.infer<typeof usageQueryOutput>;
