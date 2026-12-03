import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { ApiError, type UsagePrice, type UsageTokens, usagePrice, usageTokenTypes } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

/** Local catalogue only. Reading prices never contacts a provider or loads credentials. */
export function cataloguePrices(at: string): UsagePrice[] {
  const out: UsagePrice[] = [];
  for (const provider of getBuiltinProviders()) {
    if (!["anthropic", "openai", "google"].includes(provider)) continue;
    for (const model of getBuiltinModels(provider)) {
      out.push({
        model: model.id,
        speed: "standard",
        effectiveAt: at,
        rates: {
          input: model.cost.input,
          output: model.cost.output,
          cacheRead: model.cost.cacheRead,
          cacheWrite: model.cost.cacheWrite,
        },
      });
    }
  }
  return out;
}

type PriceSource = "manual" | "catalogue" | "custom";
export function sameRates(a: UsagePrice["rates"], b: UsagePrice["rates"]): boolean {
  return usageTokenTypes
    .filter((t) => t !== "reasoning")
    .every((t) => a[t as keyof typeof a] === b[t as keyof typeof b]);
}

export class UsagePrices {
  constructor(private readonly db: Database) {}

  add(input: UsagePrice, source: PriceSource = "manual"): void {
    const p = usagePrice.parse(input);
    const at = new Date(p.effectiveAt).toISOString();
    const found = this.db.get<{ rates: string }>(
      "select rates from usage_prices where model=? and speed=? and effective_at=?",
      [p.model, p.speed, at],
    );
    if (found) {
      if (found.rates === JSON.stringify(p.rates)) return;
      throw new ApiError(
        "conflict",
        "That price version already exists. Add a version with a different effective date.",
      );
    }
    this.db.run("insert into usage_prices values(?, ?, ?, ?, ?)", [
      p.model,
      p.speed,
      at,
      JSON.stringify(p.rates),
      source,
    ]);
  }

  /** Observing a catalogue/config change never erases a newer explicit admin price. */
  observe(input: UsagePrice, source: "catalogue" | "custom", modifiedAt?: string): void {
    const prior = this.at(input.model, input.speed, input.effectiveAt);
    if (prior) {
      if (source === "catalogue" && (prior.source !== "catalogue" || sameRates(prior.rates, input.rates)))
        return;
      if (
        source === "custom" &&
        prior.rates.input === input.rates.input &&
        prior.rates.output === input.rates.output
      )
        return;
      if (
        source === "custom" &&
        prior.source === "manual" &&
        (!modifiedAt || Date.parse(modifiedAt) <= Date.parse(prior.effectiveAt))
      )
        return;
    }
    this.add(input, source);
  }

  at(
    model: string,
    speed: UsagePrice["speed"],
    at: string,
  ): (UsagePrice & { source: PriceSource }) | undefined {
    const row = this.db.get<{ effective_at: string; rates: string; source: PriceSource }>(
      "select effective_at, rates, source from usage_prices where model=? and speed=? and effective_at<=? order by effective_at desc limit 1",
      [model, speed, at],
    );
    return row
      ? { model, speed, effectiveAt: row.effective_at, rates: JSON.parse(row.rates), source: row.source }
      : undefined;
  }
}

export function estimate(tokens: UsageTokens, price?: UsagePrice) {
  const costs: Record<string, number> = {};
  let unpriced = false;
  for (const type of [
    "input",
    "cacheRead",
    "cacheWrite",
    "cacheWrite5m",
    "cacheWrite1h",
    "output",
    "toolCalls",
    "webSearchCalls",
  ] as const) {
    if (tokens[type] === 0) continue;
    const rate = price?.rates[type];
    if (rate === undefined) unpriced = true;
    else costs[type] = (tokens[type] * rate) / (type.endsWith("Calls") ? 1 : 1_000_000);
  }
  const cost = Object.values(costs).reduce((a, b) => a + b, 0);
  const savings =
    price?.rates.input !== undefined && price.rates.cacheRead !== undefined
      ? Math.max(0, (tokens.cacheRead * (price.rates.input - price.rates.cacheRead)) / 1_000_000)
      : 0;
  return { costs, cost, savings, unpriced: unpriced ? 1 : 0 };
}
