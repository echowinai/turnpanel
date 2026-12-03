/* The app shell cache and Web Push (notifications.md). The shell cache lets the installed app start offline:
   the page and its hashed assets come from the cache when the network is down. Nothing from the API is ever
   cached. The revision is written in at build time (vite.config.ts); a development server leaves the
   placeholder, and then this worker only handles push. */
const REVISION = "__BUILD_REVISION__";
const CACHE_ON = !REVISION.startsWith("__");
const CACHE = `turnpanel-shell-${REVISION}`;
const SHELL = ["/"];

self.addEventListener("install", (event) => {
  if (!CACHE_ON) return;
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Every other cache on this origin goes, not only older shells: an address that served TurnPanel v1 (the
      // same tunnel name) still holds v1's caches, and this worker is the only one that should answer here.
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

/* Paths that belong to the server and must always reach it. */
const LIVE = ["/api/", "/mcp", "/hooks/", "/sw.js", "/manifest", "/oauth/", "/app-content/"];
/* A space's port previews share the /spaces/ prefix with the app's own routes but are the space's pages. */
const PREVIEW = /^\/spaces\/[^/]+\/ports\//;

self.addEventListener("fetch", (event) => {
  if (!CACHE_ON) return;
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (LIVE.some((p) => url.pathname.startsWith(p)) || PREVIEW.test(url.pathname)) return;

  if (req.mode === "navigate") {
    // Network first so a new build shows up at once; the cached shell is for when the network is gone.
    event.respondWith(
      fetch(req)
        .then((res) => {
          // Only the app's own page may become the offline shell, never another HTML page the server sent.
          if (res.ok && (res.headers.get("content-type") ?? "").includes("text/html") && !res.redirected) {
            const copy = res.clone();
            void caches.open(CACHE).then((c) => c.put("/", copy));
          }
          return res;
        })
        .catch(async () => (await caches.match("/")) || Response.error()),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) {
    // Hashed assets never change under the same name, so the cache answers first.
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              void caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
  }
});

/* Web Push: the server sends a short title and body, never job content. */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = typeof data.title === "string" && data.title ? data.title : "TurnPanel";
  const body = typeof data.body === "string" ? data.body : "";
  const route = typeof data.route === "string" && data.route.startsWith("/") ? data.route : "/";
  event.waitUntil(self.registration.showNotification(title, { body, data: { route } }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const route = event.notification.data?.route || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      for (const w of windows) {
        if ("focus" in w) {
          w.navigate(route);
          return w.focus();
        }
      }
      return self.clients.openWindow(route);
    }),
  );
});
