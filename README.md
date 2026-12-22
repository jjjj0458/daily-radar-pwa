# 每日雷達（Daily Radar PWA）

零後端、行動優先、可安裝且可安心分享的每日公開日報 PWA，整合 **📈 市場雷達**、**🎮 遊戲圈雷達** 與 **📰 HN 每日精選** 三大頻道。

## 專案特色與公私分離設計

- **純靜態零相依套件**：前端僅使用原生 HTML、CSS 與 ES Modules，不需建置工具或大型 npm 依賴；全站採 `./` 相對路徑，同時相容根網域（Cloudflare Pages）與子路徑（GitHub Pages `/daily-radar-pwa/`）。
- **嚴格公私分離（Privacy-First）**：
  - `scripts/parse-digests.mjs` 僅從原始日報的公開 `[DISCORD]...[/DISCORD]` 區塊與明確白名單的非個人公開段落（例如市場未來 24 小時總經事件、遊戲推薦與未來 7 天時程、HN 重大消息）抽取內容。
  - 所有個人持股、資產鏡像、Dashboard、Investment Review、匯率、個人信箱與郵件標頭均**不會**進入公開 JSON。
  - 輸出前與 `scripts/test-parse.mjs` 均強制掃描全體 `data/*.json`，確認 **0 筆**敏感關鍵字或電子郵件殘留，否則直接中止並回傳非零結束碼。
- **行動閱讀與 PWA 體驗**：
  - 內建淺色／深色主題切換（預設跟隨系統 `prefers-color-scheme`，並記憶使用者偏好）。
  - 行動版底部固定導覽列、桌面版頂部膠囊切換列、即時關鍵字搜尋、HN 動態分類篩選、一鍵分享（Web Share API + 剪貼簿備援）。
  - Service Worker 針對 `./data/*.json` 採 **Network-First** 確保每日即時更新，針對靜態殼層採 **Cache-First** 提供快速與離線閱讀體驗。

## 目錄結構

```text
daily-radar-pwa/
├── index.html                  # 主頁面（含 OpenGraph / Twitter Card 與 PWA Meta）
├── styles.css                  # 行動優先編輯風格樣式（淺色／深色雙主題）
├── app.js                      # 前端核心邏輯（純 ES Module，防 XSS DOM 建構）
├── manifest.webmanifest        # PWA 安裝設定（相對路徑）
├── sw.js                       # Service Worker（資料 Network-First、靜態 Cache-First）
├── .nojekyll                   # 停用 Jekyll 建置，讓 GitHub Pages 原樣發佈靜態檔案
├── icons/
│   ├── icon.svg                # 向量應用圖示
│   └── icon-maskable.svg       # Maskable 向量應用圖示
├── data/
│   ├── index.json              # 多日歷史日報索引（由新到舊）
│   └── 2026-12-22.json         # 單日公開精選資料
└── scripts/
    ├── parse-digests.mjs       # 原始日報解析與嚴格隱私淨化腳本
    ├── test-parse.mjs          # JSON 結構與隱私合規自動化驗證腳本
    └── update-daily.mjs        # 一鍵每日更新管線（解析、隱私防線、30 天滾動保留、推送與線上驗證）
```

## 本機預覽

在專案根目錄啟動任一靜態 HTTP 伺服器即可預覽（需透過 HTTP 而非 `file://`，以支援 ES Modules、Fetch 與 Service Worker）：

```bash
# 方式一：使用 Python 3
python -m http.server 8765

# 方式二：使用 Node.js（免安裝套件）
npx serve . -l 8765
```

啟動後於瀏覽器開啟 `http://127.0.0.1:8765/`。

## 每日更新流程

### 自動化一鍵更新（推薦：`scripts/update-daily.mjs`）

`scripts/update-daily.mjs` 整合了解析、硬性隱私驗證（失敗立即回滾且絕不提交）、多日歷史保留與 GitHub Pages 部署驗證。預設僅保留最新 **30 天**（`--keep-days 30`）歷史日報，超過上限的舊檔會自動移除並同步更新 `data/index.json`。

1. 準備當日包含 `===MARKET===`、`===GAME===`、`===HN===` 三區塊的文字檔（存放於系統暫存目錄，**請勿**將原始郵件檔放進 Git 儲存庫）。
2. **Dry-run 試跑（預設，僅解析與驗證，不提交與不推送）**：

```bash
node scripts/update-daily.mjs --input /path/to/digests-YYYY-MM-DD.txt --date YYYY-MM-DD --keep-days 30
```

3. **正式更新並推送上線（`--push`）**：

```bash
node scripts/update-daily.mjs --input /path/to/digests-YYYY-MM-DD.txt --date YYYY-MM-DD --keep-days 30 --push
```

- 若 `data/` 無實質異動，會輸出 `NO_CHANGES` 並直接結束（不建立空提交）。
- 若有異動且通過 `scripts/test-parse.mjs` 硬性隱私防線，將僅 stage `data/YYYY-MM-DD.json`、`data/index.json`（及超過 `--keep-days` 而清理的舊日報檔），提交並推送至 `origin/main`，接著輪詢 GitHub Pages 建置狀態至 `built` 並驗證線上 JSON 回傳 HTTP 200。
- 隔離測試可搭配 `--data-dir <tempPath>`（與 `node scripts/test-parse.mjs --data-dir <tempPath>`），不會更動正式 `data/` 目錄。

### 手動分步執行

```bash
node scripts/parse-digests.mjs --input /path/to/digests-YYYY-MM-DD.txt
node scripts/test-parse.mjs
```

## 部署指南

### GitHub Pages（推薦，直接從 `main` 分支根目錄發佈）

本專案為零建置靜態網站，根目錄已附帶 `.nojekyll` 檔案，可直接由 `main` 分支根目錄（`/`）發佈：

1. 將此儲存庫推送至 GitHub，預設分支設為 `main`。
2. 每次提交前，請先在本機執行 `node scripts/test-parse.mjs` 驗證資料結構與隱私安全。
3. 至 GitHub Repository **Settings → Pages → Build and deployment**，將 **Source** 選為 **Deploy from a branch**，分支選擇 **`main`**、資料夾選擇 **`/ (root)`** 並儲存。
4. 之後每次推送更新至 `main`，GitHub Pages 即會自動發佈靜態檔案至 `https://<username>.github.io/<repo>/`。

### Cloudflare Pages

1. 登入 Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git**。
2. 選擇本儲存庫，設定如下：
   - **Framework preset**：`None`
   - **Build command**：`node scripts/test-parse.mjs`（作為部署前隱私與格式檢查）
   - **Build output directory**：`.`（或依需求先複製靜態檔案至 `_site`）
3. 儲存並部署即可透過 `*.pages.dev` 或自訂網域公開瀏覽。
