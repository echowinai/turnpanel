export {
  AddonClient,
  type AddonClientOptions,
  type AddonEndpoint,
  type AddonPresence,
  type AddonTarget,
  checkHello,
} from "./client.js";
export {
  ADDON_STOPPED_AFTER_CRASHES,
  AddonManager,
  type AddonManagerDeps,
  type AddonState,
  type AddonStatus,
} from "./manager.js";
export * from "./protocol.js";
