const SHELL_PREFIX = "odine-shell-";
const CACHE_NAME = `${SHELL_PREFIX}v34`;
const HOSTNAME = self.location.hostname;
const IS_LOCAL_DEV =
  HOSTNAME === "127.0.0.1" ||
  HOSTNAME === "localhost" ||
  /^192\.168\./.test(HOSTNAME) ||
  /^10\./.test(HOSTNAME) ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(HOSTNAME);

const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./assets/logo-mark.svg",
  "./assets/logo-wordmark.svg",
  "./assets/icons/icon-192.png",
  "./assets/icons/icon-512.png",
  "./assets/icons/maskable-512.png",
  "./assets/icons/apple-touch-icon-180.png",
  "./assets/fonts/Vazirmatn-Variable.woff2",
  "./assets/wallpapers/leaves.webp",
  "./assets/signatures/vivid.svg",
  "./assets/signatures/iran.png",
  "./assets/signatures/stipple-petal.svg",
  "./assets/signatures/woven-prism.svg",
  "./styles/tokens.css",
  "./styles/base.css",
  "./styles/layout.css",
  "./styles/components.css",
  "./styles/views.css",
  "./styles/pages.css",
  "./styles/miniPlayer.css",
  "./styles/kineticLyrics.css",
  "./styles/firstRun.css",
  "./styles/apk.css",
  "./src/main.js",
  "./src/pwa.js",
  "./src/core/eventBus.js",
  "./src/core/store.js",
  "./src/core/utils.js",
  "./src/core/router.js",
  "./src/core/stats.js",
  "./src/core/derived.js",
  "./src/core/artistPhotos.js",
  "./src/core/relatedTracks.js",
  "./src/core/importer.js",
  "./src/core/folderSync.js",
  "./src/core/importWorker.js",
  "./src/core/playlistIO.js",
  "./src/core/treemapLayout.js",
  "./src/i18n/index.js",
  "./src/i18n/locales/fa.js",
  "./src/i18n/locales/en.js",
  "./src/storage/db.js",
  "./src/lyrics/parser.js",
  "./src/lyrics/controller.js",
  "./src/lyrics/lrclib.js",
  "./src/lyrics/lyricsplus.js",
  "./src/lyrics/netease.js",
  "./src/lyrics/quran.js",
  "./src/lyrics/translator.js",
  "./src/audio/engine.js",
  "./src/audio/tags.js",
  "./src/audio/tagWriter.js",
  "./src/audio/dsp/eqNode.js",
  "./src/audio/dsp/normalizer.js",
  "./src/audio/dsp/analyser.js",
  "./src/audio/dsp/trackAnalyzer.js",
  "./src/ui/icons.js",
  "./src/ui/a11y.js",
  "./src/ui/toast.js",
  "./src/ui/wallpapers.js",
  "./src/ui/renderer.js",
  "./src/ui/pages/statsPage.js",
  "./src/ui/pages/albumPage.js",
  "./src/ui/pages/artistPage.js",
  "./src/ui/playerBar.js",
  "./src/ui/rightPanel.js",
  "./src/ui/customSelect.js",
  "./src/ui/nowPlaying.js",
  "./src/ui/kineticLyrics.js",
  "./src/ui/miniPlayer.js",
  "./src/ui/lyricsStudio.js",
  "./src/ui/audioDrawer.js",
  "./src/ui/settingsModal.js",
  "./src/ui/batchLyricsModal.js",
  "./src/ui/multiSelect.js",
  "./src/ui/slidingPills.js",
  "./src/ui/firstRun.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(APP_SHELL.map((url) => cache.add(url))),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            // Only delete ODINE's own caches. Cache Storage is shared by every
            // app on the same github.io origin, so other PWAs live here too.
            .filter((key) => key.startsWith(SHELL_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Network-first in local dev so edits always appear immediately on reload
  if (IS_LOCAL_DEV) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (
            response && 
            response.status === 200 &&
            response.type === "basic"
          ) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() =>
          caches.open(CACHE_NAME).then((cache) =>
            cache
              .match(request)
              .then(
                (c) =>
                  c ||
                  (request.mode === "navigate"
                    ? cache.match("./index.html")
                    : undefined),
              ),
          ),
        ),
    );
    return;
  }

  // Stale-while-revalidate / cache fallback for offline PWA usage
  // Always match only inside ODINE's own cache so other PWAs on the same
  // origin (e.g. Lector on physlvr.github.io) can never bleed through.
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(request).then((cached) => {
        const networkFetch = fetch(request)
          .then((response) => {
            if (
              response &&
              response.status === 200 &&
              response.type === "basic"
            ) {
              const clone = response.clone();
              cache.put(request, clone);
            }
            return response;
          })
          .catch(() => undefined);
        if (cached) {
          event.waitUntil(networkFetch);
          return cached;
        }
        return networkFetch.then(
          (res) =>
            res ||
            (request.mode === "navigate"
              ? cache.match("./index.html")
              : undefined),
        );
      }),
    ),
  );
});
