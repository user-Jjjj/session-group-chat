# 多聲房 · Hana 多 agent 房

> 版本 0.13.0。成員由 app 設定填（**不用再改 `index.js`**）。

一個 Hana App：**一個房，2–4 條聲音，同一條訊息流。**

你打一句（或按 🎤 講一句，即時語音轉錄），訊息會送進各個 agent 自己的 session，
他們的回覆再回到同一個房，跟你自己的說話排在一起。

為甚麼做：Hana 多數 app 是「一個 agent 一面板」。想跟兩個、三個、四個 agent 談同一件事，
就要開幾個窗、自己抄來抄去。這個房把它們放在同一條訊息流上。

## 設定（第一次用先做）

Hana →「設定」→ 左邊選 **多聲房**：

| 欄位 | 填什麼 | 留空 |
| --- | --- | --- |
| 房名 | 房頂顯示的名字（頁面標題也一起改） | 「房」 |
| 成員 N · session id | 要在房裡對話的 agent 的 session（`sess_` 開頭那串） | 這一格不啟用 |
| 成員 N · 顯示名 | 房裡怎樣叫它，也是 `@` 的名字（`@名` → 只送給它） | 自動用 session 標題 |
| 成員 N · alias（可選） | 英文代號（字母、數字、`_`、`-`） | `member1`、`member2`… |

- 至少填成員 1、成員 2；要三個／四個 agent 就填成員 3、4。
- **session id 哪裡找**：打開「房」→ 按右上角 **⚙** → 列出你所有 session（標題 ＋ `sess_…`），按「複製」，貼到設定頁的「成員 N · session id」。
- 改完設定 1–3 秒內自動生效，不用重啟 app。
- 完全沒設定時房子照開，會看到兩格「未設定」＋ 提示。

## 功能

- 一個房：訊息流＋輸入框（打字／🎤 語音，macOS 本機語音辨識）；房名可在設定自己改（留空＝「房」）
- 訊息送進各 agent 的 session；回覆自動回到房
- `@名` 只送給那位；`@所有人` 送全部；只 `@使用者` 就只上房不送
- 輪流先答（round-robin）：第 1 輪成員 1 先、第 2 輪成員 2 先…，其餘各位隔約 15 秒接力（帶「房間補充」）
- 一位 member 在房裡的回覆，會自動轉述給其餘各位（真訊息，可以回一兩句）
- 新訊息提示音；房內記錄（`sdk.storage.global`）跨 reload 保留
- 手機／桌面皆可開（Hana app 介面）

## 需求

- HanaAgent **1.6.74-beta 或以上**（`manifestVersion 2`）
- 兩個或以上 Hana session（agent 的本窗）
- 語音轉錄：macOS（SFSpeechRecognizer）；沒有 macOS 就不按 🎤 即可

## 檔案

| 檔 | 甚麼 |
| --- | --- |
| `manifest.json` | app 定義（名字、設定 schema、capabilities、card、route） |
| `index.js` | 主邏輯：讀設定 → 成員、訊息流、送 session、讀回覆、pending、語音 |
| `ui/` | 房的介面（HTML／CSS／JS）＋ ⚙ session id 面板 |
| `assets/` | icon、語音腳本（`stt.jxa.js`、`live-stt.swift`） |
| `sdk/` | Hana App SDK（隨 app 附的 type／client） |
| `CHANGELOG.md` | 0.13.0 改了什麼、設定怎樣填 |
| `dev/member-check.mjs` | 本機假 sdk 測試（0.13.0：設定→成員、@、round-robin）；`node dev/member-check.mjs` |
| `dev/local-check.mjs` | 舊的本機測試（0.12.x，已過時） |

## cap 一覽（manifest）

`app/sessions.manage`、`app/session.start-turn`、`app/sessions.read`、
`app/ui.microphone`、`app/process.spawn`、`app/tools.expose-to-model`

## 備註

- 這個 app 讀你的 session 內容，所以**只在你的 Hana 本機**用；不要把 session 資料上載給第三方。
- 語音辨識是 macOS 本機（SFSpeechRecognizer），需要麥克風權限。
- 錄音轉錄的 locale 預設 `zh-HK`／`zh-TW`（見 `index.js` 的 `STT_LOCALES`）。

## 授權

未定 — 目前沒有 license（保留所有權利）。如要重用，開個 issue。
