#!/usr/bin/env node
/**
 * 每日雷達（Daily Radar）公開資料解析與嚴格隱私淨化腳本
 *
 * 使用方式：
 *   node scripts/parse-digests.mjs [輸入檔路徑]
 *   node scripts/parse-digests.mjs --input <輸入檔路徑> [--date YYYY-MM-DD] [--data-dir <輸出目錄>]
 *
 * 設計原則：
 * 1. 只從公開 [DISCORD]...[/DISCORD] 區塊與明確白名單的非個人公開段落抽取資料。
 * 2. 絕不輸出任何個人持股、財務、帳戶、信箱或郵件標頭資訊。
 * 3. 寫檔前執行深度隱私掃描，若發現任何禁止詞彙即中止並報錯。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(REPO_ROOT, 'data');

const DEFAULT_INPUT_PATH =
  '';

/** 全三頻道全域硬擋的公開敏感關鍵字（不分大小寫；純 ASCII 英文採英文詞邊界比對） */
export const GLOBAL_FORBIDDEN_TOKENS = [
  'My asset',
  '對持股意義',
  '持股意義',
  '持股新事實',
  '主要持股',
  '科技持股',
  '持股',
  '失效條件',
  'Investment Review',
  '資產鏡像',
  '資產配置',
  '資產前置',
  '主動投資績效',
  '主動投資',
  '待檢查',
  '待檢核',
  'USD/TWD',
  'HKD/TWD',
  '報價日',
  '張數',
];

/** 僅限定於市場頻道（market）嚴格硬擋的通用英文單詞（避免誤殺科技／遊戲公開文章） */
export const MARKET_ONLY_FORBIDDEN_TOKENS = [
  'Thesis',
  'Dashboard',
];

/** 全部 22 組公開敏感關鍵字（單一真相源，供跨模組統計與驗證共用） */
export const FORBIDDEN_TOKENS = [
  ...GLOBAL_FORBIDDEN_TOKENS,
  ...MARKET_ONLY_FORBIDDEN_TOKENS,
];

/** 全三頻道全域硬擋的投資與個人帳本／資產匯率脈絡規則（確保 market-only 單詞與個人帳本匯率於全頻道仍必擋） */
export const GLOBAL_FORBIDDEN_PATTERNS = [
  {
    label: '投資脈絡關鍵字「Investment/Portfolio Thesis」',
    regex: /(?<![A-Za-z])(?:investment|portfolio)\s+thesis(?![A-Za-z])/i,
  },
  {
    label: '投資脈絡關鍵字「持股／失效 Thesis」',
    regex:
      /(?:(?:持股|失效)[^\n。！？；;]{0,20}(?<![A-Za-z])thesis(?![A-Za-z])|(?<![A-Za-z])thesis(?![A-Za-z])[^\n。！？；;]{0,20}(?:持股|失效))/i,
  },
  {
    label: '投資脈絡關鍵字「Investment/Portfolio Dashboard」',
    regex: /(?<![A-Za-z])(?:investment|portfolio)\s+dashboard(?![A-Za-z])/i,
  },
  {
    label: '投資脈絡關鍵字「持股／資產／投資 Dashboard」',
    regex:
      /(?:(?:持股|資產|投資)[^\n。！？；;]{0,20}(?<![A-Za-z])dashboard(?![A-Za-z])|(?<![A-Za-z])dashboard(?![A-Za-z])[^\n。！？；;]{0,20}(?:持股|資產|投資))/i,
  },
  {
    label: '個人帳本／估值匯率用語',
    regex: /(?:匯率基準|基準匯率|帳本匯率|估值匯率|報價匯率|採用匯率)/,
  },
  {
    label: '個人帳本／資產脈絡「匯率」',
    regex:
      /(?:(?:(?<![A-Za-z])my\s+asset(?![A-Za-z])|資產鏡像|資產總值|總資產|個人資產|帳本|持股|庫存|投資組合|組合|資產表|台幣總值|(?<![A-Za-z])nt\$)[^\n。；;]{0,20}匯率|匯率[^\n。；;]{0,20}(?:(?<![A-Za-z])my\s+asset(?![A-Za-z])|資產鏡像|資產總值|總資產|個人資產|帳本|持股|庫存|投資組合|組合|資產表|台幣總值|(?<![A-Za-z])nt\$))/i,
  },
];

/** 單一真相源：公開項目與頻道文字欄位清單（供淨化與驗證共用） */
export const PUBLIC_ITEM_TEXT_FIELDS = [
  'title',
  'originalTitle',
  'summary',
  'deepSummary',
  'whyItMatters',
];
export const PUBLIC_CHANNEL_TEXT_FIELDS = ['highlights', 'upcomingNote'];

const TOKEN_BOUNDARY_REGEX_CACHE = new Map();

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAsciiEnglishToken(token) {
  return /^[\x20-\x7E]+$/.test(token) && /[A-Za-z]/.test(token) && !token.includes('@');
}

function matchesForbiddenToken(text, lowerText, token) {
  if (!token) return false;
  if (isAsciiEnglishToken(token)) {
    let re = TOKEN_BOUNDARY_REGEX_CACHE.get(token);
    if (!re) {
      re = new RegExp(`(?<![A-Za-z])${escapeRegExp(token)}(?![A-Za-z])`, 'i');
      TOKEN_BOUNDARY_REGEX_CACHE.set(token, re);
    }
    return re.test(text);
  }
  return lowerText.includes(token.toLowerCase());
}

const PRIVATE_TOKENS_PATH =
  process.env.DAILY_RADAR_PRIVATE_TOKENS ||
  path.join(os.homedir(), '.daily-radar-private-tokens.txt');

const PORTFOLIO_COUNT_REGEX = /(?:台股|美股|港股)\s*(\d+)\s*[／/]\s*\1(?!\d)/;

/**
 * 載入本機 repo 外的私有禁止詞彙（若不存在則回傳空陣列）
 * @returns {string[]}
 */
export function loadPrivateForbiddenTokens() {
  if (!PRIVATE_TOKENS_PATH || !fs.existsSync(PRIVATE_TOKENS_PATH)) {
    return [];
  }
  try {
    return fs
      .readFileSync(PRIVATE_TOKENS_PATH, 'utf8')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.replace(/#.*$/, '').trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function getAllForbiddenTokens() {
  const seen = new Set();
  const result = [];
  for (const token of [...FORBIDDEN_TOKENS, ...loadPrivateForbiddenTokens()]) {
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(token);
    }
  }
  return result;
}

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const HEADER_LINE_REGEX = /^(?:To|From|Cc|Bcc|Reply-To|Return-Path|Delivered-To):/i;
export const NO_UPDATE_PLACEHOLDER_REGEX =
  /(?:(?:今日|今天|本日|近\s*24\s*小時)?(?:無重大更新|無重大消息|無重大事件|今日無更新|暫無重大更新|暫無重大消息|沒有新的重大|未見新的官方|未查到.*新賽季|無明顯重大|尚無重大更新|未查得.*重大|沒有值得列入|不以未確認消息|暫無特別推薦)|^(?:(?:今日|今天|本日|未來\s*7\s*天|[^：:\n]{2,24}[：:])\s*)?(?:跨年假期|連假|週末|假日)?(?:暫無|無)(?:已確認的?)?(?:大型|新|重大|特別|符合條件)|^(?:無|沒有|暫無)(?:[。\.！!])?$)/;

const HIGHLIGHT_DROP_META_PREFIX_REGEX =
  /^(?:HN(?:\s*討論)?|討論(?:連結)?|補讀|來源|原標題|原文標題|原文(?:連結)?|時間[／/]補充來源|圖片)\s*[:：]/i;
const HIGHLIGHT_LEADING_NUMBER_REGEX = /^(?:\d+[\.、\)]|#\d+)\s*/;

const URL_TOKEN_SOURCE =
  'https?:\\/\\/(?:[^\\s（）()，。；;、｜|「」『』【】<>]|\\([^\\s()]*\\))+';
const WRAPPED_URL_TOKEN_SOURCE = `(?:<\\s*)?${URL_TOKEN_SOURCE}(?:\\s*>)?`;
const SHORT_URL_LABEL_SOURCE =
  '(?:HN\\s+討論(?:連結)?|[^\\s:：｜|。，！？；;、（）()\\[\\]【】「」『』<>]{1,18})';
const TRAILING_LABELED_URL_NOTE_SOURCE = '(?:\\s*[（(][^）)()。，；;！？]{1,20}[）)])?';
const TRAILING_BARE_URL_NOTE_SOURCE =
  '(?:\\s*[（(][^）)()。，；;！？]{0,12}(?:HN|原帖|原文|討論|連結|來源|官網|官方|公告|存檔|備份|PDF)[^）)()。，；;！？]{0,12}[）)])?';

const MARKDOWN_LINK_REGEX = new RegExp(
  `!?\\[([^\\]\\n]+)\\]\\(\\s*${WRAPPED_URL_TOKEN_SOURCE}(?:\\s+"[^"\\n]*")?\\s*\\)`,
  'gi'
);
const ANGLE_URL_REGEX = new RegExp(
  `<\\s*(?:${SHORT_URL_LABEL_SOURCE}\\s*[:：]\\s*)?${URL_TOKEN_SOURCE}${TRAILING_LABELED_URL_NOTE_SOURCE}\\s*>`,
  'gi'
);
const PURE_LABELED_URL_LINE_REGEX = new RegExp(
  `^${SHORT_URL_LABEL_SOURCE}\\s*[:：]\\s*${WRAPPED_URL_TOKEN_SOURCE}${TRAILING_LABELED_URL_NOTE_SOURCE}\\s*$`,
  'i'
);
const LEADING_LABELED_URL_REGEX = new RegExp(
  `^${SHORT_URL_LABEL_SOURCE}\\s*[:：]\\s*(?:<\\s*)?https?:\\/\\/`,
  'i'
);
const PAREN_FULLWIDTH_URL_REGEX = new RegExp(
  `（\\s*(?:${SHORT_URL_LABEL_SOURCE}\\s*[:：]\\s*)?${WRAPPED_URL_TOKEN_SOURCE}${TRAILING_LABELED_URL_NOTE_SOURCE}\\s*）`,
  'gi'
);
const PAREN_HALFWIDTH_URL_REGEX = new RegExp(
  `\\(\\s*(?:${SHORT_URL_LABEL_SOURCE}\\s*[:：]\\s*)?${WRAPPED_URL_TOKEN_SOURCE}${TRAILING_LABELED_URL_NOTE_SOURCE}\\s*\\)`,
  'gi'
);
const INLINE_LABELED_URL_REGEX = new RegExp(
  `(?:^|(?<=[\\s｜|；;。，,！!？?、（）()\\[\\]【】「」『』]))${SHORT_URL_LABEL_SOURCE}\\s*[:：]\\s*${WRAPPED_URL_TOKEN_SOURCE}${TRAILING_LABELED_URL_NOTE_SOURCE}`,
  'gi'
);
const BARE_URL_REGEX = new RegExp(
  `${WRAPPED_URL_TOKEN_SOURCE}${TRAILING_BARE_URL_NOTE_SOURCE}`,
  'gi'
);

/**
 * 移除成對 Markdown 粗體標記（**...**），保留內文並避免誤傷單獨星號或運算式
 * @param {string} value
 * @returns {string}
 */
export function stripMarkdownBold(value) {
  if (!value) return '';
  return String(value).replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, '$1');
}

/**
 * 從字串中抽取第一個乾淨的 http(s) URL（排除尾隨全形括號、多餘半形右括號與中文標點）
 * @param {string} raw
 * @returns {string}
 */
function extractFirstHttpUrl(raw) {
  const match = String(raw || '').match(/https?:\/\/[^\s（），。；;「」『』【】<>｜|]+/i);
  if (!match) return '';
  let cleaned = match[0];
  while (cleaned.length > 0) {
    if (/[.,;:!?\]】」』）]$/.test(cleaned)) {
      cleaned = cleaned.slice(0, -1);
      continue;
    }
    if (cleaned.endsWith(')')) {
      const openCount = (cleaned.match(/\(/g) || []).length;
      const closeCount = (cleaned.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        cleaned = cleaned.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return sanitizeUrl(cleaned) || sanitizeUrl(match[0]);
}

/**
 * 從字串中抽取第一個 Hacker News 討論連結（news.ycombinator.com/item?id=...）
 * @param {string} raw
 * @returns {string}
 */
function extractFirstHnUrl(raw) {
  const match = String(raw || '').match(
    /https?:\/\/news\.ycombinator\.com\/item\?id=\d+[^\s（）()，。；;「」『』【】<>｜|]*/i
  );
  return match ? sanitizeUrl(match[0]) : '';
}

/**
 * 三頻道通用裸網址與 Markdown 連結淨化：
 * - 先將 Markdown 連結 [文字](https://...) 還原為「文字」並剝離網址
 * - 移除角括號網址 <https://...>、括號包住或獨立出現的裸網址（含平衡括號 URL 與緊接附註）
 * - 移除「短標籤（1～18 字）＋冒號＋https?://...」片段（含全形／半形冒號與豎線）
 * - 支援同一則摘要內出現多條內嵌網址，並清除殘留孤立分隔符、空括號與尾端標點
 * - 保留正常敘述性標籤（如「市場解讀：…」「為何值得看：…」「時間：…」「活動時間：…」「版本：…」）與句尾標點
 * @param {string} text
 * @returns {string}
 */
export function stripInlineUrls(text) {
  if (!text) return '';
  let result = stripMarkdownBold(String(text));
  const hadUrl = /https?:\/\//i.test(result);

  if (hadUrl) {
    result = result
      .replace(MARKDOWN_LINK_REGEX, (_, label) => String(label || '').trim())
      .replace(PAREN_FULLWIDTH_URL_REGEX, ' ')
      .replace(PAREN_HALFWIDTH_URL_REGEX, ' ')
      .replace(INLINE_LABELED_URL_REGEX, ' ')
      .replace(ANGLE_URL_REGEX, ' ')
      .replace(BARE_URL_REGEX, ' ')
      .replace(/[（(][\s｜|；;:：，,、/／]*[）)]/g, ' ')
      .replace(/<\s*>/g, ' ')
      .replace(/[｜|](?:\s*[｜|])+/g, '｜')
      .replace(/[；;](?:\s*[；;])+/g, '；')
      .replace(/([。！？])(?:\s*[｜|；;])+/g, '$1 ')
      .replace(/。(?:\s*。)+/g, '。')
      .replace(/\s+([。，；！？、）),;!?])/g, '$1')
      .replace(/([（(])\s+/g, '$1')
      .replace(/(?:^|\s)[｜|]+(?:\s|$)/g, ' ')
      .replace(/^[｜|；;:：，,、/／\s]+|[｜|；;:：，,、/／\s]+$/g, '');
  }

  result = result.replace(/^[｜|\s]+|[｜|\s]+$/g, '');

  return sanitizeText(result);
}

/**
 * 判斷文字是否屬於「無重大更新／無重大消息」占位條目
 * @param {string} text
 * @returns {boolean}
 */
export function isNoUpdatePlaceholder(text) {
  if (!text) return true;
  return NO_UPDATE_PLACEHOLDER_REGEX.test(String(text).trim());
}

/**
 * 清理單條 highlight 文字：通用攔截純「短標籤：https?://...」行、純裸網址行與中繼欄位行，並對有用重點行套用內嵌網址淨化
 * @param {string} rawLine
 * @param {{ channel?: 'market' | 'game' | 'hn' | 'global' }} [options]
 * @returns {string}
 */
export function cleanPublicHighlightLine(rawLine, options = {}) {
  const initial = sanitizeText(String(rawLine || '').replace(/^[•・\-]\s*/, ''));
  if (!initial) return '';
  if (
    /^(?:<\s*)?https?:\/\//i.test(initial) ||
    LEADING_LABELED_URL_REGEX.test(initial) ||
    PURE_LABELED_URL_LINE_REGEX.test(initial) ||
    HIGHLIGHT_DROP_META_PREFIX_REGEX.test(initial)
  ) {
    return '';
  }

  const withoutNumber = initial.replace(HIGHLIGHT_LEADING_NUMBER_REGEX, '').trim();
  if (
    !withoutNumber ||
    /^(?:<\s*)?https?:\/\//i.test(withoutNumber) ||
    LEADING_LABELED_URL_REGEX.test(withoutNumber) ||
    PURE_LABELED_URL_LINE_REGEX.test(withoutNumber) ||
    HIGHLIGHT_DROP_META_PREFIX_REGEX.test(withoutNumber)
  ) {
    return '';
  }

  const cleaned = stripInlineUrls(withoutNumber);
  if (!cleaned) return '';
  if (
    /^(?:<\s*)?https?:\/\//i.test(cleaned) ||
    LEADING_LABELED_URL_REGEX.test(cleaned) ||
    HIGHLIGHT_DROP_META_PREFIX_REGEX.test(cleaned)
  ) {
    return '';
  }
  if (isNoUpdatePlaceholder(cleaned)) return '';
  if (findPrivacyViolations(cleaned, { channel: options.channel }).length > 0) return '';
  return cleaned;
}

/**
 * 將遊戲項目轉成精簡公開重點句子
 * @param {{ title: string, summary?: string }} item
 * @returns {string}
 */
function formatGameItemHighlight(item) {
  if (!item || !item.title) return '';
  if (isNoUpdatePlaceholder(item.title) || isNoUpdatePlaceholder(item.summary || '')) {
    return '';
  }
  const firstSentence = sanitizeText(String(item.summary || '').split(/[。；]/)[0] || '');
  const line =
    firstSentence && firstSentence !== item.title
      ? `${item.title}：${firstSentence}`
      : item.title;
  return cleanPublicHighlightLine(line, { channel: 'game' });
}

/**
 * 檢查文字是否包含任何禁止關鍵字、投資脈絡詞、本機私有禁詞、持股分布標記或 email
 * @param {string} text
 * @param {{ channel?: 'market' | 'game' | 'hn' | 'global' }} [options]
 * @returns {string[]} 命中的違規項目清單
 */
export function findPrivacyViolations(text, options = {}) {
  const input = String(text || '');
  if (!input) return [];
  const channel = options?.channel || 'global';
  const hits = [];
  const lower = input.toLowerCase();

  for (const token of GLOBAL_FORBIDDEN_TOKENS) {
    if (matchesForbiddenToken(input, lower, token)) {
      hits.push(`禁止關鍵字「${token}」`);
    }
  }

  if (channel === 'market') {
    for (const token of MARKET_ONLY_FORBIDDEN_TOKENS) {
      if (matchesForbiddenToken(input, lower, token)) {
        hits.push(`市場頻道禁止關鍵字「${token}」`);
      }
    }
  }

  for (const pattern of GLOBAL_FORBIDDEN_PATTERNS) {
    if (pattern.regex.test(input)) {
      hits.push(pattern.label);
    }
  }

  const privateTokens = loadPrivateForbiddenTokens();
  for (let i = 0; i < privateTokens.length; i += 1) {
    if (matchesForbiddenToken(input, lower, privateTokens[i])) {
      hits.push(`本機私有禁止詞彙 #${i + 1}`);
    }
  }

  if (PORTFOLIO_COUNT_REGEX.test(input)) {
    hits.push('疑似投資組合檔數分布標記');
  }

  const emails = input.match(EMAIL_REGEX);
  if (emails && emails.length > 0) {
    hits.push(`電子郵件位址「${emails[0]}」`);
  }

  return hits;
}

/**
 * 單一真相源：對整份日報物件與序列化內容執行分頻道隱私掃描
 * - 市場頻道（channels.market）與頂層中繼欄位套用最嚴格 market 規則（含單獨 Thesis / Dashboard）
 * - 遊戲與 HN 頻道套用全域規則（含所有本機私有詞、無歧義禁詞、投資脈絡規則、email 與持股分布規則）
 * - 同時掃描整份原始 JSON 字串確保無任何鍵名或額外欄位遺漏
 * @param {Record<string, any> | null | undefined} digestObj
 * @param {string} [rawSerialized]
 * @returns {string[]}
 */
export function findDigestPrivacyViolations(digestObj, rawSerialized = '') {
  const hits = [];
  const seenBase = new Set();
  const seenFull = new Set();

  const pushHits = (prefix, list) => {
    for (const item of list) {
      const full = prefix ? `${prefix}${item}` : item;
      if (!seenFull.has(full)) {
        seenFull.add(full);
        seenBase.add(item);
        hits.push(full);
      }
    }
  };

  if (digestObj && typeof digestObj === 'object') {
    const topMeta = [digestObj.date, digestObj.title, digestObj.publishedAt]
      .filter(Boolean)
      .join('\n');
    if (topMeta) {
      pushHits('[頂層] ', findPrivacyViolations(topMeta, { channel: 'market' }));
    }

    if (digestObj.channels && typeof digestObj.channels === 'object') {
      for (const [chKey, chData] of Object.entries(digestObj.channels)) {
        if (!chData) continue;
        const scope =
          chKey === 'market' || chKey === 'game' || chKey === 'hn' ? chKey : 'global';
        pushHits(`[${chKey}] `, findPrivacyViolations(JSON.stringify(chData), { channel: scope }));
      }
    }
  }

  const fullText = rawSerialized || (digestObj ? JSON.stringify(digestObj) : '');
  if (fullText) {
    for (const item of findPrivacyViolations(fullText, { channel: 'global' })) {
      if (!seenBase.has(item) && !seenFull.has(item)) {
        seenFull.add(item);
        seenBase.add(item);
        hits.push(item);
      }
    }
  }

  return hits;
}

/**
 * 清理單段文字：移除空白、郵件標頭與成對 Markdown 粗體標記
 * @param {string} value
 * @returns {string}
 */
function sanitizeText(value) {
  if (!value) return '';
  const cleanedLines = String(value)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => stripMarkdownBold(line.trim()))
    .filter((line) => {
      if (!line) return false;
      if (HEADER_LINE_REGEX.test(line)) return false;
      return true;
    });
  return cleanedLines.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * 驗證並正規化外部連結，只保留 http(s)
 * @param {string} rawUrl
 * @returns {string}
 */
function sanitizeUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * 擷取網域名稱供卡片次要資訊顯示
 * @param {string} url
 * @returns {string}
 */
function extractDomain(url) {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * 切分原始檔案為 MARKET / GAME / HN 三個頻道區塊
 * @param {string} rawText
 * @returns {Record<string, string>}
 */
function splitChannelBlocks(rawText) {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const markerRegex = /^===(MARKET|GAME|HN)===\s*$/gm;
  const matches = [...normalized.matchAll(markerRegex)];

  if (matches.length === 0) {
    throw new Error('找不到頻道分隔標記（===MARKET=== / ===GAME=== / ===HN===）。');
  }

  const blocks = {};
  for (let i = 0; i < matches.length; i++) {
    const key = matches[i][1].toLowerCase();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
    blocks[key] = normalized.slice(start, end).trim();
  }
  return blocks;
}

/**
 * 從郵件標頭與正文提取公開日期（YYYY-MM-DD）與資料更新時間
 * @param {string} blockText
 * @returns {{ date: string, updatedAt: string }}
 */
function extractPublicMeta(blockText) {
  const dateMatch =
    blockText.match(/Subject:[^\n]*?(\d{4}-\d{2}-\d{2})/) ||
    blockText.match(/資料更新至\s*[:：]\s*(\d{4}-\d{2}-\d{2})/);
  const updatedMatch = blockText.match(/資料更新至\s*[:：]\s*([^\n]+)/);

  return {
    date: dateMatch ? dateMatch[1] : '',
    updatedAt: updatedMatch ? sanitizeText(updatedMatch[1]) : '',
  };
}

/**
 * 解析 [DISCORD]...[/DISCORD] 區塊中的 [SECTION] 與 [ITEM]
 * @param {string} blockText
 * @param {{ channel?: 'market' | 'game' | 'hn' | 'global' }} [options]
 * @returns {Array<{ title: string, items: Array<{ title: string, text: string, url: string, image: string }> }>}
 */
function parseDiscordBlock(blockText, options = {}) {
  const discordMatch = blockText.match(/\[DISCORD\]([\s\S]*?)\[\/DISCORD\]/);
  if (!discordMatch) {
    throw new Error('找不到 [DISCORD]...[/DISCORD] 公開區塊。');
  }

  const content = discordMatch[1];
  const discordViolations = findPrivacyViolations(content, { channel: options.channel });
  if (discordViolations.length > 0) {
    throw new Error(`[DISCORD] 公開區塊偵測到禁止敏感資訊：${discordViolations.join('、')}`);
  }
  const tokenRegex = /\[(SECTION|ITEM)\]([\s\S]*?)\[\/\1\]/g;
  const sections = [];
  let currentSection = null;

  for (const match of content.matchAll(tokenRegex)) {
    const kind = match[1];
    const body = match[2].trim();

    if (kind === 'SECTION') {
      const titleMatch = body.match(/^TITLE=(.*)$/m);
      const sectionTitle = sanitizeText(titleMatch ? titleMatch[1] : '');
      currentSection = { title: sectionTitle, items: [] };
      sections.push(currentSection);
    } else if (kind === 'ITEM') {
      if (!currentSection) {
        currentSection = { title: '精選內容', items: [] };
        sections.push(currentSection);
      }

      const fields = {};
      let currentKey = null;
      for (const rawLine of body.split('\n')) {
        const keyMatch = rawLine.match(/^(TITLE|TEXT|IMAGE|URL)=(.*)$/);
        if (keyMatch) {
          currentKey = keyMatch[1];
          fields[currentKey] = keyMatch[2];
        } else if (currentKey) {
          fields[currentKey] += `\n${rawLine}`;
        }
      }

      const item = {
        title: sanitizeText(fields.TITLE || ''),
        text: sanitizeText(fields.TEXT || ''),
        url: sanitizeUrl(fields.URL || ''),
        image: sanitizeUrl(fields.IMAGE || ''),
      };

      if (item.title) {
        currentSection.items.push(item);
      }
    }
  }

  return sections;
}

function normalizeHeadingLine(line) {
  let text = String(line || '').trim();
  text = text.replace(/^#{1,6}\s*/, '');
  text = stripMarkdownBold(text);
  text = text.replace(/^__([^_\n]+)__$/, '$1');
  return text.trim();
}

/**
 * 從郵件正文（[DISCORD] 之前）擷取指定編號的公開段落
 * 僅供明確白名單的非個人公開段落使用
 * @param {string} blockText
 * @param {RegExp} headingRegex
 * @param {{ stopHeadingRegex?: RegExp }} [options]
 * @returns {string}
 */
function extractNamedPublicSection(blockText, headingRegex, options = {}) {
  const beforeDiscord = blockText.split('[DISCORD]')[0] || '';
  const body = beforeDiscord.includes('\n---\n')
    ? beforeDiscord.split('\n---\n').slice(1).join('\n---\n')
    : beforeDiscord;
  const stopHeadingRegex = options.stopHeadingRegex || /^[①②③④⑤⑥⑦⑧⑨⑩]\s*/;

  const lines = body.split('\n');
  let capturing = false;
  const captured = [];

  for (const line of lines) {
    const normalized = normalizeHeadingLine(line);
    if (!capturing) {
      if (headingRegex.test(normalized)) {
        capturing = true;
      }
      continue;
    }

    // 遇到下一個段落標題就停止（含 Markdown 標題與粗體包裹變體）
    if (stopHeadingRegex.test(normalized)) {
      break;
    }
    captured.push(line);
  }

  return captured.join('\n').trim();
}

/**
 * 解析市場頻道（嚴格僅取 [DISCORD] 區塊 + 非個人「未來 24 小時重大可驗證事件」）
 * @param {string} blockText
 */
function parseMarketChannel(blockText) {
  const { updatedAt } = extractPublicMeta(blockText);
  const discordSections = parseDiscordBlock(blockText, { channel: 'market' });

  const items = [];
  const sections = [];
  const highlights = [];
  let seq = 0;

  const sectionMetaMap = [
    { match: /Top\s*5/i, id: 'top5', label: '🔥 Top 5' },
    { match: /其他重要新聞|其餘重要新聞|其他新聞/, id: 'other', label: '📰 其他重要新聞' },
    { match: /結論|總結/, id: 'conclusion', label: '📌 市場結論' },
  ];

  for (const sec of discordSections) {
    const matched = sectionMetaMap.find((m) => m.match.test(sec.title));
    const sectionId = matched ? matched.id : `section-${sections.length + 1}`;
    const sectionTitle = matched ? matched.label : sec.title;
    const itemIds = [];

    for (const rawItem of sec.items) {
      // 嚴格隱私防線：若公開區塊項目仍命中禁止詞即中止
      const itemViolations = findPrivacyViolations(`${rawItem.title}\n${rawItem.text}`, {
        channel: 'market',
      });
      if (itemViolations.length > 0) {
        throw new Error(`市場頻道項目偵測到禁止敏感資訊：${itemViolations.join('、')}`);
      }

      seq += 1;
      const id = `market-${seq}`;
      const url = rawItem.url || extractFirstHttpUrl(rawItem.text);
      const cleanTitle = stripInlineUrls(rawItem.title);
      const cleanSummary = stripInlineUrls(rawItem.text);
      const item = {
        id,
        section: sectionId,
        sectionTitle,
        title: cleanTitle,
        summary: cleanSummary,
        url,
        meta: {
          sourceDomain: extractDomain(url),
        },
      };
      items.push(item);
      itemIds.push(id);

      if (sectionId === 'conclusion') {
        const conclusionLine = stripInlineUrls(`${cleanTitle}：${cleanSummary}`);
        if (conclusionLine) {
          highlights.push(conclusionLine);
        }
      }
    }

    if (itemIds.length > 0) {
      sections.push({ id: sectionId, title: sectionTitle, itemIds });
    }
  }

  // 白名單公開段落：④ 📅未來 24 小時重大可驗證事件（僅在完全不含敏感資訊時納入）
  const eventsRaw = extractNamedPublicSection(blockText, /^④\s*(?:📅\s*)?未來\s*24\s*小時/);
  if (eventsRaw && findPrivacyViolations(eventsRaw, { channel: 'market' }).length === 0) {
    const eventItemIds = [];
    const chunks = eventsRaw.split(/\n(?=[•・\-]\s*)/).map((c) => c.trim()).filter(Boolean);

    for (const chunk of chunks) {
      const urlMatch = chunk.match(/來源\s*[:：]\s*(\S+)/) || chunk.match(/(https?:\/\/\S+)/i);
      const url = extractFirstHttpUrl(urlMatch ? urlMatch[1] : '') || sanitizeUrl(urlMatch ? urlMatch[1] : '');
      const cleanLine = stripInlineUrls(chunk.replace(/^[•・\-]\s*/, ''));
      if (!cleanLine || findPrivacyViolations(cleanLine, { channel: 'market' }).length > 0) continue;

      // 拆出時間與事件描述（支援全形「：」、半形「:」（不截斷 HH:MM）、以及「12/24 事件」、「12/25 02:00，事件」格式）
      const colonTimeSplit =
        cleanLine.match(/^([^：]+)：([\s\S]+)$/) ||
        cleanLine.match(/^([^:\n]{1,30}(?:\s+\d{1,2}:\d{2})?):(?!\d)\s*([\s\S]+)$/);
      const prefixDateSplit =
        !colonTimeSplit &&
        cleanLine.match(
          /^((?:\d{4}[\/\-])?\d{1,2}[\/月]\d{1,2}日?(?:\s+\d{1,2}:\d{2})?(?:\s*[（(][^）)]*[）)])?)(?:[，,]\s*|\s+)([\s\S]+)$/
        );
      const timeLabel = stripInlineUrls(
        colonTimeSplit
          ? colonTimeSplit[1].trim()
          : prefixDateSplit
            ? prefixDateSplit[1].trim()
            : '未來 24 小時'
      );
      const detail = stripInlineUrls(
        colonTimeSplit
          ? colonTimeSplit[2].trim()
          : prefixDateSplit
            ? prefixDateSplit[2].trim()
            : cleanLine
      );

      seq += 1;
      const id = `market-${seq}`;
      items.push({
        id,
        section: 'events',
        sectionTitle: '📅 未來 24 小時關注事件',
        title: stripInlineUrls(detail.split('。')[0] || detail),
        summary: detail,
        url,
        meta: {
          time: timeLabel,
          sourceDomain: extractDomain(url),
        },
      });
      eventItemIds.push(id);
    }

    if (eventItemIds.length > 0) {
      // 插入在結論之前，讓版面閱讀順序更自然
      const conclusionIdx = sections.findIndex((s) => s.id === 'conclusion');
      const eventSection = {
        id: 'events',
        title: '📅 未來 24 小時關注事件',
        itemIds: eventItemIds,
      };
      if (conclusionIdx >= 0) {
        sections.splice(conclusionIdx, 0, eventSection);
      } else {
        sections.push(eventSection);
      }
    }
  }

  // 若沒有獨立結論重點，取前 3 則標題作為重點摘要
  if (highlights.length === 0) {
    items.slice(0, 3).forEach((item) => highlights.push(item.title));
  }

  return {
    id: 'market',
    name: '市場雷達',
    shortName: '市場',
    icon: '📈',
    updatedAt,
    highlights,
    sections,
    items,
  };
}

/**
 * 正規化遊戲標題以利 [DISCORD] 與公開正文段落對齊
 * @param {string} title
 * @returns {string}
 */
function normalizeGameMatchTitle(title) {
  return String(title || '')
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

/**
 * 解析遊戲頻道公開正文段落（① 關注遊戲／③ 其餘重要新聞／④ 值得玩的 1 款）中的完整條目描述
 * 嚴格限定純公開遊戲正文，且每條均須通過隱私檢查
 * @param {string} sectionText
 * @returns {Array<{ category: string, title: string, summary: string, url: string }>}
 */
function parseGamePublicSectionEntries(sectionText) {
  const entries = [];
  if (!sectionText || findPrivacyViolations(sectionText, { channel: 'game' }).length > 0) {
    return entries;
  }

  const blocks = sectionText
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (const block of blocks) {
    let category = '';
    let url = '';
    const contentLines = [];

    for (const rawLine of block.split('\n')) {
      const line = stripMarkdownBold(rawLine.trim());
      if (!line) continue;

      const catMatch = line.match(/^【([^】]+)】$/);
      if (catMatch) {
        category = sanitizeText(catMatch[1]);
        continue;
      }

      if (PURE_LABELED_URL_LINE_REGEX.test(line) || LEADING_LABELED_URL_REGEX.test(line)) {
        if (!url && !/^(?:圖片|補讀|補充|延伸閱讀|參考)\s*[:：]/i.test(line)) {
          url = extractFirstHttpUrl(line);
        }
        continue;
      }

      const urlLineMatch = line.match(
        /^(?:來源|原文(?:連結)?|時間[／/]補充來源|補充來源|補讀|圖片)\s*[:：]\s*([\s\S]+)/
      );
      if (urlLineMatch) {
        if (/^(?:來源|原文(?:連結)?)\s*[:：]/.test(line) && !url) {
          url = extractFirstHttpUrl(urlLineMatch[1]) || sanitizeUrl(urlLineMatch[1]);
        }
        continue;
      }

      if (/^(?:<\s*)?https?:\/\//i.test(line)) {
        if (!url) url = extractFirstHttpUrl(line);
        continue;
      }

      const inlineUrlMatch = line.match(/(?:來源|原文(?:連結)?)\s*[:：]\s*(\S+)/);
      if (inlineUrlMatch && !url) {
        url = extractFirstHttpUrl(inlineUrlMatch[1]) || sanitizeUrl(inlineUrlMatch[1]);
      }

      const cleanedLine = stripInlineUrls(line);
      if (cleanedLine) {
        contentLines.push(cleanedLine);
      }
    }

    if (contentLines.length < 2) continue;

    const title = stripInlineUrls(
      contentLines[0]
        .replace(/^[•・\-]\s*/, '')
        .replace(HIGHLIGHT_LEADING_NUMBER_REGEX, '')
    );
    const summary = stripInlineUrls(contentLines.slice(1).join(' '));
    if (!title || !summary) continue;
    if (findPrivacyViolations(`${title}\n${summary}`, { channel: 'game' }).length > 0) continue;

    entries.push({ category, title, summary, url });
  }

  return entries;
}

/**
 * 將「⑤ ⏰未來 7 天」的空檔說明整理成精簡狀態提示句
 * @param {string} scheduleRaw
 * @returns {string}
 */
function buildGameUpcomingNote(scheduleRaw) {
  if (!scheduleRaw || findPrivacyViolations(scheduleRaw, { channel: 'game' }).length > 0) return '';
  const cleanedLines = scheduleRaw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => stripMarkdownBold(line.trim()).replace(/^[•・\-]\s*/, ''))
    .filter(
      (line) =>
        line &&
        !/^(?:<\s*)?https?:\/\//i.test(line) &&
        !LEADING_LABELED_URL_REGEX.test(line) &&
        !PURE_LABELED_URL_LINE_REGEX.test(line) &&
        !HIGHLIGHT_DROP_META_PREFIX_REGEX.test(line)
    )
    .map((line) => stripInlineUrls(line))
    .filter(Boolean);

  const joined = stripInlineUrls(cleanedLines.join(' '));
  if (!joined || !isNoUpdatePlaceholder(joined)) return '';

  const rangeMatch = joined.match(/^([^：:]{3,30})[：:]/);
  const prefix = rangeMatch ? `${rangeMatch[1].trim()}：` : '';
  const note = stripInlineUrls(`${prefix}暫無已確認的大型新發售、賽季或活動。`);
  return findPrivacyViolations(note, { channel: 'game' }).length === 0 ? note : '';
}

/**
 * 解析遊戲頻道（[DISCORD] 區塊 + 公開段落「今日最值得關注」、「完整正文補齊」、「值得玩的 1 款」與「未來 7 天」）
 * @param {string} blockText
 */
function parseGameChannel(blockText) {
  const { updatedAt } = extractPublicMeta(blockText);
  const discordSections = parseDiscordBlock(blockText, { channel: 'game' });

  const items = [];
  const sections = [];
  const highlights = [];
  let seq = 0;

  const sectionMetaMap = [
    { match: /關注遊戲|D4\s*[／/]\s*LOL/i, id: 'watchlist', label: '⭐ 關注遊戲' },
    { match: /未來\s*7\s*天/, id: 'upcoming', label: '⏰ 未來 7 天' },
    { match: /更新與活動/, id: 'updates', label: '📰 更新與活動' },
    {
      match:
        /今日最值得關注|今日重點|重大更新|重要更新|重要新聞|新作與更新|新內容／更新|大型更新|重大發表|發售|發表|時程|延期|DLC|預購|影視|IP|平台更新|訂閱|免費|折扣|遊戲內容|新作|上市|試玩|產業|銷售|賽事|資安|活動/i,
      id: 'updates',
      label: '📰 更新與活動',
    },
  ];

  const sectionById = new Map();

  for (const sec of discordSections) {
    const matched = sectionMetaMap.find((m) => m.match.test(sec.title));
    const sectionId = matched ? matched.id : `section-${sections.length + 1}`;
    const sectionTitle = matched && matched.label ? matched.label : sec.title;
    const itemSectionTitle = matched && sectionId === 'updates' && sec.title ? sec.title : sectionTitle;
    const itemIds = [];

    for (const rawItem of sec.items) {
      const itemViolations = findPrivacyViolations(`${rawItem.title}\n${rawItem.text}`, {
        channel: 'game',
      });
      if (itemViolations.length > 0) {
        throw new Error(`遊戲頻道項目偵測到禁止敏感資訊：${itemViolations.join('、')}`);
      }

      seq += 1;
      const id = `game-${seq}`;
      const url = rawItem.url || extractFirstHttpUrl(rawItem.text);
      items.push({
        id,
        section: sectionId,
        sectionTitle: itemSectionTitle,
        title: stripInlineUrls(rawItem.title),
        summary: stripInlineUrls(rawItem.text),
        url,
        meta: {
          sourceDomain: extractDomain(url),
        },
      });
      itemIds.push(id);
    }

    if (itemIds.length > 0) {
      const existingSection = sectionById.get(sectionId);
      if (existingSection) {
        existingSection.itemIds.push(...itemIds);
      } else {
        const created = { id: sectionId, title: sectionTitle, itemIds };
        sectionById.set(sectionId, created);
        sections.push(created);
      }
    }
  }

  // 以公開正文 ① 關注遊戲／③ 其餘重要新聞／④ 值得玩的 1 款（或值得一試） 補齊較完整的卡片描述
  const publicEntries = [
    ...parseGamePublicSectionEntries(
      extractNamedPublicSection(blockText, /^①\s*(?:⭐\s*)?(?:關注遊戲|D4\s*[／/]\s*LOL)/i)
    ),
    ...parseGamePublicSectionEntries(extractNamedPublicSection(blockText, /^③\s*/)),
    ...parseGamePublicSectionEntries(
      extractNamedPublicSection(blockText, /^④\s*(?:🎮\s*)?(?:值得玩的|值得一試|本日推薦)/)
    ),
  ];

  if (publicEntries.length > 0) {
    const byNormTitle = new Map();
    const byUrl = new Map();
    const urlCounts = new Map();

    for (const entry of publicEntries) {
      const normTitle = normalizeGameMatchTitle(entry.title);
      if (normTitle && !byNormTitle.has(normTitle)) {
        byNormTitle.set(normTitle, entry);
      }
      if (entry.url) {
        urlCounts.set(entry.url, (urlCounts.get(entry.url) || 0) + 1);
        if (!byUrl.has(entry.url)) {
          byUrl.set(entry.url, entry);
        }
      }
    }

    for (const item of items) {
      const normTitle = normalizeGameMatchTitle(item.title);
      let matchedEntry = normTitle ? byNormTitle.get(normTitle) : null;
      if (!matchedEntry && item.url && urlCounts.get(item.url) === 1) {
        matchedEntry = byUrl.get(item.url);
      }
      if (
        matchedEntry &&
        matchedEntry.summary.length > item.summary.length &&
        findPrivacyViolations(matchedEntry.summary, { channel: 'game' }).length === 0
      ) {
        item.summary = matchedEntry.summary;
      }
    }
  }

  // 白名單公開段落：④ 🎮值得玩的 1 款（或 ④ 🎮值得一試）
  const pickRaw = extractNamedPublicSection(
    blockText,
    /^④\s*(?:🎮\s*)?(?:值得玩的|值得一試|本日推薦)/
  );
  if (pickRaw && findPrivacyViolations(pickRaw, { channel: 'game' }).length === 0) {
    const urlMatch = pickRaw.match(/(?:來源|原文(?:連結)?)\s*[:：]\s*(\S+)/) || pickRaw.match(/(https?:\/\/\S+)/i);
    const url = extractFirstHttpUrl(urlMatch ? urlMatch[1] : '') || sanitizeUrl(urlMatch ? urlMatch[1] : '');
    const lines = pickRaw
      .split('\n')
      .map((l) => stripMarkdownBold(l.trim()))
      .filter(
        (l) =>
          l &&
          !/^(?:<\s*)?https?:\/\//i.test(l) &&
          !LEADING_LABELED_URL_REGEX.test(l) &&
          !PURE_LABELED_URL_LINE_REGEX.test(l) &&
          !HIGHLIGHT_DROP_META_PREFIX_REGEX.test(l)
      )
      .map((l) => stripInlineUrls(l))
      .filter(Boolean);

    let pickTitle = '';
    let pickSummary = '';
    if (lines.length >= 2) {
      pickTitle = stripInlineUrls(lines[0]);
      pickSummary = stripInlineUrls(lines.slice(1).join(' '));
    } else if (lines.length === 1) {
      const onlyLine = stripInlineUrls(lines[0]);
      const quotedMatch = onlyLine.match(/^(《[^》]+》)/);
      pickTitle = quotedMatch ? sanitizeText(quotedMatch[1]) : onlyLine.split('。')[0];
      pickSummary = onlyLine;
    }

    if (
      pickTitle &&
      pickSummary &&
      !isNoUpdatePlaceholder(pickTitle) &&
      !isNoUpdatePlaceholder(pickSummary)
    ) {
      seq += 1;
      const id = `game-${seq}`;
      items.push({
        id,
        section: 'pick',
        sectionTitle: '🎮 值得玩的 1 款',
        title: pickTitle,
        summary: pickSummary,
        url,
        meta: {
          badge: '本日精選推薦',
          sourceDomain: extractDomain(url),
        },
      });

      // 放於「更新與活動」之後、「未來 7 天」之前
      const upcomingIdx = sections.findIndex((s) => s.id === 'upcoming');
      const pickSection = { id: 'pick', title: '🎮 值得玩的 1 款', itemIds: [id] };
      if (upcomingIdx >= 0) {
        sections.splice(upcomingIdx, 0, pickSection);
      } else {
        sections.push(pickSection);
      }
    }
  }

  // 白名單公開段落：② 🔥今日最值得關注（優先作為 game.highlights）
  const seenHighlights = new Set();
  const pushHighlight = (line) => {
    if (!line || seenHighlights.has(line)) return;
    seenHighlights.add(line);
    highlights.push(line);
  };

  const worthWatchingRaw = extractNamedPublicSection(blockText, /^②\s*(?:🔥\s*)?(?:今日最值得關注|今日重點)/);
  if (worthWatchingRaw && findPrivacyViolations(worthWatchingRaw, { channel: 'game' }).length === 0) {
    const bullets = worthWatchingRaw
      .split('\n')
      .map((l) => cleanPublicHighlightLine(l, { channel: 'game' }))
      .filter(Boolean);
    for (const line of bullets.slice(0, 5)) {
      pushHighlight(line);
    }
  }

  // 白名單公開段落：⑤ ⏰未來 7 天（精簡時程表或空檔狀態提示）
  const scheduleHighlights = [];
  let upcomingNote = '';
  const scheduleRaw = extractNamedPublicSection(blockText, /^⑤\s*(?:⏰\s*)?未來\s*7\s*天/);
  if (scheduleRaw && findPrivacyViolations(scheduleRaw, { channel: 'game' }).length === 0) {
    const bullets = scheduleRaw
      .split('\n')
      .map((l) => cleanPublicHighlightLine(l, { channel: 'game' }))
      .filter(Boolean);
    scheduleHighlights.push(...bullets);

    const hasUpcomingItems = sections.some((s) => s.id === 'upcoming' && s.itemIds.length > 0);
    if (scheduleHighlights.length === 0 && !hasUpcomingItems) {
      upcomingNote = buildGameUpcomingNote(scheduleRaw);
    }
  }

  // 若原信缺少「② 今日最值得關注」，回退至既有精簡重點產生邏輯
  if (highlights.length === 0) {
    const priorityGameItems = [
      ...items.filter((i) => i.section === 'pick'),
      ...items.filter((i) => i.section === 'updates'),
      ...items.filter(
        (i) => i.section !== 'pick' && i.section !== 'updates' && i.section !== 'watchlist' && i.section !== 'upcoming'
      ),
      ...items.filter((i) => i.section === 'watchlist'),
      ...items.filter((i) => i.section === 'upcoming'),
    ];

    for (const item of priorityGameItems) {
      if (highlights.length >= 3) break;
      const line = formatGameItemHighlight(item);
      if (line) pushHighlight(line);
    }

    for (const schedLine of scheduleHighlights) {
      pushHighlight(schedLine);
    }
  }

  const channelPayload = {
    id: 'game',
    name: '遊戲圈雷達',
    shortName: '遊戲',
    icon: '🎮',
    updatedAt,
    highlights,
    sections,
    items,
  };
  if (upcomingNote) {
    channelPayload.upcomingNote = upcomingNote;
  }
  return channelPayload;
}

const KNOWN_HN_CATEGORIES = new Set([
  'AI／LLM／Agent',
  'AI/LLM/Agent',
  'AI',
  '資安',
  '軟體開發',
  '科學',
  '硬體',
  '晶片',
  '遊戲',
  '網路',
  '網路及其他',
  '科技產業',
  '投資',
  '產品',
  '商業',
  '政策',
  '其他',
]);

const HN_POINTS_EXACT_RE = /^(?:(\d+)\s*Points?|Points?\s*[:：]?\s*(\d+))$/i;
const HN_POINTS_LEADING_RE =
  /^(?:(\d+)\s*Points?|Points?\s*[:：]?\s*(\d+))(?=$|[。\.，,；;：:｜|\s])(?:[。\.，,；;：:｜|\s]+([\s\S]*))?$/i;
const HN_COMMENTS_EXACT_RE = /^(?:(\d+)\s*Comments?|Comments?\s*[:：]?\s*(\d+))$/i;
const HN_COMMENTS_LEADING_RE =
  /^(?:(\d+)\s*Comments?|Comments?\s*[:：]?\s*(\d+))(?=$|[。\.，,；;：:｜|\s])(?:[。\.，,；;：:｜|\s]+([\s\S]*))?$/i;
const HN_DISCUSSION_PREFIX_RE = /^(?:HN(?:\s*討論)?|討論(?:連結)?|原文[／/]討論)\s*[:：]\s*([\s\S]*)$/i;
const HN_INLINE_DISCUSSION_URL_RE = /(?:HN(?:\s*討論)?|討論(?:連結)?|原文[／/]討論)\s*[:：]\s*(?:<\s*)?(https?:\/\/[^\s｜|<>]+)/i;

/**
 * 解析精確的 Points 片段（支援「837 Points」與「Points 837」及選填冒號）
 * @param {string} seg
 * @returns {number | null}
 */
function parseHnPointsExact(seg) {
  const match = String(seg || '').trim().match(HN_POINTS_EXACT_RE);
  if (!match) return null;
  return Number.parseInt(match[1] ?? match[2], 10);
}

/**
 * 解析以 Points 開頭且可能附帶後續內容的片段（如「Points 837；Comments 297」）
 * @param {string} seg
 * @returns {{ points: number, trailing: string } | null}
 */
function parseHnPointsLeading(seg) {
  const match = String(seg || '').trim().match(HN_POINTS_LEADING_RE);
  if (!match) return null;
  return {
    points: Number.parseInt(match[1] ?? match[2], 10),
    trailing: sanitizeText(match[3] || ''),
  };
}

/**
 * 解析精確的 Comments 片段（支援「297 Comments」與「Comments 297」及選填冒號）
 * @param {string} seg
 * @returns {number | null}
 */
function parseHnCommentsExact(seg) {
  const match = String(seg || '').trim().match(HN_COMMENTS_EXACT_RE);
  if (!match) return null;
  return Number.parseInt(match[1] ?? match[2], 10);
}

/**
 * 解析以 Comments 開頭且可能附帶摘要的片段（支援「297 Comments；摘要」與「Comments 297。摘要」）
 * @param {string} seg
 * @returns {{ comments: number, trailing: string } | null}
 */
function parseHnCommentsLeading(seg) {
  const match = String(seg || '').trim().match(HN_COMMENTS_LEADING_RE);
  if (!match) return null;
  return {
    comments: Number.parseInt(match[1] ?? match[2], 10),
    trailing: sanitizeText(match[3] || ''),
  };
}

/**
 * 正規化 HN 分類標籤：
 * - 「網路」與「其他」（含空值）統一正規化為「網路及其他」
 * - 統一全形斜線「AI／LLM／Agent」
 * - 保留其餘合法分類（如「科技產業」「科學」「軟體開發」「硬體」「資安」「晶片」「遊戲」等）
 * @param {string} rawCategory
 * @returns {string}
 */
export function normalizeHnCategory(rawCategory) {
  const cleaned = sanitizeText(rawCategory || '');
  if (!cleaned || cleaned === '網路' || cleaned === '其他') {
    return '網路及其他';
  }
  if (/^AI\s*[\/／]\s*LLM\s*[\/／]\s*Agent$/i.test(cleaned)) {
    return 'AI／LLM／Agent';
  }
  return cleaned;
}

/**
 * 判斷單一片段是否像 HN 結構化中繼欄位（供全形「｜」與半形「|」混排時安全子切分）
 * @param {string} str
 * @returns {boolean}
 */
function looksLikeHnMetaFragment(str) {
  const trimmed = stripMarkdownBold(String(str || '').trim());
  if (!trimmed) return false;
  return (
    parseHnPointsExact(trimmed) !== null ||
    parseHnPointsLeading(trimmed) !== null ||
    parseHnCommentsExact(trimmed) !== null ||
    parseHnCommentsLeading(trimmed) !== null ||
    KNOWN_HN_CATEGORIES.has(trimmed) ||
    HN_DISCUSSION_PREFIX_RE.test(trimmed) ||
    /^(?:原標題|原文標題|原文|分類|補讀|來源|原文連結)\s*[:：]/i.test(trimmed) ||
    /^(?:<\s*)?https?:\/\//i.test(trimmed)
  );
}

/**
 * 智慧切分全形「｜」與半形「|」：
 * - 若全文不含全形「｜」，則以半形「|」切分
 * - 若全文含全形「｜」，先以「｜」切分（保護英文原標題中偶見的「Foo | Bar」），僅對含 HN 中繼欄位的片段再以「|」子切分
 * @param {string} text
 * @returns {string[]}
 */
function splitHnPipeSegments(text) {
  const raw = stripMarkdownBold(String(text || ''));
  if (!raw.trim()) return [];
  if (!raw.includes('｜')) {
    if (!raw.includes('|')) return [raw.trim()];
    return raw
      .split('|')
      .map((p) => p.trim())
      .filter(Boolean);
  }
  const primary = raw
    .split('｜')
    .map((p) => p.trim())
    .filter(Boolean);
  const result = [];
  for (const seg of primary) {
    if (seg.includes('|')) {
      const sub = seg
        .split('|')
        .map((p) => p.trim())
        .filter(Boolean);
      if (sub.length > 1 && sub.some(looksLikeHnMetaFragment)) {
        result.push(...sub);
        continue;
      }
    }
    result.push(seg);
  }
  return result;
}

/**
 * 展開 [DISCORD] TEXT 的「｜」／「|」分段，並將同一段內以分號／句號相連的 Points＋Comments 拆開
 * @param {string} text
 * @returns {string[]}
 */
function expandHnDiscordParts(text) {
  const rawParts = splitHnPipeSegments(text);
  const expanded = [];

  for (const part of rawParts) {
    const ptsLeading = parseHnPointsLeading(part);
    if (ptsLeading && ptsLeading.trailing) {
      expanded.push(`${ptsLeading.points} Points`);
      expanded.push(ptsLeading.trailing);
    } else {
      expanded.push(part);
    }
  }
  return expanded;
}

const HN_ORIGINAL_TITLE_PLACEHOLDER_REGEX =
  /^(?:原標題未轉載|原文標題未轉載|未轉載|無原標題|未提供|未附)(?:[。\.！!])?$/;

/**
 * 檢查是否為有效的 HN 英文／原文標題（排除網址與「原標題未轉載」占位）
 * @param {string} value
 * @returns {boolean}
 */
function isValidHnOriginalTitle(value) {
  const cleaned = sanitizeText(value);
  if (!cleaned) return false;
  if (/^https?:\/\//i.test(cleaned)) return false;
  if (HN_ORIGINAL_TITLE_PLACEHOLDER_REGEX.test(cleaned) || /原標題未轉載/.test(cleaned)) {
    return false;
  }
  return true;
}

/**
 * 解析單筆 HN [DISCORD] 條目的結構化欄位
 * 支援舊版與新版及反序變體格式：
 * - 原文：<orig>｜<category>｜<points> Points｜<comments> Comments｜<summary>｜HN：<hnUrl>
 * - <orig>｜<category>｜<points> Points｜<comments> Comments。<summary>
 * - <category>｜<points> Points｜<comments> Comments；<summary>｜原標題：<orig>｜HN 討論：<hnUrl>
 * - <category>｜Points <points>｜Comments <comments>｜<summary>｜原文標題：<orig>｜討論：<hnUrl>
 * @param {{ title: string, text: string, url: string }} rawItem
 */
function parseHnDiscordItem(rawItem) {
  const rankMatch = rawItem.title.match(/^#?(\d+)(?:\.\s*|\s+)(.+)$/);
  const rank = rankMatch ? Number.parseInt(rankMatch[1], 10) : null;
  const cleanTitle = stripInlineUrls(rankMatch ? rankMatch[2] : rawItem.title);

  const parts = expandHnDiscordParts(rawItem.text);
  const pointsIdx = parts.findIndex((p) => parseHnPointsExact(p) !== null);

  let originalTitle = '';
  let category = '';
  let points = null;
  let comments = null;
  let url = rawItem.url || '';
  let hnUrl = '';
  const summaryParts = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const ptsExact = parseHnPointsExact(part);
    const commentsLeading = parseHnCommentsLeading(part);
    const origTitleMatch = part.match(/^(?:原標題|原文標題|原文)\s*[:：]\s*([\s\S]*)$/);
    const discMatch = part.match(HN_DISCUSSION_PREFIX_RE);
    const auxUrlMatch = part.match(/^(?:補讀|來源|原文連結)\s*[:：]\s*([\s\S]*)$/i);

    if (discMatch) {
      const extracted = extractFirstHttpUrl(discMatch[1]);
      if (extracted) {
        hnUrl = extracted;
        if (/^原文[／/]討論\s*[:：]/i.test(part) && !url) {
          url = extracted;
        }
      }
    } else if (auxUrlMatch) {
      const extractedHn = extractFirstHnUrl(auxUrlMatch[1]);
      if (extractedHn && !hnUrl) {
        hnUrl = extractedHn;
      }
      if (/^(?:來源|原文連結)\s*[:：]/i.test(part) && !url) {
        const extracted = extractFirstHttpUrl(auxUrlMatch[1]);
        if (extracted) url = extracted;
      }
    } else if (PURE_LABELED_URL_LINE_REGEX.test(part) || /^(?:<\s*)?https?:\/\/\S+$/i.test(part)) {
      const extractedHn = extractFirstHnUrl(part);
      if (extractedHn && !hnUrl) {
        hnUrl = extractedHn;
      } else if (!url) {
        const extracted = extractFirstHttpUrl(part);
        if (extracted) url = extracted;
      }
    } else if (origTitleMatch) {
      const candidate = origTitleMatch[1].trim();
      if (/^(?:<\s*)?https?:\/\//i.test(candidate)) {
        if (!url) url = extractFirstHttpUrl(candidate);
      } else if (isValidHnOriginalTitle(candidate)) {
        originalTitle = stripInlineUrls(candidate);
      }
    } else if (/^分類\s*[:：]/.test(part)) {
      category = sanitizeText(part.replace(/^分類\s*[:：]/, '')) || category;
    } else if (ptsExact !== null) {
      points = ptsExact;
    } else if (commentsLeading) {
      comments = commentsLeading.comments;
      if (commentsLeading.trailing) {
        summaryParts.push(commentsLeading.trailing);
      }
    } else if (pointsIdx >= 1 && i === pointsIdx - 1 && part.length <= 24) {
      // 緊接在 Points 之前的短標籤即為分類（無論原文標題是否帶有「原文：」前綴）
      category = sanitizeText(part);
    } else if (i === 0 && !originalTitle && pointsIdx >= 2 && isValidHnOriginalTitle(part)) {
      // 首段位於「分類｜Points」之前且無「原文：」前綴時，視為英文原標題
      originalTitle = stripInlineUrls(part);
    } else if (
      i === 0 &&
      !originalTitle &&
      pointsIdx === -1 &&
      parts.length >= 2 &&
      !KNOWN_HN_CATEGORIES.has(part) &&
      KNOWN_HN_CATEGORIES.has(parts[1]) &&
      isValidHnOriginalTitle(part)
    ) {
      // 無 Points（如 YC 徵才文）但緊接第二段為已知分類時，首段視為英文原標題
      originalTitle = stripInlineUrls(part);
    } else if (
      KNOWN_HN_CATEGORIES.has(part) &&
      !category &&
      summaryParts.length === 0
    ) {
      category = sanitizeText(part);
    } else if (
      originalTitle &&
      points === null &&
      !category &&
      summaryParts.length === 0 &&
      part.length <= 24
    ) {
      category = sanitizeText(part);
    } else {
      summaryParts.push(part);
    }
  }

  const rawJoinedSummary = sanitizeText(summaryParts.join('｜'));
  if (!hnUrl) {
    const inlineDiscMatch = rawJoinedSummary.match(HN_INLINE_DISCUSSION_URL_RE);
    if (inlineDiscMatch) {
      hnUrl = extractFirstHttpUrl(inlineDiscMatch[1]);
    } else {
      const inlineHn = extractFirstHnUrl(rawJoinedSummary);
      if (inlineHn) hnUrl = inlineHn;
    }
  }
  if (!url) {
    const fallbackUrl = extractFirstHttpUrl(rawJoinedSummary);
    if (fallbackUrl && fallbackUrl !== hnUrl) {
      url = fallbackUrl;
    }
  }

  let summary = rawJoinedSummary;
  let whyItMatters = '';

  const whyMatch = rawJoinedSummary.match(/([\s\S]*?)為何值得看\s*[:：]\s*([\s\S]+)$/);
  if (whyMatch) {
    summary = stripInlineUrls(whyMatch[1]);
    whyItMatters = stripInlineUrls(whyMatch[2]);
  } else {
    summary = stripInlineUrls(rawJoinedSummary);
  }

  return {
    rank,
    title: cleanTitle,
    originalTitle,
    category,
    points,
    comments,
    summary,
    whyItMatters,
    url,
    hnUrl,
  };
}

/**
 * 從「[原標題｜]分類｜Points｜Comments」類型的片段清單中抽取結構化欄位（支援正反序 Points/Comments）
 * @param {string[]} segments
 * @param {{ originalTitle?: string, category: string, points: number | null, comments: number | null }} target
 */
function applyHnMetaSegments(segments, target) {
  const pointsIdx = segments.findIndex((s) => parseHnPointsExact(s) !== null);

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const pts = parseHnPointsExact(seg);
    const cmts = parseHnCommentsExact(seg);

    if (pts !== null) {
      if (target.points === null) target.points = pts;
    } else if (cmts !== null) {
      if (target.comments === null) target.comments = cmts;
    } else if (pointsIdx >= 2 && i === 0 && !target.originalTitle && isValidHnOriginalTitle(seg)) {
      target.originalTitle = sanitizeText(seg);
    } else if (pointsIdx >= 1 && i === pointsIdx - 1 && seg.length <= 24) {
      if (!target.category) target.category = sanitizeText(seg);
    } else if (!target.category && seg.length <= 24) {
      target.category = sanitizeText(seg);
    }
  }
}

/**
 * 判斷單行是否為公開 HN 正文的「[原標題｜]分類｜Points｜Comments」中繼資訊行
 * @param {string} line
 * @returns {boolean}
 */
function isHnPublicMetaLine(line) {
  if (!line || (!line.includes('｜') && !line.includes('|'))) return false;
  const segs = splitHnPipeSegments(line);
  if (segs.length < 2) return false;
  const hasPointsOrComments = segs.some(
    (seg) => parseHnPointsExact(seg) !== null || parseHnCommentsExact(seg) !== null
  );
  if (!hasPointsOrComments) return false;

  const pointsIdx = segs.findIndex((seg) => parseHnPointsExact(seg) !== null);
  return segs.every((seg, idx) => {
    if (parseHnPointsExact(seg) !== null || parseHnCommentsExact(seg) !== null) return true;
    if (seg.length <= 24) return true;
    // 允許「原標題｜分類｜Points N｜Comments M」的第 0 段為較長的英文原標題
    if (idx === 0 && pointsIdx >= 2 && isValidHnOriginalTitle(seg)) return true;
    return false;
  });
}

/**
 * 從公開 HN 段落（① 重大消息／② Top 5 深讀／③ 首頁 1–30）抽取按排名索引的補充結構化欄位
 * 僅供公開 HN 段落使用，用於在 [DISCORD] 簡化格式缺少原標題／分類／數據／深讀理由／HN 連結時補齊
 * @param {string} sectionText
 * @returns {Map<number, { rank: number, originalTitle: string, category: string, points: number | null, comments: number | null, summary: string, whyItMatters: string, url: string, hnUrl: string }>}
 */
function parseHnPublicSectionMeta(sectionText) {
  const byRank = new Map();
  if (!sectionText) return byRank;

  let current = null;
  for (const rawLine of sectionText.split('\n')) {
    const line = stripMarkdownBold(rawLine.trim());
    if (!line) continue;

    // 支援「#1 標題」、「#1. 標題」、「1. 標題」，避免誤匹配以數字開頭的普通正文句子
    const rankMatch = line.match(/^(?:#(\d+)(?:\.\s*|\s+)|(\d+)\.\s+)(.+)$/);
    if (rankMatch) {
      const rank = Number.parseInt(rankMatch[1] || rankMatch[2], 10);
      current = {
        rank,
        originalTitle: '',
        category: '',
        points: null,
        comments: null,
        summary: '',
        whyItMatters: '',
        url: '',
        hnUrl: '',
        _summaryLines: [],
      };

      // 若標題行內含「標題｜分類｜Points｜Comments」（支援全形／半形豎線），一併抽取結構化中繼資訊
      const headingSegments = splitHnPipeSegments(rankMatch[3]);
      if (headingSegments.length > 1) {
        applyHnMetaSegments(headingSegments.slice(1), current);
      }

      byRank.set(rank, current);
      continue;
    }

    if (!current) continue;

    const discMatch = line.match(HN_DISCUSSION_PREFIX_RE);
    if (discMatch) {
      const extracted = extractFirstHttpUrl(discMatch[1]);
      if (extracted) {
        if (!current.hnUrl) current.hnUrl = extracted;
        if (/^原文[／/]討論\s*[:：]/i.test(line) && !current.url) {
          current.url = extracted;
        }
      }
    } else if (/^(?:原標題|原文標題)\s*[:：]/.test(line)) {
      const val = line.replace(/^(?:原標題|原文標題)\s*[:：]\s*/, '').trim();
      if (!current.originalTitle && isValidHnOriginalTitle(val)) {
        current.originalTitle = stripInlineUrls(val);
      }
    } else if (/^原文\s*[:：]/.test(line)) {
      const val = line.replace(/^原文\s*[:：]\s*/, '').trim();
      if (/^(?:<\s*)?https?:\/\//i.test(val)) {
        if (!current.url) current.url = extractFirstHttpUrl(val);
      } else if (!current.originalTitle && isValidHnOriginalTitle(val)) {
        current.originalTitle = stripInlineUrls(val);
      }
    } else if (/^(?:補讀|時間[／/]補充來源|圖片)\s*[:：]/.test(line)) {
      const extractedHn = extractFirstHnUrl(line);
      if (extractedHn && !current.hnUrl) current.hnUrl = extractedHn;
      continue;
    } else if (/^(?:原標題未轉載|原文與討論直連未附)/.test(line)) {
      continue;
    } else if (/^為何值得看\s*[:：]/.test(line)) {
      const rawWhy = line.replace(/^為何值得看\s*[:：]\s*/, '');
      const extractedHn = extractFirstHnUrl(rawWhy);
      if (extractedHn && !current.hnUrl) current.hnUrl = extractedHn;
      const val = stripInlineUrls(rawWhy);
      if (val && !current.whyItMatters) {
        current.whyItMatters = val;
      }
    } else if (/^分類\s*[:：]/.test(line)) {
      const val = line.replace(/^分類\s*[:：]\s*/, '').trim();
      const segs = splitHnPipeSegments(val);
      applyHnMetaSegments(segs, current);
    } else if (/^(?:原文連結|來源)\s*[:：]/.test(line)) {
      const val = line.replace(/^(?:原文連結|來源)\s*[:：]\s*/, '').trim();
      if (!current.url) current.url = extractFirstHttpUrl(val);
    } else if (PURE_LABELED_URL_LINE_REGEX.test(line) || LEADING_LABELED_URL_REGEX.test(line)) {
      const extractedHn = extractFirstHnUrl(line);
      if (extractedHn && !current.hnUrl) {
        current.hnUrl = extractedHn;
      } else if (!current.url && !/^(?:圖片|補讀|補充|延伸閱讀|參考)\s*[:：]/i.test(line)) {
        const extracted = extractFirstHttpUrl(line);
        if (extracted) current.url = extracted;
      }
      continue;
    } else if (isHnPublicMetaLine(line)) {
      const segs = splitHnPipeSegments(line);
      applyHnMetaSegments(segs, current);
    } else if (!/^(?:<\s*)?https?:\/\//i.test(line)) {
      const extractedHn = extractFirstHnUrl(line);
      if (extractedHn && !current.hnUrl) current.hnUrl = extractedHn;
      const cleaned = stripInlineUrls(line);
      if (cleaned) {
        current._summaryLines.push(cleaned);
      }
    } else {
      const extractedHn = extractFirstHnUrl(line);
      if (extractedHn && !current.hnUrl) {
        current.hnUrl = extractedHn;
      } else if (!current.url) {
        current.url = extractFirstHttpUrl(line);
      }
    }
  }

  for (const meta of byRank.values()) {
    meta.summary = stripInlineUrls(meta._summaryLines.join(' '));
    delete meta._summaryLines;
  }

  return byRank;
}

/**
 * 合併來源 Map 的公開 HN 中繼欄位至目標 Map（已有欄位優先保留）
 * @param {Map<number, any>} target
 * @param {Map<number, any>} source
 */
function mergeHnPublicMeta(target, source) {
  for (const [rank, meta] of source.entries()) {
    const existing = target.get(rank);
    if (!existing) {
      target.set(rank, { ...meta });
    } else {
      target.set(rank, {
        rank,
        originalTitle: existing.originalTitle || meta.originalTitle,
        category: existing.category || meta.category,
        points: existing.points ?? meta.points,
        comments: existing.comments ?? meta.comments,
        summary: existing.summary || meta.summary,
        whyItMatters: existing.whyItMatters || meta.whyItMatters,
        url: existing.url || meta.url,
        hnUrl: existing.hnUrl || meta.hnUrl,
      });
    }
  }
}

/**
 * 當首頁摘要與深讀全文完全相同且包含多句時，抽取首句作為首頁精簡摘要，避免與 deepSummary 重複
 * @param {string} fullText
 * @returns {string}
 */
function buildConciseSummaryFromDeep(fullText) {
  const normalized = sanitizeText(fullText);
  if (!normalized) return '';
  const periodIdx = normalized.indexOf('。');
  if (periodIdx > 0 && periodIdx < normalized.length - 1) {
    return normalized.slice(0, periodIdx + 1).trim();
  }
  return normalized;
}

const HN_PUBLIC_BREAKING_HEADING_RE = /^(?:①\s*)?(?:🚨\s*)?重大消息/;
const HN_PUBLIC_DEEP_HEADING_RE = /^(?:②\s*)?(?:⭐\s*)?(?:Top\s*5|深讀)/i;
const HN_PUBLIC_FRONT_HEADING_RE = /^(?:③\s*)?(?:📋\s*)?(?:首頁|完整)/;
const HN_PUBLIC_SECTION_STOP_RE =
  /^(?:[①②③④⑤⑥⑦⑧⑨⑩]\s*|🚨\s*重大消息|⭐\s*(?:Top\s*5|深讀)|📋\s*(?:首頁|完整)|(?:重大消息|Top\s*5\s*深讀)(?:\s*[（(][^）)\n]{1,20}[）)])?$|首頁完整\s*1\s*[–—\-~～]\s*\d+)/i;

/**
 * 剝除 HN 重大消息標題行首的排名／編號與尾端「｜分類｜Points｜Comments」中繼欄位
 * @param {string} rawHeading
 * @returns {string}
 */
function stripHnHeadingMeta(rawHeading) {
  const stripped = String(rawHeading || '')
    .replace(/^[•・\-]\s*/, '')
    .replace(HIGHLIGHT_LEADING_NUMBER_REGEX, '')
    .trim();
  if (!stripped) return '';
  const segments = splitHnPipeSegments(stripped);
  if (segments.length > 1 && segments.slice(1).some(looksLikeHnMetaFragment)) {
    return segments[0];
  }
  return stripped;
}

/**
 * 由 HN 重大消息條目產生乾淨且無裸網址的保底 highlight 文案
 * @param {{ title?: string, summary?: string, deepSummary?: string }} item
 * @returns {string}
 */
function formatHnBreakingItemHighlight(item) {
  if (!item) return '';
  const cleanTitle = cleanPublicHighlightLine(stripHnHeadingMeta(item.title || ''), {
    channel: 'hn',
  });
  const cleanSummary = cleanPublicHighlightLine(item.summary || item.deepSummary || '', {
    channel: 'hn',
  });
  if (!cleanTitle && !cleanSummary) return '';
  if (cleanTitle && cleanSummary && cleanSummary !== cleanTitle) {
    return (
      cleanPublicHighlightLine(`${cleanTitle}：${cleanSummary}`, { channel: 'hn' }) ||
      cleanTitle
    );
  }
  return cleanTitle || cleanSummary;
}

/**
 * 解析 Hacker News 頻道（[DISCORD] 區塊 + 公開「重大消息」快讀重點）
 * @param {string} blockText
 */
function parseHnChannel(blockText) {
  const { updatedAt } = extractPublicMeta(blockText);
  const discordSections = parseDiscordBlock(blockText, { channel: 'hn' });

  const breakingByRank = new Map();
  const deepReadByRank = new Map();
  const frontpageItems = [];

  for (const sec of discordSections) {
    if (/重大消息/.test(sec.title)) {
      for (const rawItem of sec.items) {
        const parsed = parseHnDiscordItem(rawItem);
        if (parsed.rank !== null) {
          breakingByRank.set(parsed.rank, parsed);
        }
      }
    } else if (/Top\s*5/i.test(sec.title) || /深讀/.test(sec.title)) {
      for (const rawItem of sec.items) {
        const parsed = parseHnDiscordItem(rawItem);
        if (parsed.rank !== null) {
          deepReadByRank.set(parsed.rank, parsed);
        }
      }
    } else {
      for (const rawItem of sec.items) {
        frontpageItems.push(parseHnDiscordItem(rawItem));
      }
    }
  }

  // 白名單公開段落補充：①／🚨 重大消息、②／⭐ Top 5 深讀 與 ③／📋 首頁 1–30（僅在通過隱私檢查時用來補齊 [DISCORD] 省略的欄位）
  const publicMetaByRank = new Map();
  const publicDeepByRank = new Map();
  const hnSectionOpts = { stopHeadingRegex: HN_PUBLIC_SECTION_STOP_RE };
  const breakingRaw = extractNamedPublicSection(
    blockText,
    HN_PUBLIC_BREAKING_HEADING_RE,
    hnSectionOpts
  );
  if (breakingRaw && findPrivacyViolations(breakingRaw, { channel: 'hn' }).length === 0) {
    mergeHnPublicMeta(publicMetaByRank, parseHnPublicSectionMeta(breakingRaw));
  }
  const publicDeepRaw = extractNamedPublicSection(
    blockText,
    HN_PUBLIC_DEEP_HEADING_RE,
    hnSectionOpts
  );
  if (publicDeepRaw && findPrivacyViolations(publicDeepRaw, { channel: 'hn' }).length === 0) {
    const parsedDeep = parseHnPublicSectionMeta(publicDeepRaw);
    mergeHnPublicMeta(publicDeepByRank, parsedDeep);
    mergeHnPublicMeta(publicMetaByRank, parsedDeep);
  }
  const publicFrontRaw = extractNamedPublicSection(
    blockText,
    HN_PUBLIC_FRONT_HEADING_RE,
    hnSectionOpts
  );
  if (publicFrontRaw && findPrivacyViolations(publicFrontRaw, { channel: 'hn' }).length === 0) {
    mergeHnPublicMeta(publicMetaByRank, parseHnPublicSectionMeta(publicFrontRaw));
  }

  // 公開段落：①／🚨 重大消息 精簡條列（濾除獨立 HN／來源／原文網址行、中繼欄位行、重複編號與無效占位行）
  const highlights = [];
  const seenHighlights = new Set();
  const pushHighlight = (line) => {
    const normalized = cleanPublicHighlightLine(line, { channel: 'hn' });
    if (!normalized || seenHighlights.has(normalized)) return;
    seenHighlights.add(normalized);
    highlights.push(normalized);
  };
  const breakingSourceUrls = new Set();
  const breakingHnUrls = new Set();
  if (breakingRaw && findPrivacyViolations(breakingRaw, { channel: 'hn' }).length === 0) {
    let pendingRankTitle = '';
    const flushPendingRankTitle = () => {
      if (pendingRankTitle) {
        pushHighlight(pendingRankTitle);
        pendingRankTitle = '';
      }
    };

    for (const rawLine of breakingRaw.split('\n')) {
      const trimmed = stripMarkdownBold(rawLine.trim());
      if (!trimmed) {
        flushPendingRankTitle();
        continue;
      }

      const hnLineMatch = trimmed.match(HN_DISCUSSION_PREFIX_RE);
      if (hnLineMatch) {
        const u = extractFirstHttpUrl(hnLineMatch[1]);
        if (u) breakingHnUrls.add(u);
        continue;
      }

      const srcLineMatch = trimmed.match(/^(?:來源|原文(?:連結)?|補讀)\s*[:：]\s*([\s\S]+)/);
      if (srcLineMatch) {
        const extractedHn = extractFirstHnUrl(srcLineMatch[1]);
        if (extractedHn) breakingHnUrls.add(extractedHn);
        if (!/^補讀\s*[:：]/.test(trimmed)) {
          const u = extractFirstHttpUrl(srcLineMatch[1]);
          if (u) breakingSourceUrls.add(u);
        }
        continue;
      }

      if (LEADING_LABELED_URL_REGEX.test(trimmed) || PURE_LABELED_URL_LINE_REGEX.test(trimmed)) {
        const extractedHn = extractFirstHnUrl(trimmed);
        if (extractedHn) breakingHnUrls.add(extractedHn);
        continue;
      }

      if (/^#\d+(?:\.\s*|\s+)/.test(trimmed)) {
        flushPendingRankTitle();
        const cleanedHeading = cleanPublicHighlightLine(stripHnHeadingMeta(trimmed), {
          channel: 'hn',
        });
        if (cleanedHeading) {
          pendingRankTitle = cleanedHeading;
        }
        continue;
      }

      if (
        isHnPublicMetaLine(trimmed) ||
        /^(?:原標題|原文標題|分類)\s*[:：]/.test(trimmed)
      ) {
        continue;
      }

      const cleaned = cleanPublicHighlightLine(stripHnHeadingMeta(trimmed), { channel: 'hn' });
      if (cleaned) {
        if (pendingRankTitle) {
          pushHighlight(`${pendingRankTitle}：${cleaned}`);
          pendingRankTitle = '';
        } else {
          pushHighlight(cleaned);
        }
      }
    }
    flushPendingRankTitle();
  }

  // 以首頁完整 1–30 為主集合，合併「重大消息」與「Top 5 深讀」標記與深度解析，避免重複卡片
  const items = frontpageItems.map((entry, idx) => {
    const rank = entry.rank ?? idx + 1;
    const id = `hn-${rank}`;
    const deep = deepReadByRank.get(rank);
    const pubDeep = publicDeepByRank.get(rank);
    const pub = publicMetaByRank.get(rank);

    const originalTitle = stripInlineUrls(entry.originalTitle || pub?.originalTitle || '');
    const isFallbackCategory = (val) => !val || val === '其他' || val === '網路';
    const rawCategory = !isFallbackCategory(entry.category)
      ? entry.category
      : !isFallbackCategory(pub?.category)
        ? pub.category
        : entry.category || pub?.category || '其他';
    const category = normalizeHnCategory(rawCategory);
    const points = entry.points ?? deep?.points ?? pub?.points ?? null;
    const comments = entry.comments ?? deep?.comments ?? pub?.comments ?? null;
    const url = entry.url || pub?.url || '';
    const hnUrl = entry.hnUrl || deep?.hnUrl || pub?.hnUrl || '';

    const isDeepRead = Boolean(deep || (deepReadByRank.size === 0 && pubDeep));
    const whyItMatters = isDeepRead
      ? stripInlineUrls(deep?.whyItMatters || pubDeep?.whyItMatters || entry.whyItMatters || '')
      : '';

    let deepSummary = '';
    if (isDeepRead) {
      const candidates = [deep?.summary || '', pubDeep?.summary || '']
        .map((c) => stripInlineUrls(c))
        .filter(Boolean);
      deepSummary = candidates.sort((a, b) => b.length - a.length)[0] || stripInlineUrls(entry.summary);
    }

    const cleanEntrySummary = stripInlineUrls(entry.summary);
    const summary =
      isDeepRead && deepSummary && cleanEntrySummary === deepSummary
        ? buildConciseSummaryFromDeep(deepSummary)
        : cleanEntrySummary;

    // 若深讀摘要仍與首頁摘要相同，安全補入正文「為何值得看」以避免重複
    if (isDeepRead && deepSummary && deepSummary === summary && whyItMatters) {
      if (!deepSummary.includes(whyItMatters)) {
        deepSummary = sanitizeText(`${deepSummary} ${whyItMatters}`);
      }
    }

    const isBreaking =
      breakingByRank.has(rank) ||
      (hnUrl && breakingHnUrls.has(hnUrl)) ||
      (url && breakingSourceUrls.has(url));

    return {
      id,
      rank,
      title: entry.title,
      originalTitle,
      category,
      points,
      comments,
      summary,
      deepSummary,
      whyItMatters,
      url,
      hnUrl,
      meta: {
        isBreaking: Boolean(isBreaking),
        isDeepRead,
        sourceDomain: extractDomain(url),
      },
    };
  });

  const breakingItems = items.filter((i) => i.meta.isBreaking);
  const breakingIds = breakingItems.map((i) => i.id);
  const deepReadIds = items.filter((i) => i.meta.isDeepRead).map((i) => i.id);
  const frontpageIds = items.map((i) => i.id);

  // 保底機制：當 breaking 分區有 >= 1 則項目但公開段落未抽出任何 highlights 時，自動由 breaking 條目產生乾淨摘要補齊
  if (breakingIds.length > 0 && highlights.length === 0) {
    for (const breakingItem of breakingItems) {
      const fallbackLine = formatHnBreakingItemHighlight(breakingItem);
      if (fallbackLine) {
        pushHighlight(fallbackLine);
      }
    }
  }

  const sections = [];
  if (breakingIds.length > 0) {
    sections.push({ id: 'breaking', title: '🚨 重大消息', itemIds: breakingIds });
  }
  if (deepReadIds.length > 0) {
    sections.push({ id: 'deep-read', title: '⭐ Top 5 深讀', itemIds: deepReadIds });
  }
  sections.push({
    id: 'frontpage',
    title: `📋 首頁完整 1–${items.length}`,
    itemIds: frontpageIds,
  });

  return {
    id: 'hn',
    name: 'HN 每日精選',
    shortName: 'HN',
    icon: '📰',
    updatedAt,
    highlights,
    sections,
    items,
  };
}

/**
 * 解析整份 digest 原始文字為公開 JSON 物件
 * @param {string} rawText
 * @param {{ dateOverride?: string }} [options]
 */
export function parseDigestText(rawText, options = {}) {
  const blocks = splitChannelBlocks(rawText);

  if (!blocks.market || !blocks.game || !blocks.hn) {
    const missing = ['market', 'game', 'hn'].filter((k) => !blocks[k]);
    throw new Error(`缺少必要頻道區塊：${missing.join(', ')}`);
  }

  const marketMeta = extractPublicMeta(blocks.market);
  const gameMeta = extractPublicMeta(blocks.game);
  const hnMeta = extractPublicMeta(blocks.hn);
  const date = options.dateOverride || marketMeta.date || gameMeta.date || hnMeta.date;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`無法辨識有效的發布日期（解析結果：「${date}」）。`);
  }

  const market = parseMarketChannel(blocks.market);
  const game = parseGameChannel(blocks.game);
  const hn = parseHnChannel(blocks.hn);

  const digest = {
    date,
    title: `每日雷達｜${date}`,
    channels: {
      market,
      game,
      hn,
    },
  };

  const assembledViolations = findDigestPrivacyViolations(digest);
  if (assembledViolations.length > 0) {
    throw new Error(`組裝後公開日報偵測到禁止敏感資訊：${assembledViolations.join('、')}`);
  }

  return digest;
}

const TIMESTAMP_SORT_KEY_REGEX = /(\d{4})-(\d{2})-(\d{2})[\sT]+(\d{2}):(\d{2})/;

/**
 * 格式化台北時間（Asia/Taipei）為 YYYY-MM-DD HH:MM（Asia/Taipei）
 * @param {Date | string | number} [date]
 * @returns {string}
 */
export function formatTaipeiTimestamp(date = new Date()) {
  const target = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(target.getTime())) {
    throw new Error(`無效的時間值：${date}`);
  }

  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(target);
    const getPart = (type) => parts.find((p) => p.type === type)?.value || '';
    const year = getPart('year').padStart(4, '0');
    const month = getPart('month').padStart(2, '0');
    const day = getPart('day').padStart(2, '0');
    const rawHour = getPart('hour').padStart(2, '0');
    const hour = rawHour === '24' ? '00' : rawHour;
    const minute = getPart('minute').padStart(2, '0');

    if (
      /^\d{4}$/.test(year) &&
      /^\d{2}$/.test(month) &&
      /^\d{2}$/.test(day) &&
      /^\d{2}$/.test(hour) &&
      /^\d{2}$/.test(minute)
    ) {
      return `${year}-${month}-${day} ${hour}:${minute}（Asia/Taipei）`;
    }
  } catch {
    // 退回 UTC+8 計算（台灣無日光節約時間）
  }

  const taipei = new Date(target.getTime() + 8 * 60 * 60 * 1000);
  const iso = taipei.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}（Asia/Taipei）`;
}

/**
 * 擷取時間字串的可排序鍵值（YYYY-MM-DD HH:MM），若無法解析則回傳空字串
 * @param {string} raw
 * @returns {string}
 */
function extractTimestampSortKey(raw) {
  if (typeof raw !== 'string') return '';
  const match = raw.match(TIMESTAMP_SORT_KEY_REGEX);
  if (!match) return '';
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`;
}

/**
 * 移除頂層 publishedAt 欄位，供實質內容冪等比對使用
 * @param {Record<string, any> | null | undefined} digestObj
 */
function stripPublishedAt(digestObj) {
  if (!digestObj || typeof digestObj !== 'object') return null;
  const { publishedAt: _ignored, ...rest } = digestObj;
  return rest;
}

/**
 * 依據既有檔案內容決定最終要寫入的 digest（含冪等 publishedAt 處理）：
 * - 若既有檔存在且去除 publishedAt 後與新資料完全相同：保留既有檔的 publishedAt（不刷新時間戳）
 * - 若為新檔或實質內容有變更：寫入新的 formatTaipeiTimestamp(now)
 * @param {Record<string, any>} digest
 * @param {string} outPath
 * @param {Date | string | number} [now]
 */
export function applyIdempotentPublishedAt(digest, outPath, now = new Date()) {
  let existingDigest = null;
  if (outPath && fs.existsSync(outPath)) {
    try {
      existingDigest = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    } catch {
      existingDigest = null;
    }
  }

  let resolvedPublishedAt = '';
  if (existingDigest && isDeepStrictEqual(stripPublishedAt(existingDigest), stripPublishedAt(digest))) {
    if (typeof existingDigest.publishedAt === 'string' && existingDigest.publishedAt.trim()) {
      resolvedPublishedAt = existingDigest.publishedAt.trim();
    }
  } else {
    resolvedPublishedAt = formatTaipeiTimestamp(now);
  }

  const output = {
    date: digest.date,
    title: digest.title,
  };
  if (resolvedPublishedAt) {
    output.publishedAt = resolvedPublishedAt;
  }
  output.channels = digest.channels;
  return output;
}

/**
 * 更新 data/index.json（保留全部歷史日期、依日期由新到舊排序並去重）
 * @param {string} dataDir
 */
export function updateArchiveIndex(dataDir) {
  const files = fs
    .readdirSync(dataDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .sort((a, b) => b.localeCompare(a));

  const byDate = new Map();
  for (const filename of files) {
    const fullPath = path.join(dataDir, filename);
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const fileDate = filename.replace(/\.json$/, '');
    const entryDate = parsed.date || fileDate;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) {
      throw new Error(`資料檔 ${filename} 缺少有效的 date 欄位（實際：「${entryDate}」）。`);
    }

    const publishedAt =
      typeof parsed.publishedAt === 'string' && parsed.publishedAt.trim()
        ? parsed.publishedAt.trim()
        : '';

    const entry = {
      date: entryDate,
      title: parsed.title || `每日雷達｜${entryDate}`,
      file: `./data/${filename}`,
      counts: {
        market: parsed.channels?.market?.items?.length || 0,
        game: parsed.channels?.game?.items?.length || 0,
        hn: parsed.channels?.hn?.items?.length || 0,
      },
    };
    if (publishedAt) {
      entry.publishedAt = publishedAt;
    }

    if (!byDate.has(entryDate) || fileDate === entryDate) {
      byDate.set(entryDate, entry);
    }
  }

  const dates = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));

  let latestPublishedAt = '';
  let latestPublishedSortKey = '';
  for (const entry of dates) {
    if (!entry.publishedAt) continue;
    const sortKey = extractTimestampSortKey(entry.publishedAt) || entry.publishedAt;
    if (!latestPublishedAt || sortKey > latestPublishedSortKey) {
      latestPublishedAt = entry.publishedAt;
      latestPublishedSortKey = sortKey;
    }
  }

  const indexPayload = {
    latest: dates[0]?.date || null,
  };
  if (latestPublishedAt) {
    indexPayload.publishedAt = latestPublishedAt;
  }
  indexPayload.dates = dates;

  const indexJson = `${JSON.stringify(indexPayload, null, 2)}\n`;
  const violations = findPrivacyViolations(indexJson, { channel: 'market' });
  if (violations.length > 0) {
    throw new Error(`data/index.json 隱私檢查失敗：${violations.join('、')}`);
  }

  fs.writeFileSync(path.join(dataDir, 'index.json'), indexJson, 'utf8');
  return indexPayload;
}

/**
 * 解析命令列參數
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  let inputPath = '';
  let dateOverride = '';
  let dataDir = DATA_DIR;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--input') {
      inputPath = argv[++i] || '';
      if (!inputPath) throw new Error('參數 --input 缺少路徑值。');
    } else if (arg.startsWith('--input=')) {
      inputPath = arg.slice('--input='.length);
      if (!inputPath) throw new Error('參數 --input 缺少路徑值。');
    } else if (arg === '--date') {
      dateOverride = argv[++i] || '';
      if (!dateOverride) throw new Error('參數 --date 缺少日期值（YYYY-MM-DD）。');
    } else if (arg.startsWith('--date=')) {
      dateOverride = arg.slice('--date='.length);
      if (!dateOverride) throw new Error('參數 --date 缺少日期值（YYYY-MM-DD）。');
    } else if (arg === '--data-dir') {
      const val = argv[++i] || '';
      if (!val) throw new Error('參數 --data-dir 缺少目錄路徑。');
      dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) throw new Error('參數 --data-dir 缺少目錄路徑。');
      dataDir = path.resolve(val);
    } else if (arg.startsWith('-')) {
      throw new Error(`不支援的參數：${arg}`);
    } else if (!inputPath) {
      inputPath = arg;
    } else {
      throw new Error(`多餘的位置參數：${arg}`);
    }
  }

  return {
    inputPath: inputPath ? path.resolve(inputPath) : DEFAULT_INPUT_PATH,
    dateOverride,
    dataDir,
  };
}

function main() {
  const { inputPath, dateOverride, dataDir } = parseCliArgs(process.argv.slice(2));

  if (dateOverride && !/^\d{4}-\d{2}-\d{2}$/.test(dateOverride)) {
    console.error(`❌ 無效的 --date 格式（需為 YYYY-MM-DD）：${dateOverride}`);
    process.exit(1);
  }

  if (!fs.existsSync(inputPath)) {
    console.error(`❌ 找不到輸入檔案：${inputPath}`);
    process.exit(1);
  }

  const rawText = fs.readFileSync(inputPath, 'utf8');
  const parsedDigest = parseDigestText(rawText, { dateOverride: dateOverride || undefined });
  const outPath = path.join(dataDir, `${parsedDigest.date}.json`);
  const digest = applyIdempotentPublishedAt(parsedDigest, outPath);
  const serialized = `${JSON.stringify(digest, null, 2)}\n`;

  // 寫檔前強制執行嚴格隱私驗證（分頻道＋全檔掃描）
  const violations = findDigestPrivacyViolations(digest, serialized);
  if (violations.length > 0) {
    console.error(`❌ 隱私淨化檢查失敗，已中止輸出！命中項目：${violations.join('、')}`);
    process.exit(1);
  }

  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(outPath, serialized, 'utf8');
  const indexData = updateArchiveIndex(dataDir);

  const displayOutPath = outPath.startsWith(REPO_ROOT) ? path.relative(REPO_ROOT, outPath) : outPath;
  const indexOutPath = path.join(dataDir, 'index.json');
  const displayIndexPath = indexOutPath.startsWith(REPO_ROOT)
    ? path.relative(REPO_ROOT, indexOutPath)
    : indexOutPath;

  console.log(`✅ 成功產生公開日報：${displayOutPath}`);
  console.log(
    `   📊 條目數：市場 ${digest.channels.market.items.length} 則｜遊戲 ${digest.channels.game.items.length} 則｜HN ${digest.channels.hn.items.length} 則`
  );
  console.log(
    `✅ 已更新索引：${displayIndexPath}（共 ${indexData.dates.length} 天，最新：${indexData.latest}）`
  );
  console.log('🔒 隱私淨化檢查通過：0 筆個人或敏感資訊殘留。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
