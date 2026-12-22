#!/usr/bin/env node
/**
 * 每日雷達（Daily Radar）資料結構與隱私合規驗證腳本
 *
 * 使用方式：
 *   node scripts/test-parse.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORBIDDEN_TOKENS, findPrivacyViolations } from './parse-digests.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(REPO_ROOT, 'data');

const failures = [];

function assert(condition, message) {
  if (!condition) {
    failures.push(message);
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
  console.log('🔍 開始驗證每日雷達資料與隱私淨化結果...\n');

  assert(fs.existsSync(DATA_DIR), '找不到 data/ 目錄');
  const indexPath = path.join(DATA_DIR, 'index.json');
  assert(fs.existsSync(indexPath), '找不到 data/index.json');

  if (failures.length > 0) {
    reportAndExit();
  }

  let indexData;
  try {
    const rawIndex = fs.readFileSync(indexPath, 'utf8');
    indexData = JSON.parse(rawIndex);
  } catch (err) {
    failures.push(`data/index.json JSON 語法錯誤：${err.message}`);
    reportAndExit();
  }

  assert(typeof indexData.latest === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(indexData.latest), 'index.json 缺少有效的 latest 日期');
  assert(Array.isArray(indexData.dates) && indexData.dates.length > 0, 'index.json dates 必須為非空陣列');

  // 驗證排序為由新到舊
  for (let i = 1; i < indexData.dates.length; i++) {
    assert(
      indexData.dates[i - 1].date >= indexData.dates[i].date,
      `index.json 日期排序非由新到舊：${indexData.dates[i - 1].date} -> ${indexData.dates[i].date}`
    );
  }

  const checkedDates = new Map();

  for (const entry of indexData.dates) {
    assert(/^\d{4}-\d{2}-\d{2}$/.test(entry.date), `無效的日期項目：${entry.date}`);
    const dayFilePath = path.join(DATA_DIR, `${entry.date}.json`);
    assert(fs.existsSync(dayFilePath), `找不到索引列出的資料檔：data/${entry.date}.json`);
    if (!fs.existsSync(dayFilePath)) continue;

    let dayData;
    try {
      dayData = JSON.parse(fs.readFileSync(dayFilePath, 'utf8'));
    } catch (err) {
      failures.push(`data/${entry.date}.json JSON 語法錯誤：${err.message}`);
      continue;
    }

    assert(dayData.date === entry.date, `data/${entry.date}.json 的 date 欄位不符`);
    assert(typeof dayData.title === 'string' && dayData.title.length > 0, `data/${entry.date}.json 缺少 title`);
    assert(dayData.channels && typeof dayData.channels === 'object', `data/${entry.date}.json 缺少 channels`);

    const requiredChannels = ['market', 'game', 'hn'];
    const counts = {};

    for (const chKey of requiredChannels) {
      const ch = dayData.channels?.[chKey];
      assert(Boolean(ch), `data/${entry.date}.json 缺少頻道 ${chKey}`);
      if (!ch) continue;

      assert(typeof ch.name === 'string' && ch.name.length > 0, `${entry.date}.${chKey} 缺少 name`);
      assert(typeof ch.icon === 'string' && ch.icon.length > 0, `${entry.date}.${chKey} 缺少 icon`);
      assert(typeof ch.updatedAt === 'string' && ch.updatedAt.length > 0, `${entry.date}.${chKey} 缺少 updatedAt`);
      assert(Array.isArray(ch.items) && ch.items.length > 0, `${entry.date}.${chKey} items 不可為空`);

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

  assert(checkedDates.has('2026-12-22'), '索引中缺少 2026-12-22 資料');

  // 嚴格掃描 data/*.json 內所有檔案，確保零個禁止關鍵字與 email 殘留
  const allJsonFiles = fs.readdirSync(DATA_DIR).filter((name) => name.endsWith('.json'));
  let scannedFiles = 0;

  for (const filename of allJsonFiles) {
    const content = fs.readFileSync(path.join(DATA_DIR, filename), 'utf8');
    scannedFiles += 1;
    const violations = findPrivacyViolations(content);
    if (violations.length > 0) {
      failures.push(`隱私違規（data/${filename}）：${violations.join('、')}`);
    }
  }

  if (failures.length > 0) {
    reportAndExit();
  }

  const sample = checkedDates.get('2026-12-22');
  const hnCategories = [...new Set(sample.channels.hn.items.map((i) => i.category))];

  console.log('✅ JSON 語法與結構驗證通過');
  console.log(`✅ 已檢查 ${allJsonFiles.length} 個資料檔案（${allJsonFiles.join(', ')}）`);
  console.log(
    `✅ 2026-12-22 頻道條目驗證通過：市場 ${sample.channels.market.items.length} 則｜遊戲 ${sample.channels.game.items.length} 則｜HN ${sample.channels.hn.items.length} 則（含 3 則重大消息、5 則深讀、${hnCategories.length} 種分類）`
  );
  console.log(
    `✅ 嚴格隱私淨化驗證通過：已掃描 ${scannedFiles} 個檔案、比對 ${FORBIDDEN_TOKENS.length} 組禁止關鍵字與 email 格式，結果 0 筆外洩。`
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
