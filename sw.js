// 離線快取：先用快取立即開啟，同時在背景更新，下次啟動即為新版。
const CACHE = 'vocab-v3';
const ASSETS = ['./', 'app.css?v=3', 'app.js?v=3', 'manifest.webmanifest', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('vocab-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Gemini API 等外部請求一律直接走網路，不快取
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;

  const key = request.mode === 'navigate' ? './' : request;
  const update = caches.open(CACHE).then(async (cache) => {
    const response = await fetch(key, { cache: 'no-cache' });
    if (response.ok && !response.redirected) await cache.put(key, response.clone());
    return response;
  });
  event.waitUntil(update.catch(() => {}));
  event.respondWith(caches.match(key).then((hit) => hit || update));
});
