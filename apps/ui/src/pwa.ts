/**
 * Registers the service worker that caches the app shell (public/sw.js), so an installed app starts offline.
 * It is the same worker and the same registration that Web Push uses (workspace/webpush.ts); registering twice
 * returns the existing one. A failure is not an error: the app works without it.
 */
export function registerShellWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const register = () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Unsupported context (private window, http on a non-local address): the app runs online only.
    });
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}
