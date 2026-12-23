/**
 * 每日雷達（Daily Radar）Service Worker
 *
 * 快取策略（v10 — 確保 HTML / CSS / JS 永遠版本一致，絕不快取空或異常回應）：
 * - ./data/*.json：Network-First（強制 cache: 'no-cache'，驗證 ok + JSON + 非空後才快取，失敗或異常自動回退 DATA_CACHE）
 * - 頁面導覽（navigate）與核心殼層程式碼（index.html / styles.css / app.js）：
 *   Network-First（強制 cache: 'no-cache'），杜絕跨版混載舊 JS / 新 HTML，離線時自動回退 SHELL_CACHE
 * - 靜態圖示與 manifest：Cache-First（限定 SHELL_CACHE，未命中再走網路）
 */

const SHELL_CACHE = 'daily-radar-shell-v10';
const DATA_CACHE = 'daily-radar-data-v3';

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css?v=10',
  './app.js?v=10',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-maskable.svg',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

/**
 * 驗證回應是否可安全寫入快取（避免快取非 2xx、opaque、204 或 0 位元組回應）
 * @param {Response | undefined | null} response
 */
function isCacheableBasicResponse(response) {
  if (!response || !response.ok) return false;
  if (response.type !== 'basic' && response.type !== 'cors') return false;
  if (response.status === 204 || response.status === 205) return false;
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) === 0) return false;
  return true;
}

/**
 * 預載單一殼層資源並繞過 HTTP 快取（避免 GitHub Pages max-age=600 汙染新快取）
 * @param {Cache} cache
 * @param {string} assetUrl
 */
async function precacheAsset(cache, assetUrl) {
  const req = new Request(assetUrl, { cache: 'no-cache' });
  const response = await fetch(req);
  if (!isCacheableBasicResponse(response)) {
    throw new Error(`Precache failed for ${assetUrl}: HTTP ${response ? response.status : 'unknown'}`);
  }
  await cache.put(assetUrl, response.clone());
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => Promise.all(SHELL_ASSETS.map((asset) => precacheAsset(cache, asset))))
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

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/**
 * 判斷請求是否屬於 ./data/*.json
 * @param {URL} url
 */
function isDataJsonRequest(url) {
  return url.origin === self.location.origin && /\/data\/[^/]+\.json$/.test(url.pathname);
}

/**
 * 判斷是否為核心殼層程式碼（HTML / CSS / JS），一律採 Network-First 避免跨版不匹配
 * @param {URL} url
 */
function isShellCodeAsset(url) {
  return /\/(?:index\.html|styles\.css|app\.js)?$/.test(url.pathname);
}

/**
 * 判斷是否為同網域資源
 * @param {URL} url
 */
function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

/**
 * 驗證 JSON 回應內容非空且為合法 JSON（防止 Captive Portal HTML 或截斷資料汙染快取）
 * @param {Response} response
 */
async function isValidJsonResponse(response) {
  if (!isCacheableBasicResponse(response)) return false;
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.includes('json') && !contentType.includes('text/plain')) {
    return false;
  }
  try {
    const text = await response.clone().text();
    if (!text || !text.trim()) return false;
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * 從 DATA_CACHE 安全讀取離線備援
 * @param {string} canonicalUrl
 * @param {Request} request
 */
async function matchCachedData(canonicalUrl, request) {
  const cache = await caches.open(DATA_CACHE);
  const direct = await cache.match(canonicalUrl);
  if (direct) return direct;
  const byRequest = await cache.match(request, { ignoreSearch: true });
  if (byRequest) return byRequest;
  return new Response(JSON.stringify({ error: 'offline_data_unavailable' }), {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/**
 * 從 SHELL_CACHE 安全讀取離線備援
 * @param {Request} request
 * @param {boolean} isNavigate
 */
async function matchCachedShell(request, isNavigate) {
  const cache = await caches.open(SHELL_CACHE);
  if (isNavigate) {
    const html = (await cache.match('./index.html')) || (await cache.match('./'));
    if (html) return html;
    return new Response(
      '<!DOCTYPE html><html lang="zh-Hant"><meta charset="UTF-8"><title>每日雷達（離線）</title><body style="font-family:sans-serif;padding:24px;text-align:center"><h1>目前處於離線狀態</h1><p>請重新連線後再重新整理頁面。</p></body></html>',
      {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }
    );
  }

  const exact = await cache.match(request);
  if (exact) return exact;
  const relaxed = await cache.match(request, { ignoreSearch: true });
  if (relaxed) return relaxed;
  return new Response('離線狀態無法載入資源', {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (!isSameOrigin(url)) return;

  // 1. 日報資料：Network-First（強制繞過瀏覽器舊 HTTP 快取），驗證合法 JSON 才寫入快取，異常自動回退快取
  if (isDataJsonRequest(url)) {
    const canonicalUrl = `${url.origin}${url.pathname}`;
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(canonicalUrl, { cache: 'no-cache' });
          if (await isValidJsonResponse(response)) {
            const copy = response.clone();
            const cache = await caches.open(DATA_CACHE);
            cache.put(canonicalUrl, copy).catch(() => {});
            return response;
          }
          // 非 2xx 或非合法 JSON 時優先嘗試回退有效快取
          const cached = await matchCachedData(canonicalUrl, request);
          if (cached.ok) return cached;
          return response;
        } catch {
          return matchCachedData(canonicalUrl, request);
        }
      })()
    );
    return;
  }

  // 2. 頁面導覽（包含根網址或 ?date=YYYY-MM-DD）：Network-First（no-cache），離線回退 ./index.html
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request, { cache: 'no-cache' });
          if (isCacheableBasicResponse(response)) {
            const copy = response.clone();
            const cache = await caches.open(SHELL_CACHE);
            cache.put('./index.html', copy).catch(() => {});
            return response;
          }
          const cached = await matchCachedShell(request, true);
          if (cached.ok) return cached;
          return response;
        } catch {
          return matchCachedShell(request, true);
        }
      })()
    );
    return;
  }

  // 3. 核心殼層程式碼（styles.css / app.js / index.html）：Network-First，確保與 HTML 嚴格版本一致
  if (isShellCodeAsset(url)) {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request, { cache: 'no-cache' });
          if (isCacheableBasicResponse(response)) {
            const copy = response.clone();
            const cache = await caches.open(SHELL_CACHE);
            cache.put(request, copy).catch(() => {});
            return response;
          }
          const cached = await matchCachedShell(request, false);
          if (cached.ok) return cached;
          return response;
        } catch {
          return matchCachedShell(request, false);
        }
      })()
    );
    return;
  }

  // 4. 其他同網域靜態資源（圖示、manifest）：Cache-First（限定 SHELL_CACHE）
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (isCacheableBasicResponse(response)) {
          cache.put(request, response.clone()).catch(() => {});
        }
        return response;
      } catch {
        return matchCachedShell(request, false);
      }
    })()
  );
});
