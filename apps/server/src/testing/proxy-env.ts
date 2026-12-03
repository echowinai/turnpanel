/**
 * Settings for a test that starts a whole server. On Windows the proxy listener is a loopback port fixed at 7338, so
 * servers started by test files that run side by side would collide; port 0 gives each its own.
 */
export const ownProxyPort: Record<string, string> =
  process.platform === "win32" ? { TURNPANEL_PROXY_SOCKET: "127.0.0.1:0" } : {};
