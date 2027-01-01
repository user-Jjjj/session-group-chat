# 變更紀錄

## 0.13.5 — 小修合集（發上架用）

- 設定的「你 · 顯示名」（`userName`）加入（0.13.4）：留空＝「使用者」；`@` 提及與房裡顯示都跟 USER.name。
- 修：`/live` 收到 members 之後 re-render，否則 `who-slot-N` 顏色 class 冇加上（0.13.4 後的名字與 bubble 顏色回來）。
- 版本 0.13.4 → 0.13.5；打包上架用。

## 0.13.3 — 卡片標題改為「多聲房」

- `manifest.json`：`contributes.cards[0].title` 由「房」改為「**多聲房**」（同 app 的 name）；版本 0.13.2 → 0.13.3。其他不動（房頂顯示的名字仍由設定的「房名」決定，留空＝「房」）。

## 0.13.2 — 房名可由設定改

- `manifest.json`：`contributes.settings.schema` 最前面加一格 `roomName`（global string，title「房名」，預設 `""`，描述「房頂顯示的名字；留空就是『房』」）。
- `index.js`：`roomNameFromConfig()` ／ `roomName()`（空、全空白、未設定 → `房`，最長 40 字）；值在 `ensureMembers()` 讀設定時更新，`/live` 回傳新增 `room` 字串。
- `ui/index.html`：`<title>` 與房頂 `<span class="room-title">` 加上 id（內容仍是預設「房」）；`ui/assets/room.js` 的 `setRoomName()` 收到 `/live` 的 `room` 後同時改房頂文字跟 `document.title`（冇設定＝「房」）。
- **卡片標題（manifest 的 `contributes.cards[].title: "房"`）與設定頁標籤「多聲房」不跟房名變** —— 那是 host 在 app 未載入之前就要畫的字，動態不了。
- **`【房】` 前綴不改**：`ROOM_SEND_PREFIX` 仍然固定是 `【房】`（送去 session 的標記），不跟房名變 —— 不然與 session 裡的舊訊息、以及「回覆開頭一行【群聊】」的判別約定會對不上。
- 版本 0.13.1 → 0.13.2；其餘內容跟 0.13.0／0.13.1 一樣。

## 0.13.1 — app id 改為 `session-group-chat`

- `manifest.json` 的 `id`：`group-chat` → **`session-group-chat`**（資料夾名同步改為 `session-group-chat`，兩者一致，官方驗證器才收）。
- `index.js`：匯出的 `name` 與載入日誌跟新 id（`session-group-chat`）。
- 名稱、描述、功能、設定 schema 全部跟 0.13.0 一樣。
- **要重裝**：新 id 等於是一個新 app。舊 app（`group-chat`）的狀態（房間記錄 `room.log.v1`、`dataDir` 的語音 helper、已授的 capability）**不會搬過去**；重裝後要在「設定 → 多聲房」重新填一次成員，權限也要重新批。
- 舊 id 不保留（`~/.hanako/apps/group-chat` 是正在用的那份，本次沒有動它）。

## 0.13.0 — 多聲房（通用化）

改名：`三人群聊` → **多聲房**（0.13.0 時 `id` 仍是 `group-chat`；0.13.1 已改成 `session-group-chat`）。成員不再寫死，由 app 設定填。

### 設定怎樣填（「設定 → 多聲房」）

四位成員格（成員 1–4），每格三個欄位，全部可留空：

| 欄位 | 填什麼 | 留空 |
| --- | --- | --- |
| `roomName`（房名） | 房頂顯示的名字（頁面標題也一起改） | 「房」 |
| `memberN_SessionId`（N=1..4，即 `member1SessionId`…） | 要拉進房的 agent 的 session（`sess_` 開頭那串） | 這一格不啟用 |
| `memberN_Name`（顯示名） | 房裡怎樣叫它；也是 `@` 的名字（`@名` → 只送給它） | 自動用那個 session 的標題 |
| `memberN_Alias`（可選） | 英文代號（字母、數字、`_`、`-`） | `member1`／`member2`… |

- 至少填「成員 1」和「成員 2」就是兩個 agent 的房；填 3、4 就變三個、四個。
- **session id 怎樣找**：打開「房」→ 按右上角 **⚙** → 列出你所有 session（標題 ＋ `sess_…`），按「複製」→ 貼到設定頁對應的「成員 N · session id」。
- 完全沒有設定時：房照開，訊息流上方顯示「還沒設定 member…」提示，成員顯示兩格「未設定」；送訊息會回報「還沒設定 member」。
- 改完設定 **1–3 秒內自動生效**（`/live` 輪詢時每 3 秒重讀一次設定），不用重啟 app。

### 行為改動

- **成員由設定生成**：`ROOM` 陣列、`MENTION_LABEL`、`waiting/pending/pendingQueue/idleTimers/forwardCount` 的 `sapling`／`shi` key 全部拆掉，改為按設定的 alias 動態開格（`index.js` 的 `ensureMembers` / `applyMembers`）。
- **輪流順序**：round-robin — 第 1 輪成員 0 先，第 2 輪成員 1 先…（`rotateList`）。第一棒即時送，其餘各位隔 `SECOND_SEND_DELAY_MS`（預設 15 秒）一起送，文字帶「房間補充：第一位已回覆／尚未回覆」（原本只支援兩位，現在 2–4 位都一樣）。
- **`@` 提及**：由設定的顯示名（＋ alias）生成。「`@名` → 只送給那位」；「`@所有人`」→ 全部；只 `@使用者` → 只上房不送 session；沒有 `@` → 全部送出。舊行為（0.11.0 起 `@` 不再限制送件）已改回「限制」。
- **轉述**：取消「另一個 member」概念 — 一位 member 在房裡的回覆，轉述給房裡**其餘各位**（原本只轉給另外那一位），每位每輪上限不變（2 次）。
- **`room_say` / `room_at`**：`who` 不再是寫死的 enum；接受 member 的 alias 或顯示名（`room_at` 另接受 `ruoyu`（使用者）與 `all`（所有人））。
- **`/live` 回應**：加 `members[].slot` / `members[].configured`、`user`（使用者名）、`diag.setup`（設定提示）；`delayed` 由 `{ alias, name, at }` 改成 `{ aliases, names, at }`。
- **新路由 `GET /sessions`**：列 session 標題 ＋ session id（最多 100 條，最近改動的先），給上面的 ⚙ 面板用。
- **房間介面**：`@` 選單由 member 名單生成；訊息氣泡顏色跟 member 的設定格（slot 1–4）；新增 ⚙ session id 面板；`等待回覆`／`下一棒` 文案支援多位。
- 舊房間記錄（`who: sapling/shi`）仍讀得回，顯示名沿用記錄裡的 `name`。
- 新增 `dev/member-check.mjs`：假 sdk 檢查（設定→成員、自動標題、@、round-robin、延遲接力、轉述、`room_say`／`room_at`、未設定→兩格「未設定」）。`node dev/member-check.mjs`。

### 未改動

- `capabilities`、`network`（無）、`minAppVersion`（`1.6.74-beta`）、卡片 `room`／`route`／`ui/` 都照舊。
- `icon` 仍指 `assets/icon.svg`（檔案存在，舊的三人群聊圖示保留）。
- `dev/local-check.mjs` 是舊的本機測試（針對 0.12.x 的寫死 member），今次沒有改它，也不入驗證流程（已過時；新的是 `dev/member-check.mjs`）。

## 0.12.3 及之前

見 git 歷史（`114f599` 初版、`9f93c84` README 提示）。
