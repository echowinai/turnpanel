import type { ToolOutput } from "../api/tools";
import { formatPercent } from "../design/format";
import type { Tone } from "../design/kit";

export type ModelEntry = ToolOutput<"models.list">["items"][number];

/** Scope setup to the current space. Only qualified IDs identify a provider. */
export function providerSettingsHref(spaceId?: string, model?: string | null) {
  const params = new URLSearchParams({ tab: "providers" });
  if (spaceId) params.set("space", spaceId);
  if (model?.includes("/")) params.set("provider", model.slice(0, model.indexOf("/")));
  return `/settings/models?${params}`;
}

export function usableModel(model: ModelEntry) {
  return model.kind === "local" ? model.state === "loaded" : availability(model)?.selectable === true;
}

export interface Availability {
  /** Whether a job can be started on it now. A model that is only slow to load is still choosable. */
  selectable: boolean;
  /** The state in words: the picker never leaves it to colour. */
  word: string;
  tone: Tone;
  /** Why it can't be chosen, when it can't. */
  why?: string;
}

/**
 * What the model picker says about each model (models.md §8): live state first, then whether it fits its
 * node. Choosable means "a job could run on it"; loading and queued models are choosable because choosing a
 * local model starts loading it.
 */
export function availability(model: ModelEntry): Availability {
  const where = model.nodeName ? ` on ${model.nodeName}` : "";
  if (model.fit?.verdict === "too_big" && model.state !== "loaded") {
    return {
      selectable: false,
      word: "Too big",
      tone: "danger",
      why: model.fit.message || `It needs more memory than${where || " its node"} has free.`,
    };
  }
  switch (model.state) {
    case "loaded":
      return { selectable: true, word: "Loaded", tone: "success" };
    case "loading":
      return {
        selectable: true,
        word: model.progress === undefined ? "Loading" : `Loading ${formatPercent(model.progress)}`,
        tone: "info",
      };
    case "queued":
      return { selectable: true, word: "Queued", tone: "info" };
    case "on_disk":
      return { selectable: true, word: "On disk", tone: "neutral" };
    case "available":
      return { selectable: true, word: "Available", tone: "neutral" };
    case "downloading":
      return {
        selectable: false,
        word: model.progress === undefined ? "Downloading" : `Downloading ${formatPercent(model.progress)}`,
        tone: "info",
        why: "It is still downloading.",
      };
    case "download_failed":
      return {
        selectable: false,
        word: "Download failed",
        tone: "danger",
        why: model.reason ?? "The download failed. Remove it and download it again.",
      };
    case "node_offline":
      return {
        selectable: false,
        word: "Node offline",
        tone: "warning",
        why: model.reason ?? `${model.nodeName ?? "Its node"} can't be reached.`,
      };
    case "unavailable":
      return {
        selectable: false,
        word: "Unavailable",
        tone: "warning",
        why: model.reason ?? "It can't be used now.",
      };
  }
}

/** Plain words for why TurnPanel-hosted models aren't offered (`modelsList.hostedModels.reason`). */
export function hostedReason(reason: string | undefined): string {
  switch (reason) {
    case "pro_required":
      return "Hosted models need a Pro plan on your TurnPanel account.";
    case "not_connected":
      return "Connect a TurnPanel account to use hosted models.";
    case "not_configured":
      return "Hosted models aren't set up for this organization.";
    case "limit_reached":
      return "The hosted-model spend limit has been reached.";
    case "air_gap":
      return "This organization is air-gapped, so hosted models are off.";
    case "addon_missing":
      return "Hosted models require the TurnPanel add-on.";
    case "reconnect_needed":
      return "Connect the TurnPanel account again to use hosted models.";
    default:
      return "Hosted models aren't available right now.";
  }
}
