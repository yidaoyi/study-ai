/* 来都来了 Service Worker（v1.7.0）
 * 策略：
 *  - index.html / 根路径：network-first（部署新版后首开必拿到新版，断网才用缓存）
 *  - 其他同源静态资源（app.js、outline.json、题库、图标）：stale-while-revalidate
 *    （先用缓存秒开，后台静默更新，下次刷新生效）
 *  - /.netlify/functions/*（AI 接口、数据接口）：永不缓存
 *  改了前端代码但线上没生效时，把 CACHE_VERSION 加一即可强制全员刷新。
 */
const CACHE_VERSION = "ldll-v1.7.0";

const CORE_CACHE = [
  "/index.html",
  "/app.js",
  "/outline.json",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) => cache.addAll(CORE_CACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== location.origin) return;          // 跨域（智谱/onepiece）不碰
  if (url.pathname.startsWith("/.netlify/")) return;   // 后端接口永不缓存

  // index.html / 根：network-first
  if (url.pathname === "/" || url.pathname === "/index.html") {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          const copy = resp.clone();
          caches.open(CACHE_VERSION).then((c) => c.put("/index.html", copy));
          return resp;
        })
        .catch(() =>
          caches.match("/index.html").then(
            (hit) => hit || new Response("离线中，且本地没有缓存页面", { status: 503 })
          )
        )
    );
    return;
  }

  // 其余静态资源：stale-while-revalidate
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      const hit = await cache.match(req);
      const network = fetch(req)
        .then((resp) => {
          if (resp && resp.ok) cache.put(req, resp.clone());
          return resp;
        })
        .catch(() => null);
      if (hit) {
        network.then((resp) => {
          if (resp && resp.ok) cache.put(req, resp.clone());
        });
        return hit;
      }
      const resp = await network;
      if (resp && resp.ok) {
        cache.put(req, resp.clone());
        return resp;
      }
      return new Response("离线中，且本地没有这份资源", { status: 503 });
    })()
  );
});
