# 三人群聊 · Hana 多 agent 房

> ⚠️ **安裝前第一件事：改 `index.js` 的 `ROOM` 兩個 `sessionId`**（現時是 placeholder `.sess_AGENT_A_…`／`.sess_AGENT_B_…`）。不改，它不會連到你的 agent。



一個 Hana App：**一個房，幾條聲音，同一條訊息流。**

你打一句（或按 🎤 講一句，即時語音轉錄），訊息會送進各自 agent 的本窗（session），
他們的回覆再回到同一個房，跟你自己的說話排在一起。

為甚麼做：Hana 多數 app 是「一個 agent 一面板」。如果你想跟兩個、三個 agent 一起談同一件事，
你就要開幾個窗、自己抄來抄去。這個房把它們放在同一條訊息流上。

## 功能

- 一個房：訊息流＋輸入框（打字／🎤 語音，macOS 本機語音辨識）
- 訊息送進各 agent 的 session；回覆自動回到房
- 每個 agent 可以 `@` 點名（房內顯示、送對應 session）
- 新訊息提示音
- 房內記錄（sdk.storage.global）跨 reload 保留
- 手機／桌面皆可開（Hana app 介面）

## 需求

- HanaAgent **1.6.74-beta 或以上**（用 `manifestVersion 2` app 介面）
- 兩個或以上 Hana session（agent 的本窗）
- 語音轉錄：macOS（SFSpeechRecognizer，經 JXA 腳本）；沒有 macOS 就不按 🎤 即可

## 安裝

1. 下載這個 repo，放在 `~/.hanako/apps/group-chat/`（或者放入你自己的 apps 目錄）
2. **改 `index.js` 頭 30 行左右**：

   ```js
   const ROOM = [
     { alias: "a", name: "Agent A", sessionId: "sess_…" },   // ← 你的第一個 session
     { alias: "b", name: "Agent B", sessionId: "sess_…" },   // ← 你的第二個 session
   ];
   const USER = { alias: "me", name: "你" };
   ```

   sessionId 可以在 Hana 的 session 清單／URL 找到（`sess_` 開頭那串）。
3. 重開 Hana（或在 app 管理載入）；在應用市集／app 面板打開「三人群聊」的「房」card。

> 現時 `ROOM` 是硬編碼的（原本是為三個特定的人寫的）。想改成在 UI 揀 session 是可以做的下一步。

## 檔案

| 檔 | 甚麼 |
|---|---|
| `manifest.json` | app 定義（capabilities／card／route） |
| `index.js` | 主邏輯：訊息流、送 session、讀回覆、pending、語音 |
| `ui/` | 房的介面（HTML／CSS／JS） |
| `assets/` | icon、封面、語音腳本（`stt.jxa.js`、`live-stt.swift`） |
| `sdk/` | Hana App SDK（隨 app 附的 type／client） |
| `dev/local-check.mjs` | 本機簡單檢查腳本 |

## cap 一覽（manifest）

`app/sessions.manage`、`app/session.start-turn`、`app/sessions.read`、
`app/ui.microphone`、`app/process.spawn`、`app/tools.expose-to-model`

## 備註

- 這個 app 讀你的 session 內容，所以**只在你的 Hana 本機**用；不要把 session 資料上載給第三方。
- 語音辨識是 macOS 本機（SFSpeechRecognizer），需要麥克風權限。
- 錄音轉錄的 locale 預設 `zh-HK`／`zh-TW`（見 `index.js` 的 `STT_LOCALES`）。

## 授權

未定 — 目前沒有 license（保留所有權利）。如要重用，開個 issue。
