/**
 * 每日雷達（Daily Radar）前端應用程式（純 ES Module，零相依套件）
 *
 * 安全性原則：
 * - 所有動態內容皆透過 DOM createElement 與 textContent 寫入，絕不使用 innerHTML 渲染 JSON 資料。
 * - 所有外部連結均驗證為 http(s)，並強制加上 target="_blank" 與 rel="noopener noreferrer"。
 */

const VALID_TABS = new Set(['overview', 'market', 'game', 'hn']);
const THEME_STORAGE_KEY = 'daily-radar-theme';
const INSTALL_DISMISS_KEY = 'daily-radar-install-dismissed';

const state = {
  indexData: null,
  defaultDate: '',
  requestedDate: '',
  currentDate: '',
  digest: null,
  cacheByDate: new Map(),
  lastIndexFetchedAt: 0,
  activeTab: 'overview',
  searchQuery: '',
  hnCategory: '全部',
  deferredInstallPrompt: null,
  toastTimer: null,
};

// DOM 節點參考
const els = {
  appRoot: document.getElementById('app-root'),
  dateSelect: document.getElementById('date-select'),
  searchInput: document.getElementById('search-input'),
  searchClear: document.getElementById('search-clear'),
  searchStatus: document.getElementById('search-status'),
  shareBtn: document.getElementById('share-btn'),
  themeToggle: document.getElementById('theme-toggle'),
  brandHome: document.getElementById('brand-home'),
  footerMeta: document.getElementById('footer-meta'),
  installBanner: document.getElementById('install-banner'),
  installBannerText: document.getElementById('install-banner-text'),
  installActionBtn: document.getElementById('install-action-btn'),
  installDismissBtn: document.getElementById('install-dismiss-btn'),
  toast: document.getElementById('toast'),
  tabButtons: Array.from(document.querySelectorAll('[data-tab]')),
};

/* ==========================================================================
   工具函式（安全 DOM 建構與連結驗證）
   ========================================================================== */

/**
 * 安全建立 DOM 元素
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param {Array<Node | string | null | undefined>} [children]
 */
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') {
      node.className = value;
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key === 'dataset' && typeof value === 'object') {
      for (const [dKey, dVal] of Object.entries(value)) {
        node.dataset[dKey] = String(dVal);
      }
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/**
 * 驗證並回傳安全的 http(s) URL
 * @param {string} rawUrl
 */
function safeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 將 YYYY-MM-DD 格式化為繁中日期顯示
 * @param {string} dateStr
 */
function formatDisplayDate(dateStr) {
  const match = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateStr || '';
  return `${match[1]} 年 ${Number(match[2])} 月 ${Number(match[3])} 日`;
}

/**
 * 顯示輕量 Toast 通知
 * @param {string} message
 */
function showToast(message) {
  if (!els.toast) return;
  els.toast.textContent = message;
  els.toast.hidden = false;
  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
  }
  state.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 2600);
}

/* ==========================================================================
   主題管理（淺色／深色）
   ========================================================================== */

function getCurrentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme, persist = false) {
  document.documentElement.setAttribute('data-theme', theme);
  els.themeToggle?.setAttribute(
    'aria-label',
    theme === 'dark' ? '切換為淺色模式' : '切換為深色模式'
  );
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // 略過儲存受限環境
    }
  }
}

function initTheme() {
  applyTheme(getCurrentTheme(), false);

  els.themeToggle?.addEventListener('click', () => {
    const next = getCurrentTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next, true);
    showToast(next === 'dark' ? '已切換為深色模式' : '已切換為淺色模式');
  });

  if (window.matchMedia) {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener?.('change', (evt) => {
      try {
        if (!localStorage.getItem(THEME_STORAGE_KEY)) {
          applyTheme(evt.matches ? 'dark' : 'light', false);
        }
      } catch {
        applyTheme(evt.matches ? 'dark' : 'light', false);
      }
    });
  }
}

/* ==========================================================================
   PWA 安裝提示與 Service Worker 註冊
   ========================================================================== */

function isStandaloneMode() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

function isIosSafari() {
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua);
  const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
  return isIos && isSafari;
}

function isInstallDismissed() {
  try {
    return localStorage.getItem(INSTALL_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

function initPwaInstall() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
        // 開發或受限環境註冊失敗時不中斷閱讀體驗
      });
    });
  }

  if (isStandaloneMode() || isInstallDismissed()) {
    return;
  }

  window.addEventListener('beforeinstallprompt', (evt) => {
    evt.preventDefault();
    state.deferredInstallPrompt = evt;
    els.installBannerText.textContent = '將「每日雷達」加入主畫面，離線也能快速閱讀每日精選。';
    els.installActionBtn.hidden = false;
    els.installBanner.hidden = false;
  });

  els.installActionBtn?.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    try {
      await state.deferredInstallPrompt.userChoice;
    } finally {
      state.deferredInstallPrompt = null;
      els.installBanner.hidden = true;
    }
  });

  els.installDismissBtn?.addEventListener('click', () => {
    els.installBanner.hidden = true;
    try {
      localStorage.setItem(INSTALL_DISMISS_KEY, '1');
    } catch {
      // 略過
    }
  });

  // iOS Safari 不觸發 beforeinstallprompt，顯示輕量手動引導
  if (isIosSafari()) {
    els.installBannerText.textContent = 'iOS 提示：點選 Safari 底部「分享」→「加入主畫面」，即可像 App 一樣閱讀。';
    els.installActionBtn.hidden = true;
    els.installBanner.hidden = false;
  }
}

/* ==========================================================================
   一鍵分享（Web Share API + 剪貼簿備援）
   ========================================================================== */

async function handleShare() {
  const dateLabel = state.currentDate ? `（${state.currentDate}）` : '';
  const channelLabels = {
    overview: '每日公開精選總覽',
    market: '市場雷達',
    game: '遊戲圈雷達',
    hn: 'HN 每日精選',
  };
  const title = `每日雷達${dateLabel}｜${channelLabels[state.activeTab] || '每日精選'}`;
  const text = `查看 ${title}：市場重點、遊戲圈焦點與 Hacker News 精選整理。`;
  const url = window.location.href;

  if (navigator.share) {
    try {
      await navigator.share({ title, text, url });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(`${title}\n${url}`);
      showToast('已複製今日雷達連結');
      return;
    }
  } catch {
    // 繼續嘗試傳統複製備援
  }

  // 最後備援：建立暫時 textarea 複製
  const helper = document.createElement('textarea');
  helper.value = `${title}\n${url}`;
  helper.setAttribute('readonly', '');
  helper.style.position = 'fixed';
  helper.style.opacity = '0';
  document.body.appendChild(helper);
  helper.select();
  try {
    document.execCommand('copy');
    showToast('已複製今日雷達連結');
  } catch {
    showToast('請從瀏覽器網址列複製連結分享');
  } finally {
    document.body.removeChild(helper);
  }
}

/* ==========================================================================
   資料載入與狀態同步
   ========================================================================== */

/**
 * 取得台灣時間（Asia/Taipei）今日日期 YYYY-MM-DD
 */
function getTaipeiToday() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // 退回 UTC+8 計算（台灣無日光節約時間）
  }
  const taipeiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return taipeiNow.toISOString().slice(0, 10);
}

/**
 * 計算預設應顯示的日期：優先台灣時間今天（若存在於索引），否則顯示最新一天（dates[0]）
 * @param {{ dates?: Array<{ date: string }> } | null} indexData
 */
function resolveDefaultDate(indexData) {
  const dates = Array.isArray(indexData?.dates) ? indexData.dates : [];
  if (dates.length === 0) return '';
  const availableDates = new Set(dates.map((d) => d.date));
  const taipeiToday = getTaipeiToday();
  if (availableDates.has(taipeiToday)) {
    return taipeiToday;
  }
  return dates[0].date;
}

/**
 * 從目前網址解析分頁與可選的 ?date=YYYY-MM-DD（相容舊版 #tab?date= 格式）
 */
function parseRouteFromLocation() {
  let nextTab = 'overview';
  let nextDate = '';

  const searchParams = new URLSearchParams(window.location.search);
  const queryDate = searchParams.get('date');
  if (queryDate && /^\d{4}-\d{2}-\d{2}$/.test(queryDate)) {
    nextDate = queryDate;
  }

  const rawHash = window.location.hash.replace(/^#/, '');
  if (rawHash) {
    const [tabPart, hashQueryPart] = rawHash.split('?');
    if (VALID_TABS.has(tabPart)) {
      nextTab = tabPart;
    }
    if (!nextDate && hashQueryPart) {
      const hashParams = new URLSearchParams(hashQueryPart);
      const hashDate = hashParams.get('date');
      if (hashDate && /^\d{4}-\d{2}-\d{2}$/.test(hashDate)) {
        nextDate = hashDate;
      }
    }
  }

  state.activeTab = nextTab;
  state.requestedDate = nextDate;
}

/**
 * 同步瀏覽器網址：
 * - 顯示預設日期（當天／最新一天）時移除 ?date=，保持根網址乾淨以便分享永遠開啟當天
 * - 僅在手動切換到過去日期時才加上 ?date=YYYY-MM-DD
 * - overview 分頁不加多餘 #overview，其他分頁使用 #market / #game / #hn
 */
function syncUrlWithState() {
  const url = new URL(window.location.href);
  const isPastDate = Boolean(
    state.currentDate && state.defaultDate && state.currentDate !== state.defaultDate
  );

  if (isPastDate) {
    url.searchParams.set('date', state.currentDate);
  } else {
    url.searchParams.delete('date');
  }

  url.hash = state.activeTab && state.activeTab !== 'overview' ? `#${state.activeTab}` : '';

  const currentRelative = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const nextRelative = `${url.pathname}${url.search}${url.hash}`;
  if (currentRelative !== nextRelative) {
    history.replaceState(null, '', nextRelative);
  }
}

async function fetchJson(relativeUrl) {
  const res = await fetch(relativeUrl, { cache: 'no-cache' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

async function loadArchiveIndex() {
  renderLoading('正在載入日報索引…');
  try {
    const indexData = await fetchJson('./data/index.json');
    if (!indexData || !Array.isArray(indexData.dates) || indexData.dates.length === 0) {
      throw new Error('索引檔案中沒有可用的日報日期');
    }

    state.indexData = indexData;
    state.lastIndexFetchedAt = Date.now();
    state.defaultDate = resolveDefaultDate(indexData);
    populateDateSelect(indexData.dates);

    const availableDates = new Set(indexData.dates.map((d) => d.date));
    const initialDate =
      state.requestedDate && availableDates.has(state.requestedDate)
        ? state.requestedDate
        : state.defaultDate;

    await selectDate(initialDate);
  } catch (err) {
    renderError('無法載入日報索引', `請確認網路連線或稍後重試（${err.message}）。`, () => {
      loadArchiveIndex();
    });
  }
}

/**
 * 手機 PWA 從背景回到前景時，若目前停留在預設當日視圖且距上次檢查超過 60 秒，
 * 重新抓一次最新 index.json（cache: no-cache），若已跨日或有新日報即自動切換至當天
 */
async function refreshOnResume() {
  if (!state.indexData) return;
  if (Date.now() - state.lastIndexFetchedAt < 60_000) return;

  const viewingDefault = !state.currentDate || state.currentDate === state.defaultDate;
  if (!viewingDefault) return;

  try {
    const freshIndex = await fetchJson('./data/index.json');
    if (!freshIndex || !Array.isArray(freshIndex.dates) || freshIndex.dates.length === 0) {
      return;
    }

    state.indexData = freshIndex;
    state.lastIndexFetchedAt = Date.now();
    const nextDefaultDate = resolveDefaultDate(freshIndex);
    state.defaultDate = nextDefaultDate;
    populateDateSelect(freshIndex.dates);

    if (nextDefaultDate && nextDefaultDate !== state.currentDate) {
      await selectDate(nextDefaultDate, { forceReload: true });
    } else if (state.currentDate) {
      els.dateSelect.value = state.currentDate;
      syncUrlWithState();
    }
  } catch {
    // 離線或暫時無網路時維持目前畫面，不打擾閱讀
  }
}

function populateDateSelect(dates) {
  els.dateSelect.textContent = '';
  for (const item of dates) {
    const opt = el('option', { value: item.date, text: item.date });
    els.dateSelect.appendChild(opt);
  }
  els.dateSelect.disabled = false;
}

async function selectDate(dateStr, options = {}) {
  state.currentDate = dateStr;
  state.hnCategory = '全部';
  els.dateSelect.value = dateStr;
  syncUrlWithState();

  if (!options.forceReload && state.cacheByDate.has(dateStr)) {
    state.digest = state.cacheByDate.get(dateStr);
    updateFooterMeta();
    render();
    return;
  }

  renderLoading(`正在載入 ${dateStr} 日報…`);
  try {
    const entry = state.indexData?.dates.find((d) => d.date === dateStr);
    const dataPath = entry?.file || `./data/${dateStr}.json`;
    const digest = await fetchJson(dataPath);
    state.cacheByDate.set(dateStr, digest);
    state.digest = digest;
    updateFooterMeta();
    render();
  } catch (err) {
    renderError(`無法載入 ${dateStr} 的日報`, `請檢查連線狀態後重試（${err.message}）。`, () => {
      selectDate(dateStr, options);
    });
  }
}

function setActiveTab(tab, shouldScrollTop = true) {
  if (!VALID_TABS.has(tab)) return;
  state.activeTab = tab;
  for (const btn of els.tabButtons) {
    const isActive = btn.dataset.tab === tab;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  }
  syncUrlWithState();
  render();
  if (shouldScrollTop) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function updateFooterMeta() {
  if (!state.digest || !els.footerMeta) return;
  const times = ['market', 'game', 'hn']
    .map((k) => state.digest.channels?.[k]?.updatedAt)
    .filter(Boolean);
  const latestUpdate = times[times.length - 1] || state.digest.date;
  els.footerMeta.textContent = `資料更新至：${latestUpdate}`;
}

/* ==========================================================================
   搜尋與篩選邏輯
   ========================================================================== */

function matchesSearch(item, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  const haystack = [
    item.title,
    item.originalTitle,
    item.summary,
    item.deepSummary,
    item.whyItMatters,
    item.category,
    item.sectionTitle,
    item.meta?.sourceDomain,
    item.meta?.time,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

/* ==========================================================================
   卡片與共用 UI 建構器
   ========================================================================== */

function createExternalLink(href, label, className = 'card-link') {
  const safe = safeHttpUrl(href);
  if (!safe) return null;
  return el('a', {
    className,
    href: safe,
    target: '_blank',
    rel: 'noopener noreferrer',
    text: label,
  });
}

function createMarketOrGameCard(item, channelKey, options = {}) {
  const badgeClass = channelKey === 'market' ? 'badge-market' : 'badge-game';
  const featuredClass = options.featured
    ? channelKey === 'market'
      ? 'is-featured-market'
      : 'is-featured-game'
    : '';

  const topMeta = [];
  if (options.showChannelBadge) {
    topMeta.push(
      el('span', {
        className: `badge ${badgeClass}`,
        text: channelKey === 'market' ? '📈 市場' : '🎮 遊戲',
      })
    );
  }
  if (item.meta?.badge) {
    topMeta.push(el('span', { className: `badge ${badgeClass}`, text: item.meta.badge }));
  } else if (item.sectionTitle && options.showSectionBadge !== false) {
    topMeta.push(el('span', { className: 'badge badge-neutral', text: item.sectionTitle }));
  }
  if (item.meta?.time) {
    topMeta.push(el('span', { text: `🕒 ${item.meta.time}` }));
  }
  if (options.indexNumber) {
    topMeta.unshift(el('span', { className: 'card-rank', text: `#${options.indexNumber}` }));
  }

  const safeUrl = safeHttpUrl(item.url);
  const titleNode = safeUrl
    ? el('h3', { className: 'card-title' }, [
        el('a', {
          className: 'card-title-link',
          href: safeUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: item.title,
        }),
      ])
    : el('h3', { className: 'card-title', text: item.title });

  const links = [];
  const sourceLink = createExternalLink(item.url, '閱讀來源 ↗');
  if (sourceLink) links.push(sourceLink);

  return el('article', { className: `news-card ${featuredClass}`.trim() }, [
    topMeta.length > 0 ? el('div', { className: 'card-meta-top' }, topMeta) : null,
    titleNode,
    el('p', { className: 'card-summary', text: item.summary }),
    links.length > 0
      ? el('div', { className: 'card-footer' }, [
          item.meta?.sourceDomain
            ? el('span', { className: 'card-stats', text: item.meta.sourceDomain })
            : null,
          el('div', { className: 'card-links' }, links),
        ])
      : null,
  ]);
}

function createHnCard(item, options = {}) {
  const useDeep = Boolean(options.preferDeep && item.deepSummary);
  const bodyText = useDeep ? item.deepSummary : item.summary;

  const topMeta = [];
  if (typeof item.rank === 'number') {
    topMeta.push(el('span', { className: 'card-rank', text: `#${item.rank}` }));
  }
  if (options.showChannelBadge) {
    topMeta.push(el('span', { className: 'badge badge-hn', text: '📰 HN' }));
  }
  if (item.category) {
    topMeta.push(el('span', { className: 'badge badge-neutral', text: item.category }));
  }
  if (item.meta?.isBreaking) {
    topMeta.push(el('span', { className: 'badge badge-breaking', text: '🚨 重大' }));
  }
  if (item.meta?.isDeepRead) {
    topMeta.push(el('span', { className: 'badge badge-hn', text: '⭐ 深讀' }));
  }

  const safeUrl = safeHttpUrl(item.url);
  const titleNode = safeUrl
    ? el('h3', { className: 'card-title' }, [
        el('a', {
          className: 'card-title-link',
          href: safeUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: item.title,
        }),
      ])
    : el('h3', { className: 'card-title', text: item.title });

  const statsNodes = [];
  if (typeof item.points === 'number') {
    statsNodes.push(el('span', { text: `▲ ${item.points}` }));
  }
  if (typeof item.comments === 'number') {
    statsNodes.push(el('span', { text: `💬 ${item.comments}` }));
  }
  if (item.meta?.sourceDomain) {
    statsNodes.push(el('span', { text: item.meta.sourceDomain }));
  }

  const links = [];
  const sourceLink = createExternalLink(item.url, '原文 ↗');
  if (sourceLink) links.push(sourceLink);
  const hnLink = createExternalLink(item.hnUrl, 'HN 討論 ↗', 'card-link is-hn');
  if (hnLink) links.push(hnLink);

  const whyNode =
    useDeep && item.whyItMatters
      ? el('p', { className: 'card-why' }, [
          el('strong', { text: '為何值得看：' }),
          item.whyItMatters,
        ])
      : null;

  return el(
    'article',
    { className: `news-card ${useDeep ? 'is-featured-hn' : ''}`.trim() },
    [
      el('div', { className: 'card-meta-top' }, topMeta),
      titleNode,
      item.originalTitle
        ? el('p', { className: 'card-original-title', text: item.originalTitle })
        : null,
      el('p', { className: 'card-summary', text: bodyText }),
      whyNode,
      el('div', { className: 'card-footer' }, [
        el('div', { className: 'card-stats' }, statsNodes),
        el('div', { className: 'card-links' }, links),
      ]),
    ]
  );
}

/* ==========================================================================
   四大視圖渲染（總覽 / 市場 / 遊戲 / HN）
   ========================================================================== */

function renderOverview(digest, query) {
  const { market, game, hn } = digest.channels;

  // 若正在輸入搜尋關鍵字，直接於總覽彙整跨頻道符合結果
  if (query) {
    const marketMatches = market.items.filter((i) => matchesSearch(i, query));
    const gameMatches = game.items.filter((i) => matchesSearch(i, query));
    const hnMatches = hn.items.filter((i) => matchesSearch(i, query));
    const total = marketMatches.length + gameMatches.length + hnMatches.length;

    updateSearchStatus(`在全部頻道找到 ${total} 則符合「${query}」的內容`);

    if (total === 0) {
      return [createEmptySearchState(query)];
    }

    const blocks = [];
    if (marketMatches.length > 0) {
      blocks.push(
        el('section', { className: 'section-block' }, [
          el('div', { className: 'section-header' }, [
            el('h2', { className: 'section-title', text: `📈 市場雷達（${marketMatches.length}）` }),
          ]),
          el(
            'div',
            { className: 'card-list' },
            marketMatches.map((item) => createMarketOrGameCard(item, 'market'))
          ),
        ])
      );
    }
    if (gameMatches.length > 0) {
      blocks.push(
        el('section', { className: 'section-block' }, [
          el('div', { className: 'section-header' }, [
            el('h2', { className: 'section-title', text: `🎮 遊戲圈雷達（${gameMatches.length}）` }),
          ]),
          el(
            'div',
            { className: 'card-list' },
            gameMatches.map((item) => createMarketOrGameCard(item, 'game'))
          ),
        ])
      );
    }
    if (hnMatches.length > 0) {
      blocks.push(
        el('section', { className: 'section-block' }, [
          el('div', { className: 'section-header' }, [
            el('h2', { className: 'section-title', text: `📰 HN 每日精選（${hnMatches.length}）` }),
          ]),
          el(
            'div',
            { className: 'card-list' },
            hnMatches.map((item) => createHnCard(item, { preferDeep: true }))
          ),
        ])
      );
    }
    return blocks;
  }

  updateSearchStatus('');

  // 1. 總覽頁首卡片
  const hero = el('section', { className: 'hero-card' }, [
    el('span', { className: 'hero-eyebrow', text: `每日公開日報・${digest.date}` }),
    el('h1', { className: 'hero-title', text: `${formatDisplayDate(digest.date)} 精選摘要` }),
    el('p', {
      className: 'hero-meta',
      text: `匯整今日市場、遊戲與 Hacker News 重點，點擊下方頻道即可深入瀏覽。`,
    }),
    el('div', { className: 'hero-stats' }, [
      el(
        'button',
        {
          type: 'button',
          className: 'stat-pill',
          dataset: { channel: 'market' },
          onClick: () => setActiveTab('market'),
        },
        [
          el('span', { className: 'stat-label', text: '📈 市場雷達' }),
          el('span', { className: 'stat-count', text: `${market.items.length} 則` }),
        ]
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'stat-pill',
          dataset: { channel: 'game' },
          onClick: () => setActiveTab('game'),
        },
        [
          el('span', { className: 'stat-label', text: '🎮 遊戲圈' }),
          el('span', { className: 'stat-count', text: `${game.items.length} 則` }),
        ]
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'stat-pill',
          dataset: { channel: 'hn' },
          onClick: () => setActiveTab('hn'),
        },
        [
          el('span', { className: 'stat-label', text: '📰 HN 精選' }),
          el('span', { className: 'stat-count', text: `${hn.items.length} 則` }),
        ]
      ),
    ]),
  ]);

  // 2. HN 重大消息速覽
  const hnBreakingCallout =
    hn.highlights && hn.highlights.length > 0
      ? el('section', { className: 'callout-box is-alert' }, [
          el('h2', { className: 'callout-title', text: '🚨 今日科技與資安重大消息' }),
          el(
            'ul',
            { className: 'callout-list' },
            hn.highlights.map((line) => el('li', { text: line }))
          ),
        ])
      : null;

  // 3. 市場重點精選（結論 + Top 3）
  const marketTopItems = market.items.filter((i) => i.section === 'top5').slice(0, 3);
  const marketBlock = el('section', { className: 'section-block' }, [
    el('div', { className: 'section-header' }, [
      el('h2', { className: 'section-title', text: '📈 市場重點' }),
      el('button', {
        type: 'button',
        className: 'section-more-btn',
        text: `查看全部 ${market.items.length} 則 →`,
        onClick: () => setActiveTab('market'),
      }),
    ]),
    market.highlights?.[0]
      ? el('div', { className: 'callout-box is-market' }, [
          el('p', { className: 'callout-title', text: '📌 今日市場結論' }),
          el('p', { className: 'callout-text', text: market.highlights[0] }),
        ])
      : null,
    el(
      'div',
      { className: 'card-list' },
      marketTopItems.map((item, idx) =>
        createMarketOrGameCard(item, 'market', { indexNumber: idx + 1, showSectionBadge: false })
      )
    ),
  ]);

  // 4. 遊戲亮點（值得玩的 1 款 + 更新與活動前 2 則）
  const gamePick = game.items.find((i) => i.section === 'pick');
  const gameHighlights = game.items.filter((i) => i.section === 'updates').slice(0, 2);
  const gamePreviewItems = [gamePick, ...gameHighlights].filter(Boolean);

  const gameBlock = el('section', { className: 'section-block' }, [
    el('div', { className: 'section-header' }, [
      el('h2', { className: 'section-title', text: '🎮 遊戲圈亮點' }),
      el('button', {
        type: 'button',
        className: 'section-more-btn',
        text: `查看全部 ${game.items.length} 則 →`,
        onClick: () => setActiveTab('game'),
      }),
    ]),
    el(
      'div',
      { className: 'card-list' },
      gamePreviewItems.map((item) =>
        createMarketOrGameCard(item, 'game', { featured: item.section === 'pick' })
      )
    ),
  ]);

  // 5. HN 深讀精選（前 3 則）
  const hnDeepTop = hn.items.filter((i) => i.meta?.isDeepRead).slice(0, 3);
  const hnBlock = el('section', { className: 'section-block' }, [
    el('div', { className: 'section-header' }, [
      el('h2', { className: 'section-title', text: '📰 HN 深讀精選' }),
      el('button', {
        type: 'button',
        className: 'section-more-btn',
        text: `瀏覽完整 ${hn.items.length} 則 →`,
        onClick: () => setActiveTab('hn'),
      }),
    ]),
    el(
      'div',
      { className: 'card-list' },
      hnDeepTop.map((item) => createHnCard(item, { preferDeep: true }))
    ),
  ]);

  return [hero, hnBreakingCallout, marketBlock, gameBlock, hnBlock].filter(Boolean);
}

function renderSectionedChannel(channel, channelKey, query) {
  const header = el('header', { className: 'channel-header' }, [
    el('h1', { className: 'channel-heading', text: `${channel.icon} ${channel.name}` }),
    el('p', { className: 'channel-updated', text: `資料更新至：${channel.updatedAt}` }),
  ]);

  if (query) {
    const filtered = channel.items.filter((i) => matchesSearch(i, query));
    updateSearchStatus(`在「${channel.name}」找到 ${filtered.length} 則符合「${query}」`);
    if (filtered.length === 0) {
      return [header, createEmptySearchState(query)];
    }
    return [
      header,
      el(
        'div',
        { className: 'card-list' },
        filtered.map((item) => createMarketOrGameCard(item, channelKey))
      ),
    ];
  }

  updateSearchStatus('');
  const nodes = [header];
  const itemById = new Map(channel.items.map((i) => [i.id, i]));

  // 遊戲頻道於「未來 7 天」呈現精簡時程清單
  const orderedSections = [...(channel.sections || [])];
  // 市場頻道將「市場結論」置頂成摘要卡片，其餘依原本順序呈現
  const conclusionSecIdx =
    channelKey === 'market' ? orderedSections.findIndex((s) => s.id === 'conclusion') : -1;

  if (conclusionSecIdx >= 0) {
    const [conclusionSec] = orderedSections.splice(conclusionSecIdx, 1);
    const conclusionItems = conclusionSec.itemIds.map((id) => itemById.get(id)).filter(Boolean);
    if (conclusionItems.length > 0) {
      nodes.push(
        el('section', { className: 'callout-box is-market' }, [
          el('h2', { className: 'callout-title', text: `📌 ${conclusionItems[0].title}` }),
          el('p', { className: 'callout-text', text: conclusionItems[0].summary }),
        ])
      );
    }
  }

  for (const sec of orderedSections) {
    const secItems = sec.itemIds.map((id) => itemById.get(id)).filter(Boolean);
    if (secItems.length === 0) continue;

    const sectionChildren = [
      el('div', { className: 'section-header' }, [
        el('h2', { className: 'section-title', text: sec.title }),
      ]),
    ];

    if (channelKey === 'game' && sec.id === 'upcoming' && channel.highlights?.length > 0) {
      sectionChildren.push(
        el('div', { className: 'callout-box is-game' }, [
          el('p', { className: 'callout-title', text: '🗓️ 本週時程速記' }),
          el(
            'ul',
            { className: 'callout-list' },
            channel.highlights.map((line) => el('li', { text: line }))
          ),
        ])
      );
    }

    sectionChildren.push(
      el(
        'div',
        { className: 'card-list' },
        secItems.map((item, idx) =>
          createMarketOrGameCard(item, channelKey, {
            featured: sec.id === 'pick' || sec.id === 'events',
            indexNumber: sec.id === 'top5' ? idx + 1 : null,
            showSectionBadge: false,
          })
        )
      )
    );

    nodes.push(el('section', { className: 'section-block' }, sectionChildren));
  }

  return nodes;
}

function renderHnChannel(channel, query) {
  const header = el('header', { className: 'channel-header' }, [
    el('h1', { className: 'channel-heading', text: `${channel.icon} ${channel.name}` }),
    el('p', {
      className: 'channel-updated',
      text: `資料更新至：${channel.updatedAt}・共 ${channel.items.length} 則首頁焦點`,
    }),
  ]);

  // 動態統計各分類數量
  const categoryCounts = new Map();
  for (const item of channel.items) {
    const cat = item.category || '其他';
    categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
  }
  const sortedCategories = [...categoryCounts.entries()].sort((a, b) => b[1] - a[1]);

  if (state.hnCategory !== '全部' && !categoryCounts.has(state.hnCategory)) {
    state.hnCategory = '全部';
  }

  const chipRow = el(
    'div',
    { className: 'chip-row', role: 'group', 'aria-label': 'HN 分類篩選' },
    [
      el('button', {
        type: 'button',
        className: `chip-btn ${state.hnCategory === '全部' ? 'is-active' : ''}`.trim(),
        'aria-pressed': state.hnCategory === '全部' ? 'true' : 'false',
        text: `全部 (${channel.items.length})`,
        onClick: () => {
          state.hnCategory = '全部';
          render();
        },
      }),
      ...sortedCategories.map(([cat, count]) =>
        el('button', {
          type: 'button',
          className: `chip-btn ${state.hnCategory === cat ? 'is-active' : ''}`.trim(),
          'aria-pressed': state.hnCategory === cat ? 'true' : 'false',
          text: `${cat} (${count})`,
          onClick: () => {
            state.hnCategory = cat;
            render();
          },
        })
      ),
    ]
  );

  // 若有搜尋或選取特定分類，顯示精簡無重複的篩選清單
  if (query || state.hnCategory !== '全部') {
    const filtered = channel.items.filter((item) => {
      const catMatch = state.hnCategory === '全部' || item.category === state.hnCategory;
      return catMatch && matchesSearch(item, query);
    });

    if (query) {
      const scopeLabel = state.hnCategory === '全部' ? 'HN 全部' : `HN「${state.hnCategory}」`;
      updateSearchStatus(`在 ${scopeLabel} 找到 ${filtered.length} 則符合「${query}」`);
    } else {
      updateSearchStatus('');
    }

    if (filtered.length === 0) {
      return [header, chipRow, createEmptySearchState(query || state.hnCategory)];
    }

    return [
      header,
      chipRow,
      el('section', { className: 'section-block' }, [
        el('div', { className: 'section-header' }, [
          el('h2', {
            className: 'section-title',
            text:
              state.hnCategory === '全部'
                ? `🔍 搜尋結果（${filtered.length} 則）`
                : `🏷️ ${state.hnCategory}（${filtered.length} 則）`,
          }),
        ]),
        el(
          'div',
          { className: 'card-list' },
          filtered.map((item) => createHnCard(item, { preferDeep: true }))
        ),
      ]),
    ];
  }

  updateSearchStatus('');
  const nodes = [header, chipRow];

  // 1. 重大消息快讀
  if (channel.highlights && channel.highlights.length > 0) {
    nodes.push(
      el('section', { className: 'callout-box is-alert' }, [
        el('h2', { className: 'callout-title', text: '🚨 今日重大消息' }),
        el(
          'ul',
          { className: 'callout-list' },
          channel.highlights.map((line) => el('li', { text: line }))
        ),
      ])
    );
  }

  // 2. Top 5 深讀
  const deepItems = channel.items.filter((i) => i.meta?.isDeepRead);
  if (deepItems.length > 0) {
    nodes.push(
      el('section', { className: 'section-block' }, [
        el('div', { className: 'section-header' }, [
          el('h2', { className: 'section-title', text: `⭐ Top ${deepItems.length} 深讀` }),
        ]),
        el(
          'div',
          { className: 'card-list' },
          deepItems.map((item) => createHnCard(item, { preferDeep: true }))
        ),
      ])
    );
  }

  // 3. 首頁完整 1–30
  nodes.push(
    el('section', { className: 'section-block' }, [
      el('div', { className: 'section-header' }, [
        el('h2', {
          className: 'section-title',
          text: `📋 首頁完整 1–${channel.items.length}`,
        }),
      ]),
      el(
        'div',
        { className: 'card-list' },
        channel.items.map((item) => createHnCard(item, { preferDeep: false }))
      ),
    ])
  );

  return nodes;
}

/* ==========================================================================
   輔助狀態畫面（載入、空狀態、錯誤）
   ========================================================================== */

function updateSearchStatus(message) {
  if (!els.searchStatus) return;
  if (!message) {
    els.searchStatus.hidden = true;
    els.searchStatus.textContent = '';
  } else {
    els.searchStatus.hidden = false;
    els.searchStatus.textContent = message;
  }
}

function createEmptySearchState(keyword) {
  return el('section', { className: 'empty-state' }, [
    el('h2', { className: 'empty-state-title', text: '找不到符合條件的項目' }),
    el('p', {
      className: 'empty-state-desc',
      text: `目前畫面中沒有包含「${keyword}」的內容，可以嘗試更換關鍵字或重設篩選條件。`,
    }),
    el('button', {
      type: 'button',
      className: 'primary-action-btn',
      text: '清除搜尋與篩選',
      onClick: () => {
        state.searchQuery = '';
        state.hnCategory = '全部';
        els.searchInput.value = '';
        els.searchClear.hidden = true;
        render();
      },
    }),
  ]);
}

function renderLoading(message) {
  els.appRoot.textContent = '';
  els.appRoot.appendChild(
    el('div', { className: 'loading-state' }, [
      el('div', { className: 'loading-spinner', 'aria-hidden': 'true' }),
      el('p', { text: message }),
    ])
  );
}

function renderError(title, desc, onRetry) {
  els.appRoot.textContent = '';
  els.appRoot.appendChild(
    el('section', { className: 'error-state', role: 'alert' }, [
      el('h2', { className: 'error-state-title', text: title }),
      el('p', { className: 'error-state-desc', text: desc }),
      el('button', {
        type: 'button',
        className: 'primary-action-btn',
        text: '重新載入',
        onClick: onRetry,
      }),
    ])
  );
}

function render() {
  if (!state.digest) return;
  const query = state.searchQuery.trim();
  let contentNodes = [];

  switch (state.activeTab) {
    case 'market':
      contentNodes = renderSectionedChannel(state.digest.channels.market, 'market', query);
      break;
    case 'game':
      contentNodes = renderSectionedChannel(state.digest.channels.game, 'game', query);
      break;
    case 'hn':
      contentNodes = renderHnChannel(state.digest.channels.hn, query);
      break;
    case 'overview':
    default:
      contentNodes = renderOverview(state.digest, query);
      break;
  }

  els.appRoot.textContent = '';
  const fragment = document.createDocumentFragment();
  for (const node of contentNodes) {
    if (node) fragment.appendChild(node);
  }
  els.appRoot.appendChild(fragment);
}

/* ==========================================================================
   事件綁定與初始化
   ========================================================================== */

function bindEvents() {
  for (const btn of els.tabButtons) {
    btn.addEventListener('click', () => {
      setActiveTab(btn.dataset.tab);
    });
  }

  els.brandHome?.addEventListener('click', (evt) => {
    evt.preventDefault();
    setActiveTab('overview');
  });

  els.dateSelect?.addEventListener('change', (evt) => {
    const nextDate = evt.target.value;
    if (nextDate && nextDate !== state.currentDate) {
      selectDate(nextDate);
    }
  });

  els.searchInput?.addEventListener('input', (evt) => {
    state.searchQuery = evt.target.value;
    els.searchClear.hidden = state.searchQuery.length === 0;
    render();
  });

  els.searchClear?.addEventListener('click', () => {
    state.searchQuery = '';
    els.searchInput.value = '';
    els.searchClear.hidden = true;
    els.searchInput.focus();
    render();
  });

  els.shareBtn?.addEventListener('click', handleShare);

  const handleLocationChange = () => {
    const prevTab = state.activeTab;
    const prevDate = state.currentDate;
    parseRouteFromLocation();

    const availableDates = new Set((state.indexData?.dates || []).map((d) => d.date));
    const targetDate =
      state.requestedDate && availableDates.has(state.requestedDate)
        ? state.requestedDate
        : state.defaultDate || prevDate;

    if (targetDate && targetDate !== prevDate) {
      for (const btn of els.tabButtons) {
        const isActive = btn.dataset.tab === state.activeTab;
        btn.classList.toggle('is-active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      }
      selectDate(targetDate);
    } else if (state.activeTab !== prevTab) {
      setActiveTab(state.activeTab, false);
    } else {
      syncUrlWithState();
    }
  };

  window.addEventListener('hashchange', handleLocationChange);
  window.addEventListener('popstate', handleLocationChange);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshOnResume();
    }
  });
}

function init() {
  initTheme();
  initPwaInstall();
  parseRouteFromLocation();
  bindEvents();

  // 同步初始分頁選中樣式
  for (const btn of els.tabButtons) {
    const isActive = btn.dataset.tab === state.activeTab;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  }

  loadArchiveIndex();
}

init();
