/**
 * Coarse hardware and network hints exposed by the browser, used to scale down memory caches,
 * scrollback buffers, and GPU/timer pressure on lightweight devices (budget phones, low-RAM
 * laptops, Chromebooks, Save-Data connections) without changing how the UI looks or behaves.
 */

interface NavigatorHints {
  deviceMemory?: number;
  hardwareConcurrency?: number;
  connection?: {
    saveData?: boolean;
    effectiveType?: string;
  };
}

export interface DeviceHints {
  deviceMemory: number | null;
  hardwareConcurrency: number | null;
  saveData: boolean;
  lowSpec: boolean;
}

/** Reads the current browser's coarse capability hints. Absent fields stay null so callers fail safe. */
export function deviceHints(
  nav: NavigatorHints | undefined = typeof navigator !== "undefined"
    ? (navigator as NavigatorHints)
    : undefined,
): DeviceHints {
  const deviceMemory =
    typeof nav?.deviceMemory === "number" && Number.isFinite(nav.deviceMemory) && nav.deviceMemory > 0
      ? nav.deviceMemory
      : null;
  const hardwareConcurrency =
    typeof nav?.hardwareConcurrency === "number" &&
    Number.isFinite(nav.hardwareConcurrency) &&
    nav.hardwareConcurrency > 0
      ? nav.hardwareConcurrency
      : null;
  const saveData = nav?.connection?.saveData === true;
  const slowNet = nav?.connection?.effectiveType === "slow-2g" || nav?.connection?.effectiveType === "2g";
  const lowSpec =
    saveData ||
    slowNet ||
    (deviceMemory !== null && deviceMemory <= 4) ||
    (hardwareConcurrency !== null && hardwareConcurrency <= 4);
  return { deviceMemory, hardwareConcurrency, saveData, lowSpec };
}

/**
 * True when the browser reports constrained RAM (<= 4 GB), CPU (<= 4 logical cores), or Save-Data / 2G.
 * Returns false when the browser omits these hints (e.g. Safari desktop, privacy-hardened browsers, tests).
 */
export function isLowSpecDevice(nav?: NavigatorHints): boolean {
  return deviceHints(nav).lowSpec;
}
