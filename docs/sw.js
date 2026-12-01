// AI Newsfeed service worker.
//
// App shell: network-first with a short timeout — a deploy is picked up on the
// next launch, but a slow or dead connection falls back to the cached shell
// after 3 s instead of leaving the app hanging on a blank screen.
// Fonts: cache-first (they are versioned and immutable).
// Everything else (Firestore, article images) is left to the browser.

const SHELL_CACHE = "ai-newsfeed-shell-v5";
const FONT_CACHE = "ai-newsfeed-fonts-v1";
const NETWORK_TIMEOUT_MS = 3000;

const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./logic.js",
  "./firebase-config.js",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(function (cache) {
      return cache.addAll(SHELL);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== SHELL_CACHE && k !== FONT_CACHE; })
            .map(function (k) { return caches.delete(k); })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

function shellResponse(req) {
  return caches.open(SHELL_CACHE).then(function (cache) {
    const network = fetch(req).then(function (resp) {
      if (resp && resp.ok) cache.put(req, resp.clone());
      return resp;
    });
    const timeout = new Promise(function (resolve) {
      setTimeout(resolve, NETWORK_TIMEOUT_MS, null);
    });
    const fromCache = function () {
      return cache.match(req, { ignoreSearch: req.mode === "navigate" }).then(function (hit) {
        if (hit || req.mode !== "navigate") return hit;
        return cache.match("./index.html");
      });
    };

    return Promise.race([network.catch(function () { return null; }), timeout]).then(function (resp) {
      if (resp) return resp;
      // Network failed or is slow: serve the cached copy; with nothing cached,
      // keep waiting for the network rather than failing early.
      return fromCache().then(function (hit) { return hit || network; });
    });
  });
}

function fontResponse(req) {
  return caches.open(FONT_CACHE).then(function (cache) {
    return cache.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (resp) {
        // Cross-origin stylesheet requests come back opaque (status 0) — still cacheable.
        if (resp && (resp.ok || resp.type === "opaque")) cache.put(req, resp.clone());
        return resp;
      });
    });
  });
}

self.addEventListener("fetch", function (event) {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    event.respondWith(shellResponse(req));
  } else if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    event.respondWith(fontResponse(req));
  }
});
