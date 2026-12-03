import type { modelTools } from "@turnpanel/api";
import type { PiModel, PiProvider } from "../harnesses/pi/pi-adapter.js";
import type { JobLaunch } from "../harnesses/types.js";
import type { ModelsService } from "./service.js";

export interface PiModelsOptions {
  service: ModelsService;
  /**
   * The cluster model endpoint as the job's process sees it. In a space VM that is
   * `http://models.turnpanel.internal/v1`; a harness on the host (the Super Space) needs the server's own address.
   */
  baseUrl: string | ((job: JobLaunch) => string);
  /** The variable that holds the job token; the adapter sets it from `job.mcp.token`. */
  tokenEnv?: string;
}

/**
 * Turns what a job may choose into the entries of pi's `models.json` (harnesses.md §4). Every model, local,
 * online or hosted, is reached through the cluster model endpoint with the job's token, so no provider key
 * is ever written into the VM or its files. pi reads the file only at start, so the list is every model the
 * space can use now, which is what a job can switch among.
 */
export function createPiModels(opts: PiModelsOptions): (job: JobLaunch) => Promise<PiProvider[]> {
  return async (job) => {
    const { items } = await opts.service.list({ spaceId: job.spaceId });
    const usable = items.filter(
      (m) =>
        m.state === "loaded" ||
        m.state === "loading" ||
        m.state === "queued" ||
        m.state === "on_disk" ||
        m.state === "available",
    );
    const models = usable.map(piModelOf);
    // A job keeps the model it started with even if it has since gone offline: pi reports the real error then.
    if (job.model && !models.some((m) => m.id === job.model)) {
      const chosen = items.find((m) => m.id === job.model);
      if (chosen) models.push(piModelOf(chosen));
    }
    return [
      {
        id: "turnpanel",
        baseUrl: typeof opts.baseUrl === "function" ? opts.baseUrl(job) : opts.baseUrl,
        api: "openai-completions",
        apiKeyEnv: opts.tokenEnv ?? "TURNPANEL_TOKEN",
        models,
      },
    ];
  };
}

/**
 * A picker entry as pi's model: its name (under its provider's), and for a custom model the reasoning, vision,
 * context, output limit and price the admin set, so pi offers thinking levels, sends images, compacts in time and
 * counts cost as it should (models.md §1.1).
 */
export function piModelOf(m: modelTools.ModelEntry): PiModel {
  return {
    id: m.id,
    name: m.kind === "provider" ? `${m.providerLabel ?? m.provider}: ${m.name}` : m.name,
    ...(m.capabilities.reasoning ? { reasoning: true } : {}),
    ...(m.capabilities.vision ? { input: ["text", "image"] as ("text" | "image")[] } : {}),
    ...(m.contextLength ? { contextWindow: m.contextLength } : {}),
    ...(m.maxOutputTokens ? { maxTokens: m.maxOutputTokens } : {}),
    ...(m.price
      ? {
          cost: {
            input: m.price.inputPerMillion,
            output: m.price.outputPerMillion,
            cacheRead: 0,
            cacheWrite: 0,
          },
        }
      : {}),
  };
}
