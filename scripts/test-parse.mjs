#!/usr/bin/env node
/**
 * 每日雷達（Daily Radar）資料結構與隱私合規驗證腳本
 *
 * 使用方式：
 *   node scripts/test-parse.mjs [--data-dir <path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORBIDDEN_TOKENS,
  GLOBAL_FORBIDDEN_TOKENS,
  MARKET_ONLY_FORBIDDEN_TOKENS,
  PUBLIC_ITEM_TEXT_FIELDS,
  NO_UPDATE_PLACEHOLDER_REGEX,
  isNoUpdatePlaceholder,
  loadPrivateForbiddenTokens,
  findPrivacyViolations,
  findDigestPrivacyViolations,
} from './parse-digests.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(REPO_ROOT, 'data');

const failures = [];

function parseCliArgs(argv) {
  let dataDir = DEFAULT_DATA_DIR;
  let customDataDir = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      const val = argv[++i];
      if (!val) {
        console.error('❌ 參數 --data-dir 缺少目錄路徑');
        process.exit(1);
      }
      dataDir = path.resolve(val);
      customDataDir = true;
    } else if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) {
        console.error('❌ 參數 --data-dir 缺少目錄路徑');
        process.exit(1);
      }
      dataDir = path.resolve(val);
      customDataDir = true;
    } else {
      console.error(`❌ 不支援的參數：${arg}`);
      process.exit(1);
    }
  }

  return { dataDir, customDataDir };
}

function assert(condition, message) {
  if (!condition) {
    failures.push(message);
  }
}

const FORBIDDEN_HIGHLIGHT_PREFIX_RE = /^(?:HN(?:\s*討論)?|討論(?:連結)?|補讀|來源|原文(?:連結)?)\s*[:：]/i;
const FORBIDDEN_HIGHLIGHT_NUMBERING_RE = /^(?:[•・\-]\s*|\d+[\.、\)]\s*|#\d+\s*)/;
const FORBIDDEN_HIGHLIGHT_URL_RE = /https?:\/\//i;
const FORBIDDEN_MARKDOWN_LINK_RE = /!?\[[^\]\n]+\]\(\s*(?:<\s*)?https?:\/\//i;
const FORBIDDEN_ANGLE_URL_RE = /<\s*https?:\/\//i;
const FORBIDDEN_INLINE_LABELED_URL_RE =
  /(?:HN\s+討論(?:連結)?|[^\s:：｜|]{1,18})\s*[:：]\s*(?:<\s*)?https?:\/\//i;
const FORBIDDEN_HN_META_RESIDUE_RE =
  /(?:[｜|].*\b(?:Points?|Comments?)\b|\b\d+\s*(?:Points?|Comments?)(?:[。\.；;｜|\s]|$)|\b(?:Points?|Comments?)\s*[:：]?\s*\d+(?:[。\.；;｜|\s]|$)|^[｜|]|[｜|]$)/i;
const PUBLISHED_AT_RE = /(\d{4})-(\d{2})-(\d{2})[\sT]+(\d{2}):(\d{2})/;

function assertNoInlineUrlResidue(value, label) {
  if (!value) return;
  const text = String(value);
  assert(
    !FORBIDDEN_MARKDOWN_LINK_RE.test(text) &&
      !FORBIDDEN_ANGLE_URL_RE.test(text) &&
      !FORBIDDEN_INLINE_LABELED_URL_RE.test(text) &&
      !FORBIDDEN_HIGHLIGHT_URL_RE.test(text),
    `${label} 殘留內嵌網址、角括號網址或 Markdown 連結：${text}`
  );
}

function validatePublishedAt(value, context) {
  assert(
    typeof value === 'string' && value.trim().length > 0,
    `${context}.publishedAt 必須為非空字串`
  );
  if (typeof value !== 'string' || !value.trim()) return;
  const trimmed = value.trim();
  const match = trimmed.match(PUBLISHED_AT_RE);
  assert(Boolean(match), `${context}.publishedAt 格式無效（需含 YYYY-MM-DD HH:MM）：${trimmed}`);
  if (match) {
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    assert(
      month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59,
      `${context}.publishedAt 日期時間數值超出合法範圍：${trimmed}`
    );
  }
  assert(!FORBIDDEN_HIGHLIGHT_URL_RE.test(trimmed), `${context}.publishedAt 不可包含網址：${trimmed}`);
  const violations = findPrivacyViolations(trimmed, { channel: 'market' });
  assert(
    violations.length === 0,
    `${context}.publishedAt 觸發隱私違規（${violations.join('、')}）：${trimmed}`
  );
}

function validateHighlights(highlights, context) {
  if (!Array.isArray(highlights)) return;
  for (let i = 0; i < highlights.length; i += 1) {
    const raw = highlights[i];
    const line = String(raw || '').trim();
    const label = `${context}.highlights[${i}]`;
    assert(line.length > 0, `${label} 不可為空白字串`);
    if (!line) continue;
    assertNoInlineUrlResidue(line, label);
    assert(!FORBIDDEN_HIGHLIGHT_PREFIX_RE.test(line), `${label} 殘留禁止前綴（HN／討論／補讀／來源／原文）：${line}`);
    assert(!FORBIDDEN_HIGHLIGHT_NUMBERING_RE.test(line), `${label} 殘留行首項目符號或重複編號：${line}`);
    assert(!NO_UPDATE_PLACEHOLDER_REGEX.test(line), `${label} 殘留無實質內容占位句：${line}`);
  }
}

function validateUrl(url, context) {
  if (!url) return;
  try {
    const parsed = new URL(url);
    assert(
      parsed.protocol === 'http:' || parsed.protocol === 'https:',
      `${context} 包含非 http(s) 連結：${url}`
    );
  } catch {
    failures.push(`${context} 包含無效連結：${url}`);
  }
}

function main() {
  const { dataDir, customDataDir } = parseCliArgs(process.argv.slice(2));
  const isDefaultDataDir =
    process.platform === 'win32'
      ? path.resolve(dataDir).toLowerCase() === path.resolve(DEFAULT_DATA_DIR).toLowerCase()
      : path.resolve(dataDir) === path.resolve(DEFAULT_DATA_DIR);

  console.log(`🔍 開始驗證每日雷達資料與隱私淨化結果（目標目錄：${dataDir}）...\n`);

  assert(fs.existsSync(dataDir), `找不到資料目錄：${dataDir}`);
  const indexPath = path.join(dataDir, 'index.json');
  assert(fs.existsSync(indexPath), `找不到 index.json：${indexPath}`);

  if (failures.length > 0) {
    reportAndExit();
  }

  let indexData;
  try {
    const rawIndex = fs.readFileSync(indexPath, 'utf8');
    indexData = JSON.parse(rawIndex);
  } catch (err) {
    failures.push(`index.json JSON 語法錯誤：${err.message}`);
    reportAndExit();
  }

  assert(typeof indexData.latest === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(indexData.latest), 'index.json 缺少有效的 latest 日期');
  if (indexData.publishedAt !== undefined) {
    validatePublishedAt(indexData.publishedAt, 'index.json');
  }
  assert(Array.isArray(indexData.dates) && indexData.dates.length > 0, 'index.json dates 必須為非空陣列');
  if (Array.isArray(indexData.dates) && indexData.dates.length > 0) {
    assert(
      indexData.latest === indexData.dates[0].date,
      `index.json latest (${indexData.latest}) 與最新日期 (${indexData.dates[0].date}) 不符`
    );
  }

  // 驗證排序為嚴格由新到舊（同時檢查無重複日期）
  for (let i = 1; i < indexData.dates.length; i++) {
    assert(
      indexData.dates[i - 1].date > indexData.dates[i].date,
      `index.json 日期排序非嚴格由新到舊或出現重複：${indexData.dates[i - 1].date} -> ${indexData.dates[i].date}`
    );
  }

  const checkedDates = new Map();

  for (const entry of indexData.dates) {
    assert(/^\d{4}-\d{2}-\d{2}$/.test(entry.date), `無效的日期項目：${entry.date}`);
    assert(!checkedDates.has(entry.date), `index.json 出現重複日期：${entry.date}`);
    const dayFilePath = path.join(dataDir, `${entry.date}.json`);
    assert(fs.existsSync(dayFilePath), `找不到索引列出的資料檔：${entry.date}.json`);
    if (!fs.existsSync(dayFilePath)) continue;

    let dayData;
    try {
      dayData = JSON.parse(fs.readFileSync(dayFilePath, 'utf8'));
    } catch (err) {
      failures.push(`${entry.date}.json JSON 語法錯誤：${err.message}`);
      continue;
    }

    assert(dayData.date === entry.date, `${entry.date}.json 的 date 欄位不符`);
    assert(typeof dayData.title === 'string' && dayData.title.length > 0, `${entry.date}.json 缺少 title`);
    if (entry.publishedAt !== undefined) {
      validatePublishedAt(entry.publishedAt, `index.json.dates[${entry.date}]`);
    }
    if (dayData.publishedAt !== undefined) {
      validatePublishedAt(dayData.publishedAt, `${entry.date}.json`);
      assert(
        entry.publishedAt === dayData.publishedAt,
        `index.json.dates[${entry.date}].publishedAt (${entry.publishedAt}) 與 ${entry.date}.json (${dayData.publishedAt}) 不符`
      );
    }
    assert(dayData.channels && typeof dayData.channels === 'object', `${entry.date}.json 缺少 channels`);

    const requiredChannels = ['market', 'game', 'hn'];
    const counts = {};

    for (const chKey of requiredChannels) {
      const ch = dayData.channels?.[chKey];
      assert(Boolean(ch), `${entry.date}.json 缺少頻道 ${chKey}`);
      if (!ch) continue;

      assert(typeof ch.name === 'string' && ch.name.length > 0, `${entry.date}.${chKey} 缺少 name`);
      assert(typeof ch.icon === 'string' && ch.icon.length > 0, `${entry.date}.${chKey} 缺少 icon`);
      assert(typeof ch.updatedAt === 'string' && ch.updatedAt.length > 0, `${entry.date}.${chKey} 缺少 updatedAt`);
      assert(Array.isArray(ch.items) && ch.items.length > 0, `${entry.date}.${chKey} items 不可為空`);
      validateHighlights(ch.highlights, `${entry.date}.${chKey}`);
      if (chKey === 'hn') {
        const breakingSection = Array.isArray(ch.sections)
          ? ch.sections.find((sec) => sec && sec.id === 'breaking')
          : null;
        const breakingCount = Array.isArray(breakingSection?.itemIds)
          ? breakingSection.itemIds.length
          : 0;
        if (breakingCount > 0) {
          assert(
            Array.isArray(ch.highlights) && ch.highlights.length >= 1,
            `${entry.date}.hn 有 ${breakingCount} 則 breaking 重大消息，但 highlights 不可為空`
          );
        }
      }
      if (ch.upcomingNote !== undefined) {
        assert(
          typeof ch.upcomingNote === 'string' && ch.upcomingNote.trim().length > 0,
          `${entry.date}.${chKey}.upcomingNote 必須為非空字串`
        );
        assertNoInlineUrlResidue(ch.upcomingNote, `${entry.date}.${chKey}.upcomingNote`);
      }

      counts[chKey] = ch.items.length;

      for (const item of ch.items) {
        assert(typeof item.title === 'string' && item.title.length > 0, `${entry.date}.${chKey} 有項目缺少 title`);
        assert(typeof item.summary === 'string' && item.summary.length > 0, `${entry.date}.${chKey} (${item.title}) 缺少 summary`);
        validateUrl(item.url, `${entry.date}.${chKey} (${item.title})`);
        if (item.hnUrl) {
          validateUrl(item.hnUrl, `${entry.date}.${chKey} HN 討論 (${item.title})`);
        }
      }
    }

    checkedDates.set(entry.date, dayData);

    // 驗證 2026-12-22 樣本的精確條目數與重點欄位
    if (entry.date === '2026-12-22') {
      assert(counts.market === 10, `2026-12-22 市場頻道預期 10 則（9 則 [DISCORD] + 1 則未來 24 小時公開事件），實際 ${counts.market} 則`);
      assert(counts.game === 9, `2026-12-22 遊戲頻道預期 9 則（8 則 [DISCORD] + 1 則值得玩的 1 款），實際 ${counts.game} 則`);
      assert(counts.hn === 30, `2026-12-22 HN 頻道預期 30 則，實際 ${counts.hn} 則`);

      const hnItems = dayData.channels.hn.items;
      const deepReads = hnItems.filter((i) => i.meta?.isDeepRead);
      const breaking = hnItems.filter((i) => i.meta?.isBreaking);
      const withHnUrl = hnItems.filter((i) => Boolean(i.hnUrl));
      const categories = new Set(hnItems.map((i) => i.category).filter(Boolean));

      assert(deepReads.length === 5, `2026-12-22 HN 深讀預期 5 則，實際 ${deepReads.length} 則`);
      assert(breaking.length === 3, `2026-12-22 HN 重大消息預期 3 則，實際 ${breaking.length} 則`);
      assert(withHnUrl.length === 30, `2026-12-22 HN 討論連結預期 30 則，實際 ${withHnUrl.length} 則`);
      assert(categories.size >= 5, `2026-12-22 HN 分類數預期至少 5 種，實際 ${categories.size} 種`);
    }
  }

  if (isDefaultDataDir || !customDataDir) {
    assert(checkedDates.has('2026-12-22'), '索引中缺少 2026-12-22 資料');
  }

  // 針對最新日期（indexData.latest）驗證三頻道公開文字欄位潔淨度（與 parse-digests.mjs 單一真相源同步）與 HN 分類／欄位完整度
  const latestDay = checkedDates.get(indexData.latest);
  if (latestDay?.channels?.market?.items) {
    for (const item of latestDay.channels.market.items) {
      for (const field of PUBLIC_ITEM_TEXT_FIELDS) {
        assertNoInlineUrlResidue(item[field], `${indexData.latest}.market (${item.id}) ${field}`);
      }
    }
  }
  if (latestDay?.channels?.game) {
    const latestGame = latestDay.channels.game;
    const hasSubstantiveGameItem = (latestGame.items || []).some(
      (item) => !isNoUpdatePlaceholder(item.title) && !isNoUpdatePlaceholder(item.summary)
    );
    if (hasSubstantiveGameItem) {
      assert(
        Array.isArray(latestGame.highlights) && latestGame.highlights.length >= 1,
        `${indexData.latest} 遊戲頻道缺少 highlights`
      );
    }
    for (const item of latestGame.items || []) {
      for (const field of PUBLIC_ITEM_TEXT_FIELDS) {
        assertNoInlineUrlResidue(item[field], `${indexData.latest}.game (${item.id}) ${field}`);
      }
    }
  }
  if (latestDay?.channels?.hn?.items) {
    const latestDate = indexData.latest;
    const latestHnItems = latestDay.channels.hn.items;
    // 容忍首頁少數正常缺值貼文（如 YC 徵才文／Ask HN 無 points 或 comments），同時硬擋大面積解析失效（如 0/30）
    const minPopulated = Math.ceil(latestHnItems.length * 0.8);
    const latestCategories = new Set(latestHnItems.map((i) => i.category).filter(Boolean));
    const nonOtherCategories = [...latestCategories].filter((c) => c !== '其他' && c !== '網路及其他');
    const withOriginalTitle = latestHnItems.filter((i) => Boolean(i.originalTitle)).length;
    const withPoints = latestHnItems.filter((i) => typeof i.points === 'number').length;
    const withComments = latestHnItems.filter((i) => typeof i.comments === 'number').length;
    const withHnUrl = latestHnItems.filter((i) => Boolean(i.hnUrl)).length;

    assert(
      !latestCategories.has('網路') && !latestCategories.has('其他'),
      `${latestDate} HN 出現未正規化分類（應統一正規化為「網路及其他」）：${[...latestCategories].join('、')}`
    );
    assert(
      latestCategories.size >= 3 && nonOtherCategories.length >= 2,
      `${latestDate} HN 分類異常（共 ${latestCategories.size} 種：${[...latestCategories].join('、')}），不可全數退化為單一通用分類`
    );
    assert(
      withOriginalTitle >= minPopulated,
      `${latestDate} HN originalTitle 完整度不足：${withOriginalTitle}/${latestHnItems.length}（最低門檻 ${minPopulated}）`
    );
    assert(
      withPoints >= minPopulated,
      `${latestDate} HN points 完整度不足：${withPoints}/${latestHnItems.length}（最低門檻 ${minPopulated}）`
    );
    assert(
      withComments >= minPopulated,
      `${latestDate} HN comments 完整度不足：${withComments}/${latestHnItems.length}（最低門檻 ${minPopulated}）`
    );
    assert(
      withHnUrl >= minPopulated,
      `${latestDate} HN hnUrl 完整度不足：${withHnUrl}/${latestHnItems.length}（最低門檻 ${minPopulated}）`
    );

    for (let i = 0; i < (latestDay.channels.hn.highlights || []).length; i += 1) {
      const hl = latestDay.channels.hn.highlights[i];
      assert(
        !FORBIDDEN_HN_META_RESIDUE_RE.test(hl || ''),
        `${latestDate}.hn.highlights[${i}] 殘留未解析之分隔符或 Points/Comments 資訊：${hl}`
      );
    }

    for (const item of latestHnItems) {
      for (const field of PUBLIC_ITEM_TEXT_FIELDS) {
        assertNoInlineUrlResidue(item[field], `${latestDate}.hn (${item.id}) ${field}`);
      }
      assert(
        !FORBIDDEN_HN_META_RESIDUE_RE.test(item.summary || ''),
        `${latestDate}.hn (${item.id}) summary 殘留未解析之分隔符或 Points/Comments 資訊：${item.summary}`
      );
      if (item.meta?.isDeepRead) {
        assert(
          typeof item.deepSummary === 'string' && item.deepSummary.length > 0,
          `${latestDate}.hn (${item.id}) 深讀項目缺少 deepSummary`
        );
        assert(
          item.deepSummary !== item.summary,
          `${latestDate}.hn (${item.id}) 深讀項目 deepSummary 與 summary 重複`
        );
        assert(
          !FORBIDDEN_HN_META_RESIDUE_RE.test(item.deepSummary),
          `${latestDate}.hn (${item.id}) deepSummary 殘留未解析之分隔符或 Points/Comments 資訊：${item.deepSummary}`
        );
        assert(
          typeof item.points === 'number',
          `${latestDate}.hn (${item.id}) 深讀項目缺少 points`
        );
      }
    }
  }

  // 嚴格掃描目錄內所有 *.json 檔案，確保零個禁止關鍵字、本機私有詞與 email 殘留（與 parse-digests.mjs 共用單一真相源）
  const allJsonFiles = fs.readdirSync(dataDir).filter((name) => name.endsWith('.json')).sort();
  let scannedFiles = 0;

  for (const filename of allJsonFiles) {
    const content = fs.readFileSync(path.join(dataDir, filename), 'utf8');
    scannedFiles += 1;

    let violations = [];
    if (/^\d{4}-\d{2}-\d{2}\.json$/.test(filename)) {
      const dateStr = filename.replace(/\.json$/, '');
      assert(checkedDates.has(dateStr), `資料檔 ${filename} 未被收錄於 index.json`);
      const parsedDay = checkedDates.get(dateStr) || null;
      violations = findDigestPrivacyViolations(parsedDay, content);
    } else {
      violations = findPrivacyViolations(content, { channel: 'market' });
    }

    if (violations.length > 0) {
      failures.push(`隱私違規（${filename}）：${violations.join('、')}`);
    }
  }

  if (failures.length > 0) {
    reportAndExit();
  }

  const summaryDate = checkedDates.has('2026-12-22') ? '2026-12-22' : indexData.latest;
  const sample = checkedDates.get(summaryDate);
  const hnCategories = [...new Set(sample.channels.hn.items.map((i) => i.category))];

  console.log('✅ JSON 語法與結構驗證通過');
  console.log(`✅ 已檢查 ${allJsonFiles.length} 個資料檔案（${allJsonFiles.join(', ')}）`);
  console.log(
    `✅ ${summaryDate} 頻道條目驗證通過：市場 ${sample.channels.market.items.length} 則｜遊戲 ${sample.channels.game.items.length} 則｜HN ${sample.channels.hn.items.length} 則（含 ${sample.channels.hn.items.filter((i) => i.meta?.isBreaking).length} 則重大消息、${sample.channels.hn.items.filter((i) => i.meta?.isDeepRead).length} 則深讀、${hnCategories.length} 種分類）`
  );
  const privateTokenCount = loadPrivateForbiddenTokens().length;
  console.log(
    `✅ 嚴格隱私淨化驗證通過：已掃描 ${scannedFiles} 個檔案、比對 ${FORBIDDEN_TOKENS.length} 組公開禁詞（${GLOBAL_FORBIDDEN_TOKENS.length} 組全域＋${MARKET_ONLY_FORBIDDEN_TOKENS.length} 組市場嚴格＋投資／帳本匯率脈絡規則）${privateTokenCount > 0 ? `＋${privateTokenCount} 組本機私有禁詞` : ''}與 email／持股分布規則，結果 0 筆外洩。`
  );
}

function reportAndExit() {
  console.error('❌ 驗證失敗，發現以下問題：');
  for (const msg of failures) {
    console.error(`   - ${msg}`);
  }
  process.exit(1);
}

main();
