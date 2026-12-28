#!/usr/bin/env node
/**
 * 每日雷達（Daily Radar）自動化每日更新管線（零外部相依 ESM）
 *
 * 使用方式：
 *   # Dry-run（僅解析、淨化與硬性隱私驗證，不提交與不推送）
 *   node scripts/update-daily.mjs --input <path> [--date YYYY-MM-DD] [--data-dir <path>]
 *
 *   # 正式更新並推送至 main，等待 GitHub Pages 部署完成並驗證線上 JSON
 *   node scripts/update-daily.mjs --input <path> [--date YYYY-MM-DD] --push
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { updateArchiveIndex } from './parse-digests.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(REPO_ROOT, 'data');
const PARSE_SCRIPT = path.join(__dirname, 'parse-digests.mjs');
const TEST_SCRIPT = path.join(__dirname, 'test-parse.mjs');

const DEFAULT_KEEP_DAYS = 30;
const GITHUB_REPO = 'jjjj0458/daily-radar-pwa';
const LIVE_BASE_URL = 'https://jjjj0458.github.io/daily-radar-pwa';
const PAGES_POLL_TIMEOUT_MS = 90_000;
const PAGES_POLL_INTERVAL_MS = 5_000;
const LIVE_FETCH_RETRIES = 4;
const LIVE_FETCH_RETRY_DELAY_MS = 3_000;

function printUsage() {
  console.log(`用法：
  node scripts/update-daily.mjs --input <path> [--date YYYY-MM-DD] [--data-dir <path>] [--keep-days 30] [--push]

參數說明：
  --input <path>      必填。原始日報文字檔路徑（包含 ===MARKET=== / ===GAME=== / ===HN===）。
  --date <YYYY-MM-DD> 選填。指定輸出日期；預設取日報內日期，若無法判讀則取 Asia/Taipei 今日。
  --data-dir <path>   選填。資料輸出目錄，預設為 ./data（隔離測試用）。
  --keep-days <N>     選填。歷史日報滾動保留天數上限（正整數，預設 ${DEFAULT_KEEP_DAYS}）。
  --push              選填。啟用提交、推送至 main、等待 GitHub Pages 建置與線上 JSON 驗證（預設 false）。
  -h, --help          顯示說明。`);
}

function parseCliArgs(argv) {
  let inputPath = '';
  let dateArg = '';
  let dataDir = DEFAULT_DATA_DIR;
  let keepDays = DEFAULT_KEEP_DAYS;
  let push = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--push') {
      push = true;
    } else if (arg === '--input') {
      inputPath = argv[++i] || '';
      if (!inputPath) throw new Error('參數 --input 缺少路徑值。');
    } else if (arg.startsWith('--input=')) {
      inputPath = arg.slice('--input='.length);
      if (!inputPath) throw new Error('參數 --input 缺少路徑值。');
    } else if (arg === '--date') {
      dateArg = argv[++i] || '';
      if (!dateArg) throw new Error('參數 --date 缺少日期值（YYYY-MM-DD）。');
    } else if (arg.startsWith('--date=')) {
      dateArg = arg.slice('--date='.length);
      if (!dateArg) throw new Error('參數 --date 缺少日期值（YYYY-MM-DD）。');
    } else if (arg === '--data-dir') {
      const val = argv[++i] || '';
      if (!val) throw new Error('參數 --data-dir 缺少目錄路徑。');
      dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) throw new Error('參數 --data-dir 缺少目錄路徑。');
      dataDir = path.resolve(val);
    } else if (arg === '--keep-days') {
      const rawVal = argv[++i] || '';
      if (!/^\d+$/.test(rawVal) || Number.parseInt(rawVal, 10) < 1) {
        throw new Error(`參數 --keep-days 必須為正整數（實際：${rawVal || '空值'}）。`);
      }
      keepDays = Number.parseInt(rawVal, 10);
    } else if (arg.startsWith('--keep-days=')) {
      const rawVal = arg.slice('--keep-days='.length);
      if (!/^\d+$/.test(rawVal) || Number.parseInt(rawVal, 10) < 1) {
        throw new Error(`參數 --keep-days 必須為正整數（實際：${rawVal || '空值'}）。`);
      }
      keepDays = Number.parseInt(rawVal, 10);
    } else {
      throw new Error(`不支援的參數：${arg}`);
    }
  }

  return {
    inputPath: inputPath ? path.resolve(inputPath) : '',
    dateArg,
    dataDir: path.resolve(dataDir),
    keepDays,
    push,
    help,
  };
}

function isSamePath(a, b) {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (process.platform === 'win32') {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase();
  }
  return resolvedA === resolvedB;
}

function getTaipeiToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function detectDateFromInput(inputPath) {
  const raw = fs.readFileSync(inputPath, 'utf8');
  const match =
    raw.match(/Subject:[^\n]*?(\d{4}-\d{2}-\d{2})/) ||
    raw.match(/資料更新至：(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

/**
 * 組合子行程環境變數：在 Windows 上若 PATH 缺少 Git 或 GitHub CLI 預設路徑，則自動前置補齊
 */
function buildCommandEnv() {
  const env = { ...process.env };
  if (process.platform !== 'win32') {
    return env;
  }

  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const currentPath = env[pathKey] || '';
  const segments = currentPath.split(';').filter(Boolean);
  const lowerSet = new Set(segments.map((s) => s.toLowerCase().replace(/\\+$/, '')));

  const extraDirs = ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\GitHub CLI'];
  const toPrepend = [];

  for (const dir of extraDirs) {
    const normalized = dir.toLowerCase().replace(/\\+$/, '');
    if (!lowerSet.has(normalized) && fs.existsSync(dir)) {
      toPrepend.push(dir);
    }
  }

  if (toPrepend.length > 0) {
    env[pathKey] = [...toPrepend, ...segments].join(';');
  }
  return env;
}

function runCmd(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || buildCommandEnv(),
    encoding: 'utf8',
    windowsHide: true,
  });

  if (result.error) {
    throw new Error(`執行指令失敗（${command} ${args.join(' ')}）：${result.error.message}`);
  }
  return result;
}

/**
 * 遞迴擷取目錄快照（供失敗時完整還原修改檔並移除新增檔）
 */
function captureDirectorySnapshot(dirPath) {
  const existed = fs.existsSync(dirPath);
  const files = new Map();
  const dirs = new Set();

  if (!existed) {
    return { existed: false, files, dirs };
  }

  function walk(currentAbs, relPrefix) {
    for (const entry of fs.readdirSync(currentAbs, { withFileTypes: true })) {
      const relPath = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
      const absPath = path.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        dirs.add(relPath);
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        files.set(relPath, fs.readFileSync(absPath));
      }
    }
  }

  walk(dirPath, '');
  return { existed: true, files, dirs };
}

/**
 * 將目標目錄完整回滾至快照狀態
 */
function restoreDirectorySnapshot(dirPath, snapshot) {
  if (!snapshot.existed) {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
    return;
  }

  fs.mkdirSync(dirPath, { recursive: true });

  // 1. 移除本次執行新增的檔案與空目錄
  function removeExtras(currentAbs, relPrefix) {
    if (!fs.existsSync(currentAbs)) return;
    for (const entry of fs.readdirSync(currentAbs, { withFileTypes: true })) {
      const relPath = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
      const absPath = path.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        removeExtras(absPath, relPath);
        if (!snapshot.dirs.has(relPath) && fs.existsSync(absPath)) {
          fs.rmSync(absPath, { recursive: true, force: true });
        }
      } else if (!snapshot.files.has(relPath)) {
        fs.unlinkSync(absPath);
      }
    }
  }

  removeExtras(dirPath, '');

  // 2. 還原原有目錄與檔案內容（位元組級比對）
  for (const relDir of snapshot.dirs) {
    fs.mkdirSync(path.join(dirPath, relDir), { recursive: true });
  }

  for (const [relPath, originalBytes] of snapshot.files.entries()) {
    const absPath = path.join(dirPath, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    let needWrite = true;
    if (fs.existsSync(absPath)) {
      const currentBytes = fs.readFileSync(absPath);
      if (currentBytes.equals(originalBytes)) {
        needWrite = false;
      }
    }
    if (needWrite) {
      fs.writeFileSync(absPath, originalBytes);
    }
  }
}

function hasSnapshotChanged(before, after) {
  if (before.existed !== after.existed) return true;
  if (before.files.size !== after.files.size) return true;
  for (const [relPath, beforeBuf] of before.files.entries()) {
    const afterBuf = after.files.get(relPath);
    if (!afterBuf || !beforeBuf.equals(afterBuf)) {
      return true;
    }
  }
  return false;
}

/**
 * 執行滾動天數保留策略：僅保留最新 keepDays 天之 YYYY-MM-DD.json 並重建 index.json
 * @param {string} dataDir
 * @param {number} keepDays
 * @returns {string[]} 被移除的舊日期清單（YYYY-MM-DD）
 */
function enforceRollingRetention(dataDir, keepDays) {
  const dayFiles = fs
    .readdirSync(dataDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .sort((a, b) => b.localeCompare(a));

  if (dayFiles.length <= keepDays) {
    return [];
  }

  const toPrune = dayFiles.slice(keepDays);
  const prunedDates = [];

  for (const filename of toPrune) {
    fs.unlinkSync(path.join(dataDir, filename));
    prunedDates.push(filename.replace(/\.json$/, ''));
  }

  updateArchiveIndex(dataDir);
  return prunedDates;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractDigestCounts(digest) {
  return {
    market: digest?.channels?.market?.items?.length || 0,
    game: digest?.channels?.game?.items?.length || 0,
    hn: digest?.channels?.hn?.items?.length || 0,
  };
}

/**
 * 單次探測線上 data/<date>.json 是否已回傳 HTTP 200 且與預期內容一致
 * @param {string} targetDate
 * @param {{ expectedDigest?: Record<string, any> | null, fetchImpl?: typeof fetch, liveBaseUrl?: string }} [options]
 */
export async function probeLiveJson(targetDate, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const liveBaseUrl = options.liveBaseUrl || LIVE_BASE_URL;
  const expectedDigest = options.expectedDigest || null;
  const url = `${liveBaseUrl}/data/${targetDate}.json`;

  try {
    const response = await fetchImpl(url, {
      headers: {
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      },
      cache: 'no-store',
    });

    const bodyText = await response.text();
    if (response.status !== 200) {
      return { ok: false, url, status: response.status, reason: `HTTP ${response.status}` };
    }

    const parsed = JSON.parse(bodyText);
    if (parsed.date !== targetDate || !parsed.channels) {
      return {
        ok: false,
        url,
        status: response.status,
        reason: `JSON 內容不符合預期日期（預期 ${targetDate}，實際 ${parsed.date}）`,
      };
    }

    const counts = extractDigestCounts(parsed);

    if (expectedDigest) {
      const expectedCounts = extractDigestCounts(expectedDigest);
      if (
        counts.market !== expectedCounts.market ||
        counts.game !== expectedCounts.game ||
        counts.hn !== expectedCounts.hn
      ) {
        return {
          ok: false,
          url,
          status: response.status,
          reason: `線上條目數尚未更新（預期 market=${expectedCounts.market}/game=${expectedCounts.game}/hn=${expectedCounts.hn}，實際 ${counts.market}/${counts.game}/${counts.hn}）`,
        };
      }
      if (expectedDigest.publishedAt && parsed.publishedAt !== expectedDigest.publishedAt) {
        return {
          ok: false,
          url,
          status: response.status,
          reason: `線上 publishedAt 尚未更新（預期 ${expectedDigest.publishedAt}，實際 ${parsed.publishedAt || '無'}）`,
        };
      }
      if (!isDeepStrictEqual(parsed, expectedDigest)) {
        return {
          ok: false,
          url,
          status: response.status,
          reason: '線上 JSON 內容尚未同步為最新提交版本',
        };
      }
    }

    return {
      ok: true,
      url,
      status: response.status,
      publishedAt: parsed.publishedAt || null,
      counts,
    };
  } catch (err) {
    return { ok: false, url, status: 0, reason: err.message };
  }
}

export async function pollGitHubPagesBuild(commitHash, env, options = {}) {
  const pollTimeoutMs = options.pollTimeoutMs ?? PAGES_POLL_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? PAGES_POLL_INTERVAL_MS;
  const runCommand = options.runCommand || runCmd;
  const sleepImpl = options.sleepImpl || sleep;
  const targetDate = options.targetDate || '';
  const expectedDigest = options.expectedDigest || null;
  const deadline = Date.now() + pollTimeoutMs;

  let lastBuild = null;
  let lastLiveProbe = null;
  let attempts = 0;

  while (Date.now() <= deadline) {
    attempts += 1;
    const res = runCommand('gh', ['api', `repos/${GITHUB_REPO}/pages/builds/latest`], { env });

    if (res.status === 0 && res.stdout.trim()) {
      try {
        lastBuild = JSON.parse(res.stdout);
      } catch (err) {
        throw new Error(`無法解析 GitHub Pages API 回應：${err.message}`);
      }

      const buildCommit = lastBuild.commit || '';
      const status = lastBuild.status || 'unknown';
      const errorMsg = lastBuild.error?.message || null;

      if (buildCommit === commitHash) {
        if (status === 'built') {
          return {
            status: 'built',
            commit: buildCommit,
            durationMs: lastBuild.duration ?? null,
            attempts,
            metadataStale: false,
          };
        }
        if (status === 'errored') {
          throw new Error(
            `GitHub Pages 建置失敗（commit=${buildCommit}）：${errorMsg || '未知錯誤'}`
          );
        }
      }
    }

    // 若 pages/builds/latest metadata 仍停在舊 commit SHA，改以線上 data/<date>.json 實測內容是否已部署到位
    if (targetDate) {
      lastLiveProbe = await probeLiveJson(targetDate, {
        expectedDigest,
        fetchImpl: options.fetchImpl,
        liveBaseUrl: options.liveBaseUrl,
      });
      if (lastLiveProbe.ok) {
        return {
          status: 'live-verified',
          commit: commitHash,
          reportedCommit: lastBuild?.commit || null,
          durationMs: null,
          attempts,
          metadataStale: true,
          liveCheck: lastLiveProbe,
        };
      }
    }

    if (Date.now() + pollIntervalMs > deadline) {
      break;
    }
    await sleepImpl(pollIntervalMs);
  }

  // 逾時前再執行最後一次線上 JSON 探測，避免剛好在最後一次休眠期間上線
  if (targetDate) {
    lastLiveProbe = await probeLiveJson(targetDate, {
      expectedDigest,
      fetchImpl: options.fetchImpl,
      liveBaseUrl: options.liveBaseUrl,
    });
    if (lastLiveProbe.ok) {
      return {
        status: 'live-verified',
        commit: commitHash,
        reportedCommit: lastBuild?.commit || null,
        durationMs: null,
        attempts,
        metadataStale: true,
        liveCheck: lastLiveProbe,
      };
    }
  }

  const lastStatus = lastBuild?.status || 'unavailable';
  const lastCommit = lastBuild?.commit || 'none';
  const lastErr = lastBuild?.error?.message || '';
  const liveReason = lastLiveProbe?.reason ? `；線上 JSON 探測：${lastLiveProbe.reason}` : '';
  throw new Error(
    `等待 GitHub Pages 建置逾時（>${Math.round(pollTimeoutMs / 1000)}s）。最後狀態：status=${lastStatus}, commit=${lastCommit}${lastErr ? `, error=${lastErr}` : ''}${liveReason}`
  );
}

export async function verifyLiveJson(targetDate, options = {}) {
  const retries = options.retries ?? LIVE_FETCH_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? LIVE_FETCH_RETRY_DELAY_MS;
  const sleepImpl = options.sleepImpl || sleep;
  const liveBaseUrl = options.liveBaseUrl || LIVE_BASE_URL;
  const url = `${liveBaseUrl}/data/${targetDate}.json`;
  let lastFailure = '';

  for (let attempt = 1; attempt <= retries; attempt++) {
    const probe = await probeLiveJson(targetDate, options);
    if (probe.ok) {
      return probe;
    }
    lastFailure = probe.reason || '未知錯誤';

    if (attempt < retries) {
      await sleepImpl(retryDelayMs);
    }
  }

  throw new Error(`線上 JSON 驗證失敗（${url}）：${lastFailure}`);
}

function printSummary(summary) {
  console.log('\n================ 每日雷達更新摘要 ================');
  if (summary.status === 'NO_CHANGES') {
    console.log('狀態：NO_CHANGES（資料內容無異動，未建立空提交）');
  } else if (summary.status === 'PUSHED') {
    console.log('狀態：PUSHED（已完成更新、提交、推送與線上驗證）');
  } else {
    console.log('狀態：DRY_RUN_OK（解析與硬性隱私驗證通過，未推送）');
  }
  console.log(`日期：${summary.date}`);
  console.log(
    `頻道條目：market=${summary.counts.market}｜game=${summary.counts.game}｜hn=${summary.counts.hn}`
  );
  console.log(`保留上限：${summary.keepDays} 天${summary.prunedDates.length > 0 ? `（已清理舊檔：${summary.prunedDates.join(', ')}）` : '（無須清理舊檔）'}`);
  console.log(`資料變動：${summary.changed ? 'true' : 'false'}`);
  if (summary.commit) {
    console.log(`提交雜湊：${summary.commit}`);
  }
  if (summary.liveCheck) {
    console.log(
      `線上驗證：HTTP ${summary.liveCheck.status} OK（${summary.liveCheck.url}）`
    );
  }
  console.log('==================================================');
  console.log(`SUMMARY_JSON=${JSON.stringify(summary)}`);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  if (!args.inputPath) {
    console.error('❌ 缺少必填參數：--input <path>');
    printUsage();
    process.exit(1);
  }

  if (!fs.existsSync(args.inputPath)) {
    console.error(`❌ 找不到輸入檔案：${args.inputPath}`);
    process.exit(1);
  }

  if (args.dateArg && !/^\d{4}-\d{2}-\d{2}$/.test(args.dateArg)) {
    console.error(`❌ 無效的 --date 格式（需為 YYYY-MM-DD）：${args.dateArg}`);
    process.exit(1);
  }

  const targetDate = args.dateArg || detectDateFromInput(args.inputPath) || getTaipeiToday();
  const isDefaultRepoDataDir = isSamePath(args.dataDir, DEFAULT_DATA_DIR);
  const env = buildCommandEnv();

  console.log(
    `🚀 啟動每日雷達更新管線（模式：${args.push ? 'push' : 'dry-run'}｜日期：${targetDate}｜保留上限：${args.keepDays} 天｜目錄：${args.dataDir}）`
  );

  // 1. 快照現有 dataDir 狀態，確保任何解析或驗證失敗都能乾淨回滾
  const beforeSnapshot = captureDirectorySnapshot(args.dataDir);

  // 2. 執行 parse-digests.mjs
  console.log('\n[1/4] 解析與淨化日報資料...');
  const parseRes = runCmd(
    process.execPath,
    [PARSE_SCRIPT, '--input', args.inputPath, '--date', targetDate, '--data-dir', args.dataDir],
    { env }
  );

  if (parseRes.stdout) process.stdout.write(parseRes.stdout);
  if (parseRes.stderr) process.stderr.write(parseRes.stderr);

  if (parseRes.status !== 0) {
    console.error('\n❌ 日報解析或前置隱私檢查失敗，正在回滾資料目錄...');
    restoreDirectorySnapshot(args.dataDir, beforeSnapshot);
    console.error('↩️ 已完整還原資料目錄，未提交且未推送。');
    process.exit(parseRes.status || 1);
  }

  // 2.5 套用滾動天數保留上限（--keep-days），移除超過上限的舊日報並更新 index.json
  let prunedDates = [];
  try {
    prunedDates = enforceRollingRetention(args.dataDir, args.keepDays);
    if (prunedDates.length > 0) {
      console.log(
        `🧹 依 --keep-days=${args.keepDays} 清理 ${prunedDates.length} 份舊日報：${prunedDates.join(', ')}`
      );
    }
  } catch (err) {
    console.error(`\n❌ 套用滾動保留策略失敗（${err.message}），正在回滾資料目錄...`);
    restoreDirectorySnapshot(args.dataDir, beforeSnapshot);
    console.error('↩️ 已完整還原資料目錄，未提交且未推送。');
    process.exit(1);
  }

  // 3. 硬性隱私與結構防線：執行 test-parse.mjs
  console.log('\n[2/4] 執行硬性隱私與結構防線（test-parse.mjs）...');
  const testRes = runCmd(process.execPath, [TEST_SCRIPT, '--data-dir', args.dataDir], { env });

  if (testRes.stdout) process.stdout.write(testRes.stdout);
  if (testRes.stderr) process.stderr.write(testRes.stderr);

  if (testRes.status !== 0) {
    console.error('\n❌ 硬性隱私／結構驗證失敗，立即回滾資料目錄（絕不提交與推送）！');
    restoreDirectorySnapshot(args.dataDir, beforeSnapshot);
    console.error('↩️ 已完整還原資料目錄，已清除所有未通過驗證的新增或修改檔案。');
    process.exit(testRes.status || 1);
  }

  // 讀取產出日報的各頻道條目數（若指定日期早於保留視窗而被清理，則回報 null）
  const dayFilePath = path.join(args.dataDir, `${targetDate}.json`);
  let parsedDay = null;
  let counts = { market: 0, game: 0, hn: 0 };
  if (fs.existsSync(dayFilePath)) {
    parsedDay = JSON.parse(fs.readFileSync(dayFilePath, 'utf8'));
    counts = extractDigestCounts(parsedDay);
  }

  // 4. 檢查資料是否異動
  console.log('\n[3/4] 檢查資料異動狀態...');
  let changed = false;

  if (isDefaultRepoDataDir) {
    const gitStatus = runCmd('git', ['status', '--porcelain', '--', 'data/'], { env });
    if (gitStatus.status !== 0) {
      throw new Error(`git status 執行失敗：${gitStatus.stderr || gitStatus.stdout}`);
    }
    changed = gitStatus.stdout.trim().length > 0;
  } else {
    const afterSnapshot = captureDirectorySnapshot(args.dataDir);
    changed = hasSnapshotChanged(beforeSnapshot, afterSnapshot);
  }

  if (!changed) {
    const summary = {
      status: 'NO_CHANGES',
      mode: args.push ? 'push' : 'dry-run',
      date: targetDate,
      dataDir: args.dataDir,
      keepDays: args.keepDays,
      prunedDates,
      counts,
      changed: false,
      commit: null,
      pagesBuild: null,
      liveCheck: null,
    };
    printSummary(summary);
    process.exit(0);
  }

  // Dry-run 或非 repo 預設 data/ 目錄：到此安全結束
  if (!args.push || !isDefaultRepoDataDir) {
    if (args.push && !isDefaultRepoDataDir) {
      console.log('ℹ️ 偵測到自訂 --data-dir，基於安全考量已略過 git commit 與 push。');
    }
    const summary = {
      status: 'DRY_RUN_OK',
      mode: 'dry-run',
      date: targetDate,
      dataDir: args.dataDir,
      keepDays: args.keepDays,
      prunedDates,
      counts,
      changed: true,
      commit: null,
      pagesBuild: null,
      liveCheck: null,
    };
    printSummary(summary);
    process.exit(0);
  }

  // 5. 正式推送流程（僅針對 repo data/ 目錄的當日檔案、index.json 與被清理的舊日報檔）
  console.log('\n[4/4] 提交、推送並驗證 GitHub Pages 線上部署...');

  const targetDayRel = `data/${targetDate}.json`;
  const targetIndexRel = 'data/index.json';
  const prunedRelPaths = prunedDates.map((d) => `data/${d}.json`);

  const addTargets = [targetIndexRel];
  if (fs.existsSync(dayFilePath)) {
    addTargets.unshift(targetDayRel);
  }

  const addRes = runCmd('git', ['add', '--', ...addTargets], { env });
  if (addRes.status !== 0) {
    throw new Error(`git add 失敗：${addRes.stderr || addRes.stdout}`);
  }

  // 若有超過 --keep-days 的舊檔已被刪除，同步 stage 刪除動作（僅處理受追蹤檔案）
  const trackedPrunedRelPaths = [];
  if (prunedRelPaths.length > 0) {
    const lsRes = runCmd('git', ['ls-files', '--', ...prunedRelPaths], { env });
    if (lsRes.status !== 0) {
      throw new Error(`git ls-files 失敗：${lsRes.stderr || lsRes.stdout}`);
    }
    const trackedList = lsRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (trackedList.length > 0) {
      trackedPrunedRelPaths.push(...trackedList);
      const rmRes = runCmd('git', ['rm', '--ignore-unmatch', '--', ...trackedList], { env });
      if (rmRes.status !== 0) {
        throw new Error(`git rm 失敗：${rmRes.stderr || rmRes.stdout}`);
      }
    }
  }

  const commitTargets = [...addTargets, ...trackedPrunedRelPaths];
  const stagedRes = runCmd('git', ['diff', '--cached', '--name-only', '--', ...commitTargets], { env });
  if (stagedRes.status !== 0) {
    throw new Error(`git diff --cached 失敗：${stagedRes.stderr || stagedRes.stdout}`);
  }

  const stagedFiles = stagedRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (stagedFiles.length === 0) {
    const summary = {
      status: 'NO_CHANGES',
      mode: 'push',
      date: targetDate,
      dataDir: args.dataDir,
      keepDays: args.keepDays,
      prunedDates,
      counts,
      changed: false,
      commit: null,
      pagesBuild: null,
      liveCheck: null,
    };
    printSummary(summary);
    process.exit(0);
  }

  const commitMsg = `chore(data): update daily radar ${targetDate}`;
  const commitRes = runCmd(
    'git',
    ['commit', '-m', commitMsg, '--', ...commitTargets],
    { env }
  );
  if (commitRes.status !== 0) {
    throw new Error(`git commit 失敗：${commitRes.stderr || commitRes.stdout}`);
  }

  const revRes = runCmd('git', ['rev-parse', 'HEAD'], { env });
  if (revRes.status !== 0) {
    throw new Error(`git rev-parse HEAD 失敗：${revRes.stderr || revRes.stdout}`);
  }
  const commitHash = revRes.stdout.trim();
  console.log(`✅ 已建立提交：${commitHash}（${commitMsg}）`);

  const pushRes = runCmd('git', ['push', 'origin', 'HEAD:refs/heads/main'], { env });
  if (pushRes.status !== 0) {
    throw new Error(`git push 失敗：${pushRes.stderr || pushRes.stdout}`);
  }
  console.log('✅ 已推送至 origin/main，等待 GitHub Pages 建置完成...');

  const pagesBuild = await pollGitHubPagesBuild(commitHash, env, {
    targetDate: parsedDay ? targetDate : '',
    expectedDigest: parsedDay,
  });
  if (pagesBuild.metadataStale) {
    console.log(
      `⚠️ GitHub Pages metadata 暫停於舊 commit（${(pagesBuild.reportedCommit || 'none').slice(0, 8)}），但線上 data/${targetDate}.json 已回傳 HTTP 200 且內容與今日版本一致，判定部署完成（attempts=${pagesBuild.attempts}）`
    );
  } else {
    console.log(
      `✅ GitHub Pages 建置完成（status=${pagesBuild.status}, commit=${pagesBuild.commit.slice(0, 8)}, attempts=${pagesBuild.attempts}）`
    );
  }

  const liveCheck =
    pagesBuild.liveCheck || (await verifyLiveJson(targetDate, { expectedDigest: parsedDay }));
  console.log(`✅ 線上 JSON 驗證通過：${liveCheck.url}（HTTP ${liveCheck.status}）`);

  const summary = {
    status: 'PUSHED',
    mode: 'push',
    date: targetDate,
    dataDir: args.dataDir,
    keepDays: args.keepDays,
    prunedDates,
    counts,
    changed: true,
    commit: commitHash,
    pagesBuild,
    liveCheck,
  };
  printSummary(summary);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`\n❌ 每日更新管線發生錯誤：${err.message}`);
    process.exit(1);
  });
}
