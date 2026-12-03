/**
 * The Chrome for Testing build that spaces on the host download for their browser (browser.md section 1): one
 * version for every platform, with each archive's size and SHA-256 so a download is checked before it is unpacked.
 * `scripts/pin-chrome-for-testing.mjs` moves the pin to the current stable release; a release carries the pin it was
 * built with, so updating TurnPanel updates the browser.
 */
export const CHROME_FOR_TESTING = {
  version: "157.0.8103.78",
  archives: {
    "linux-arm64": {
      size: 203144198,
      sha256: "f354d666822a11d8fe99e923c44be77dd226fab2750c5b5947e6318818bf10f1",
    },
    linux64: {
      size: 203266906,
      sha256: "9223832977a13db3646201b1341c1f9cf08afa3ceae92540116d7b0c062364fb",
    },
    "mac-arm64": {
      size: 196634479,
      sha256: "bf3b49d0fe62a62397e98641aa736ef813c46014f03ec13d4913442e6966c7fc",
    },
    "mac-x64": {
      size: 207246731,
      sha256: "8f9590a4e011ba4ea135f50c711f8bf2c7f32b1fac20de68d1b85f010f095ab3",
    },
    win64: {
      size: 209854321,
      sha256: "5f6ec40206407112702e163bf694d07f9fdc8ccbd346c70ce61fa62f716493f9",
    },
  },
} as const;

export type ChromeForTestingPlatform = keyof (typeof CHROME_FOR_TESTING)["archives"];

/** Chrome for Testing's name for this computer, or undefined where it publishes no build (32-bit, FreeBSD). */
export function chromeForTestingPlatform(
  platform: NodeJS.Platform,
  arch: string,
): ChromeForTestingPlatform | undefined {
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : arch === "x64" ? "mac-x64" : undefined;
  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : arch === "x64" ? "linux64" : undefined;
  if (platform === "win32") return arch === "x64" || arch === "arm64" ? "win64" : undefined;
  return undefined;
}

/** The program inside an unpacked archive, relative to the folder it was unpacked into. */
export function chromeForTestingExecutable(p: ChromeForTestingPlatform): string[] {
  const top = `chrome-${p}`;
  if (p === "mac-arm64" || p === "mac-x64")
    return [top, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"];
  if (p === "win64") return [top, "chrome.exe"];
  return [top, "chrome"];
}
