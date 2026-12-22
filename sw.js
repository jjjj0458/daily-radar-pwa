/**
 * 每日雷達（Daily Radar）Service Worker
 *
 * 快取策略：
 * - ./data/*.json：Network-First（強制 cache: 'no-cache' 優先抓取最新日報，離線時自動回退快取）
 * - 頁面導覽（navigate）：Network-First（確保 PWA 重開取得最新頁面殼層，離線時回退 ./index.html）
 * - 靜態殼層資源：Cache-First（秒開離線閱讀體驗，並於版本更新時自動清理舊快取）
 */

const SHELL_CACHE = 'daily-radar-shell-v2';
const DATA_CACHE = 'daily-radar-data-v2';

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-maskable.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const activeCaches = new Set([SHELL_CACHE, DATA_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !activeCaches.has(k)).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

/**
 * 判斷請求是否屬於 ./data/*.json
 * @param {URL} url
 */
function isDataJsonRequest(url) {
  return url.origin === self.location.origin && /\/data\/[^/]+\.json$/.test(url.pathname);
}

/**
 * 判斷是否為同網域靜態資源或頁面導覽
 * @param {URL} url
 */
function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (!isSameOrigin(url)) return;

  // 日報資料：Network-First（強制繞過瀏覽器舊 HTTP 快取），確保每日更新即時呈現，離線可讀上次快取
  if (isDataJsonRequest(url)) {
    event.respondWith(
      fetch(url.href, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(DATA_CACHE).then((cache) => cache.put(url.href, copy));
          }
          return response;
        })
        .catch(() => caches.match(url.href).then((res) => res || caches.match(request)))
    );
    return;
  }

  // 頁面導覽（包含根網址或 ?date=YYYY-MM-DD）：Network-First，離線時統一回退 ./index.html
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 靜態殼層資源：Cache-First，未命中時走網路並寫入快取
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => {
          return new Response('離線狀態無法載入資源', {
            status: 503,
            statusText: 'Service Unavailable',
          });
        });
    })
  );
});
