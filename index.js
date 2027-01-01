import { defineApp } from "./sdk/app-contract/server-client.js";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const name = "session-group-chat";

const execFileAsync = promisify(execFile);

// 即時語音 helper（live-stt）子 process：記住，app process 結束時 kill（只用一個 exit listener）
const LIVE_STT_CHILDREN = new Set();
process.once("exit", () => {
  for (const child of LIVE_STT_CHILDREN) {
    try {
      child.kill();
    } catch {
      /* 已 exit */
    }
  }
});

/**
 * 多聲房（0.13.0）：成員不再寫死 —— 由 app 設定（contributes.settings → sdk.config）讀。
 * 使用者在「設定 → 多聲房」填 2–4 格 member，每格：sessionId（要填才有作用）、
 * 顯示名（可留空 → 用 session 標題）、可選 alias。完全冇設定時，房照開，
 * 顯示兩格「未設定」。
 * 使用者是打字的那個，沒有 session。
 */
const USER = { alias: "ruoyu", name: "使用者" };
const ROOM_NAME_DEFAULT = "房"; // 0.13.2：房名（設定 roomName）留空時顯示這個
const ROOM_NAME_MAX = 40;
const MEMBER_SLOTS = 4; // 設定裡最多 4 格 member
const MEMBER_UNSET_SLOTS = 2; // 完全冇設定時，房裡顯示兩格「未設定」
const MEMBER_UNSET_NAME = "未設定";
const MEMBER_NAME_MAX = 40;
const MENTION_ALL = "all"; // @所有人
const MENTION_ALL_WORDS = ["所有人", "全員", "everyone", "all"];
const USER_DEFAULT_NAME = "使用者";
const USER_ALIAS_WORD = "ruoyu";

const LIVE_LIMIT = 500;
const LOG_KEY = "room.log.v1"; // 房間自己的訊息記錄（sdk.storage.global，跨 reload）
const HOST_HISTORY_KEY = "room.hostHistory.v1"; // session:history 判讀結果／冷卻（跨 reload）
const LOG_LIMIT = 600;
const LOG_MAX_CHARS = 1_500_000; // 文字總量上限（storage 寫入唔好超過 RPC 訊息上限）
const LOG_PERSIST_DELAY_MS = 60;
const HISTORY_LIMIT = 200; // session:history 的 host 上限（Math.min(limit, 200)）
const HOST_HISTORY_TTL_MS = 60_000;
const HOST_HISTORY_SKIP_MS = 10 * 60_000; // 判讀為 not-recent／error 之後，幾耐內唔再打
const OVERLAP_MIN_CHARS = 6; // 對重疊時，太短嘅字（例如「在。」）唔算數
const PENDING_TTL_MS = 10 * 60_000; // 送出後幾耐まだ等得到那個 turn（過期就當冇 pending）
const DEDUPE_WINDOW_MS = 120_000;
const MAX_TEXT_LENGTH = 8000;
const PATH_REFRESH_COOLDOWN_MS = 15_000;

// ---- 語音辨識（6.0：macOS 本機 SFSpeechRecognizer，經 osascript + JXA）----
const STT_SCRIPT_PATH = fileURLToPath(new URL("./assets/stt.jxa.js", import.meta.url));
const STT_LOCALES = ["zh-HK", "zh-TW"]; // 預設 zh-HK（使用者講口語）；可選 zh-TW
const STT_DEFAULT_LOCALE = "zh-HK";
const STT_TIMEOUT_MS = 75_000; // 腳本內部 deadline 60 秒
const STT_MAX_BASE64_CHARS = 12 * 1024 * 1024; // base64 上限（≈ 9 MB 音檔）
const ROOM_SAY_MAX_CHARS = 4000;
// 由房送出嘅訊息，在 session 內文前面加這個標記（一行開頭）：
// 咁房裡各 member 同使用者在本窗看到時，就分得出「呢句係房送來」定「本窗她自己打」。
// 房內顯示（pushLive / state.log）用原文，唔含標記；
// pending.text 用加咗標記嘅字（因為 user message_end 嘅文字會係加咗前綴的）。
const ROOM_SEND_PREFIX = "【房】";
// @ 提及（0.13.0：由設定的顯示名生成）：
//   @某位 member 的顯示名／alias → 只送給那位（to 欄照記 → bubble 顯示「（對…說）」）；
//   @所有人 → 全部 member 都送；
//   @使用者 而冇 @ member → 純文字標記，只上房唔送 session；
//   冇 @ → 全部 member 送。
// 詞由設定現砌：顯示名（或 alias）＋ 使用者 ＋ 所有人。
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 現時 member 名單 → @ 詞表（{ alias, words }）。未設定的格唔算。 */
function mentionEntries(members) {
  const entries = members
    .filter((member) => member.configured)
    .map((member) => ({ alias: member.alias, words: [member.name, member.alias].filter(Boolean) }));
  entries.push({ alias: USER.alias, words: [USER.name, USER_ALIAS_WORD].filter(Boolean) });
  entries.push({ alias: MENTION_ALL, words: MENTION_ALL_WORDS });
  return entries;
}

/** 由文字抽 @ 提及（回 alias 陣列，順序跟 members、之後使用者、最後所有人）。只認 @ 後面直接跟的詞。 */
function parseMentions(text, members) {
  const found = [];
  for (const { alias, words } of mentionEntries(members)) {
    for (const word of words) {
      const re = new RegExp(`@${escapeRegExp(word)}(?![A-Za-z0-9_])`);
      if (re.test(text)) {
        found.push(alias);
        break;
      }
    }
  }
  return found;
}

/** round-robin：offset 之後開始的陣列（第 1 輪 member0 先、第 2 輪 member1 先…）。 */
function rotateList(list, offset) {
  if (!list.length) return [];
  const n = ((offset % list.length) + list.length) % list.length;
  return [...list.slice(n), ...list.slice(0, n)];
}

// 提示音（0.10.0）：macOS 系統聲 → afconvert 轉 WAV（Chromium 不支援 AIFF）→ base64 吐給頁面。
// 0.10.2：使用者揀咗 Morse 第一（其餘只做 fallback）。
const SOUND_CANDIDATES = ["Morse", "Glass", "Tink", "Ping"];
// 轉述（0.9.0）：一位 member 嘅房回覆 → 用 sessions.send 轉去其餘各位嘅 session，係「真訊息」：對方可以回一兩句。
// 文字前綴；每邊每輪（使用者一發話起計）最多轉述 MAX_FORWARDS_PER_SIDE 次；收到轉述會開 pending（所以佢嘅回覆也上房、也可再轉述）。
const FORWARD_PREFIX = "【房·轉述】";
const MAX_FORWARDS_PER_SIDE = 2;
const ROUND_TTL_MS = 10 * 60_000; // 一輪（使用者發話起）幾耐内仲算係呢輪；過咗就唔再轉述
// 保險：真 host 唔一定送 agent_end（或遲到）；最後一條 assistant message 唔係 toolUse →
// 若 IDLE_FLUSH_MS 內再冇任何事件，就當 run 完，收 pending ＋ flush fallback。
const IDLE_FLUSH_MS = 4000;
// 順序送（0.11.0；0.13.0 改成 round-robin）：成員唔好同時答同一件事 —— 先送第一棒
// （第 1 輪 member0、第 2 輪 member1…），過咗 SECOND_SEND_DELAY_MS 之後送其餘各位：
// 原句＋房間補充（第一位已回？摘錄佢最後一句；未回講明）。
// 環境變數 GROUP_CHAT_SECOND_DELAY_MS（ms）可調；0 = 舊行為（即時兩邊送、唔加補充；本機測試用）。
const SECOND_SEND_DELAY_MS = 15_000;
const SECOND_EXCERPT_MAX = 160;
function secondSendDelayMs() {
  const raw = Number(process.env.GROUP_CHAT_SECOND_DELAY_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : SECOND_SEND_DELAY_MS;
}

/** 將 MediaRecorder 嘅 mimeType 對成音檔副名（Apple 語音辨識吃得下嘅最好：m4a）。 */
function audioExtension(mimeType) {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return ".m4a";
  if (m.includes("webm")) return ".webm";
  if (m.includes("ogg")) return ".ogg";
  if (m.includes("wav")) return ".wav";
  if (m.includes("caf")) return ".caf";
  return ".m4a";
}

/** 解 osascript（stt.jxa.js）嘅輸出：`state=…` ＋ `TEXT: …`；冇 TEXT 就 throw 帶 state。 */
export function parseSttOutput(stdout, stderr) {
  const lines = `${stdout || ""}\n${stderr || ""}`.split(/\r?\n/);
  let text = null;
  let state = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("TEXT:")) text = trimmed.slice(5).trim();
    else if (trimmed.startsWith("state=")) state = trimmed.slice(6).trim();
  }
  if (!text) {
    const detail = state ? `state=${state}` : String(stderr || stdout || "沒有輸出").trim().slice(0, 300);
    throw new Error(`無法識別（${detail || "未知"}）`);
  }
  return { text, state: state || "done" };
}

// 回覆的兩塊寫法（使用者定的，2026-12-19）：
//   【群聊】
//   （短的一句——給群聊 app 看的）
//
//   【詳細】
//   （長的細節——只在本 session 看，app 不顯示）
// 只認「行首、整行」嘅標記（後面可以跟空白或冒號）：回覆正文講到「【詳細】之後全部隱藏」呢類行中文字唔算數。
const ROOM_LINE_RE = /^\s*【群聊】\s*[:：]?\s*$/;
const DETAIL_LINE_RE = /^\s*【詳細】\s*[:：]?\s*$/;

function errorText(error) {
  if (!error) return "未知錯誤";
  if (typeof error.message === "string" && error.message) return error.message;
  return String(error);
}

/** 把 Pi 的 content（字串或 block 陣列）壓成純文字；thinking / toolCall 不進訊息流。 */
function extractText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n").trim();
}

/** 由 list 取第一段（第一個空行之前）；跳過開頭空行。 */
function firstParagraph(list) {
  let start = 0;
  while (start < list.length && !list[start].trim()) start += 1;
  const lines = [];
  for (let i = start; i < list.length; i += 1) {
    if (!list[i].trim()) break;
    lines.push(list[i]);
  }
  return lines.join("\n").trim();
}

/**
 * assistant 回覆在群聊裡要顯示的文字。message_end（live）、session:history、storage 裡的
 * 舊記錄都用這同一個函數。
 *
 * 標記只認「行首、整行」：【群聊】／【詳細】自己一行（後面可以跟空白或冒號）；
 * 行中或句首後面有字嘅【詳細】／【群聊】（例如「【詳細】之後全部隱藏」）只是普通文字，唔會切。
 *   1. 搵第一個【詳細】行 → 該行同之後全部唔要；
 *   2. 【詳細】行之前有【群聊】行 → 取該行之後到已截嘅尾；
 *      切完係空 → fallback 第一段（唔好出空白／點點）；
 *   3. 冇【群聊】行（舊訊息／其他來源）→ fallback：第一段（第一個空行之前）。
 */
function extractRoomText(raw) {
  const source = typeof raw === "string" ? raw.replace(/\r\n/g, "\n") : "";
  if (!source.trim()) return "";
  const lines = source.split("\n");

  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (DETAIL_LINE_RE.test(lines[i])) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, end);

  let roomAt = -1;
  for (let i = 0; i < before.length; i += 1) {
    if (ROOM_LINE_RE.test(before[i])) {
      roomAt = i;
      break;
    }
  }

  if (roomAt >= 0) {
    const section = before.slice(roomAt + 1).join("\n").trim();
    if (section) return section;
    // 群聊那塊係空：退返第一段（唔計標記行本身）
    const body = before.filter((line, i) => i !== roomAt);
    return firstParagraph(body);
  }
  return firstParagraph(before);
}

/** 0.12.3：隱形字元（空白、零寬、BOM…）全部去掉之後仲有冇字。 */
const INVISIBLE_RE = /[\s\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]/g;
function visibleText(text) {
  return typeof text === "string" ? text.replace(INVISIBLE_RE, "") : "";
}
function hasVisible(text) {
  return visibleText(text).length > 0;
}

/** 有冇一個「行首、整行」嘅【群聊】標記（判別這句回覆係未寫给群聊看）。 */
function hasRoomMarker(raw) {
  if (typeof raw !== "string") return false;
  return raw.replace(/\r\n/g, "\n").split("\n").some((line) => ROOM_LINE_RE.test(line));
}

/**
 * 訊息流次序：時間升序；同一刻時「使用者」（user）先於回覆，最後才用 id 穩定排序。
 * 唔可以只按時間：回覆嘅 message.timestamp 係「開始生成」嘅一刻，可能同送出一齊。
 */
function kindRank(item) {
  return item.kind === "user" ? 0 : 1;
}

function compareItems(a, b) {
  return (a.time || 0) - (b.time || 0) || kindRank(a) - kindRank(b) || a.id.localeCompare(b.id);
}

/** 同一條訊息（歷史同 live 各有一份時用來去重）。 */
function sameMessage(a, b) {
  return (
    a.who === b.who &&
    a.kind === b.kind &&
    a.text === b.text &&
    Math.abs((a.time || 0) - (b.time || 0)) <= DEDUPE_WINDOW_MS
  );
}

function intInRange(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export default defineApp(async (sdk) => {
  /** 每次 App 啟動一個新前綴：舊 log 的 id 同新一輪 live id 唔會撞（reload 後 log 仲在，live 由 1 再數）。 */
  const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const state = {
    seq: 0,
    live: [], // 由 App 這次啟動之後的事件＋本窗送出的訊息（seq 遞增）
    log: [], // 房間自己的訊息記錄（跨 reload；時間升序）
    // 0.13.0：member 由設定讀（見 ensureMembers）。以下各張 map 都由 member alias 動態擴：
    members: [], // { alias, name, sessionId, configured, slot }
    roomName: ROOM_NAME_DEFAULT, // 0.13.2：房頂顯示的名字（設定 roomName；留空 = 「房」）
    memberKey: "", // member 名單的指紋（變了才重建 map／重解 sessionPath）
    waiting: {}, // 已送出但未見到回應群聊嘅回覆
    // 隱私閘（0.9.0 改成 pending 隊列）：
    // pendingQueue[alias] = 我哋送去（/send 或 轉述）但仲未見到對應 user message_end 嘅訊息（FIFO，{ text, since }）；
    // 同文嘅 user message_end 一到 → 係隊列裡抽出來 → pending[alias] = { text, since, shownMarked, fallback }（opened）
    // pending 一直有效直至 agent_end 收尾；冇 pending 嘅 assistant message_end（私聊）一律唔上群。
    pending: {},
    pendingQueue: {},
    idleTimers: {}, // 保險 finalize timer（見 IDLE_FLUSH_MS）
    roundSeq: 0, // 順序送（0.11.0）：round-robin —— 第 1 輪 member0 先、第 2 輪 member1 先…
    delayed: null, // 順序送其餘各位：{ timer, aliases, names, at, firstAlias, original, since, seqAt }
    paths: new Map(), // sessionPath -> alias
    pathOf: new Map(), // alias -> sessionPath
    diag: { resolved: {}, setup: null, subscribe: "pending", lastError: null, history: null, storage: "pending", forward: null, delayed: null, lastEvent: null, agentEnds: 0, messageEnds: 0, turnEnds: 0, idleFlushes: 0, liveStt: null },
    // session:history 讀返嚟的「更舊歷史」（只有 proven recent 才採用）。
    hostHistory: { items: [], fetchedAt: 0, inflight: null, error: null, verdict: null, retryAfter: 0 },
    // 轉述（0.9.0）：round = { since }；forwardCount[alias] = 呢輪呢邊已轉述幾多次（/send accepted 時歸零）
    round: null,
    forwardCount: {},
  };
  let lastPathRefresh = 0;
  let logPersistTimer = null;

  // ---- 成員（由 app 設定讀；sdk.config 要 app 載入完成之後才讀得到，所以全部 lazy）----

  const MEMBER_REFRESH_MS = 3000; // /live 輪詢時最多每 3 秒重讀一次設定（改設定唔使 reload）
  let membersLoaded = false;
  let membersLoading = null;
  let membersLoadedAt = 0;

  /** 靜態清字串；類型不對當空。 */
  function cleanString(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  /** 房名：設定 roomName 去掉空白後的字；空（或未設定）→ 「房」。 */
  function roomNameFromConfig(all) {
    const name = cleanString(all?.roomName).slice(0, ROOM_NAME_MAX);
    return name || ROOM_NAME_DEFAULT;
  }

  /** 現時的房名（給 /live 用；值在 ensureMembers 讀設定時更新）。 */
  function roomName() {
    return state.roomName || ROOM_NAME_DEFAULT;
  }

  function slotField(index, field) {
    return `member${index}${field}`;
  }

  /** alias：用家填的（淨字母數字 _ -）；空／撞名／撞保留字 → member<格號>。 */
  function aliasForMember(index, raw, used) {
    let base = cleanString(raw).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
    if (!base || base === USER.alias || base === MENTION_ALL) base = `member${index}`;
    let alias = base;
    let n = 1;
    while (used.has(alias)) {
      n += 1;
      alias = `${base}${n}`;
    }
    used.add(alias);
    return alias;
  }

  /** 未填顯示名 → 用 session 標題（sdk.sessions.list）；再冇（讀不到／冇標題）→ alias。 */
  async function fillAutoNames(members) {
    const need = members.filter((member) => !member.name);
    if (!need.length) return;
    const titles = new Map();
    try {
      const reply = await sdk.sessions.list({ scope: "all", lifecycle: "active" });
      for (const row of reply?.sessions || []) {
        if (!row?.sessionId || titles.has(row.sessionId)) continue;
        titles.set(row.sessionId, cleanString(row.title) || cleanString(row.firstMessage));
      }
    } catch (error) {
      state.diag.lastError = `讀取 session 標題失敗：${errorText(error)}`;
    }
    for (const member of need) {
      const title = (titles.get(member.sessionId) || "").slice(0, MEMBER_NAME_MAX);
      member.name = title || member.alias;
    }
  }

  /** 讀設定 → 砌 member 名單。完全冇設定 → 兩格「未設定」（唔送出，只在房裡顯示）。 */
  async function buildMembers() {
    let all = {};
    let note = null;
    try {
      all = (await sdk.config.getAll()) || {};
    } catch (error) {
      note = `讀取 app 設定失敗：${errorText(error)}`;
    }
    state.roomName = roomNameFromConfig(all);
    const userName = cleanString(all.userName).slice(0, MEMBER_NAME_MAX);
    USER.name = userName || USER_DEFAULT_NAME;
    const used = new Set();
    const members = [];
    for (let index = 1; index <= MEMBER_SLOTS; index += 1) {
      const sessionId = cleanString(all[slotField(index, "SessionId")]);
      if (!sessionId) continue;
      members.push({
        alias: aliasForMember(index, all[slotField(index, "Alias")], used),
        name: cleanString(all[slotField(index, "Name")]).slice(0, MEMBER_NAME_MAX),
        sessionId,
        configured: true,
        slot: index,
      });
    }
    if (members.length) {
      await fillAutoNames(members);
    } else {
      for (let index = 1; index <= MEMBER_UNSET_SLOTS; index += 1) {
        members.push({ alias: `member${index}`, name: MEMBER_UNSET_NAME, sessionId: "", configured: false, slot: index });
      }
    }
    return { members, note };
  }

  /** member 名單套進 state：為新 alias 開格（waiting／pending／queue／timer／forwardCount），清掉唔在名單的。 */
  function applyMembers(members) {
    state.members = members;
    const keep = new Set(members.filter((member) => member.configured).map((member) => member.alias));
    const sync = (map, create) => {
      for (const alias of keep) {
        if (!(alias in map)) map[alias] = create();
      }
      for (const key of Object.keys(map)) {
        if (keep.has(key)) continue;
        if (map === state.idleTimers && map[key]) clearTimeout(map[key]);
        delete map[key];
      }
    };
    sync(state.waiting, () => false);
    sync(state.pending, () => null);
    sync(state.pendingQueue, () => []);
    sync(state.idleTimers, () => null);
    sync(state.forwardCount, () => 0);
    sync(state.diag.resolved, () => undefined);
    for (const key of [...state.pathOf.keys()]) {
      if (!keep.has(key)) state.pathOf.delete(key);
    }
    for (const [sessionPath, alias] of [...state.paths.entries()]) {
      if (!keep.has(alias)) state.paths.delete(sessionPath);
    }
  }

  function setupNote(members) {
    if (members.some((member) => member.configured)) return null;
    return "還沒設定 member：去 Hana「設定 → 多聲房」填成員 1／2 的 session id（房的右上角 ⚙ 有 session id 清單）";
  }

  /** 讀（或重讀）設定 → member 名單。改设定最多 MEMBER_REFRESH_MS 後自動生效。 */
  async function ensureMembers({ force = false } = {}) {
    if (membersLoading) return membersLoading;
    if (!force && membersLoaded && Date.now() - membersLoadedAt < MEMBER_REFRESH_MS) return state.members;
    const task = (async () => {
      const { members, note } = await buildMembers();
      const key = members.map((member) => `${member.alias}|${member.sessionId}|${member.name}|${member.configured ? 1 : 0}`).join(";");
      const changed = key !== state.memberKey;
      if (changed) {
        state.memberKey = key;
        applyMembers(members);
      }
      state.diag.setup = note || setupNote(members);
      membersLoaded = true;
      membersLoadedAt = Date.now();
      if (changed) await resolvePaths();
      return state.members;
    })();
    membersLoading = task;
    try {
      return await task;
    } finally {
      if (membersLoading === task) membersLoading = null;
    }
  }

  function configuredMembers() {
    return state.members.filter((member) => member.configured);
  }

  /** alias 或顯示名 → member（room_say／room_at 的 who 參數）。 */
  function memberByAliasOrName(raw) {
    const text = cleanString(raw);
    if (!text) return null;
    const lower = text.toLowerCase();
    const list = configuredMembers();
    return (
      list.find((member) => member.alias === text) ||
      list.find((member) => member.alias.toLowerCase() === lower) ||
      list.find((member) => member.name.toLowerCase() === lower) ||
      null
    );
  }

  /** to 欄／popup 用的顯示標籤。 */
  function mentionLabel(alias) {
    if (alias === USER.alias) return USER.name;
    if (alias === MENTION_ALL) return "所有人";
    const member = state.members.find((item) => item.alias === alias);
    return member ? member.name : alias;
  }

  // ---- 房間記錄（sdk.storage.global） ----

  function normalizeLogItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.id !== "string" || !raw.id) return null;
    if (typeof raw.text !== "string" || !raw.text) return null;
    if (raw.kind !== "user" && raw.kind !== "assistant") return null;
    const who = typeof raw.who === "string" && raw.who ? raw.who : raw.kind === "user" ? USER.alias : "unknown";
    const label = typeof raw.name === "string" && raw.name ? raw.name : who;
    const time = typeof raw.time === "number" && Number.isFinite(raw.time) ? raw.time : Date.now();
    const text = raw.kind === "assistant" ? extractRoomText(raw.text) : raw.text;
    if (!text) return null;
    const to = Array.isArray(raw.to) ? raw.to.filter((x) => typeof x === "string" && x) : undefined;
    return { id: raw.id, who, name: label, kind: raw.kind, text, time, ...(to && to.length ? { to } : {}) };
  }

  function persistLog() {
    if (logPersistTimer) return;
    logPersistTimer = setTimeout(() => {
      logPersistTimer = null;
      void (async () => {
        try {
          await sdk.storage.global.set(LOG_KEY, { v: 1, run: RUN_ID, items: state.log });
          state.diag.storage = "ok";
        } catch (error) {
          state.diag.storage = `failed: ${errorText(error)}`;
        }
      })();
    }, LOG_PERSIST_DELAY_MS);
  }

  function trimLog() {
    state.log.sort(compareItems);
    let chars = state.log.reduce((sum, item) => sum + item.text.length, 0);
    while (state.log.length > LOG_LIMIT || (chars > LOG_MAX_CHARS && state.log.length > 1)) {
      const dropped = state.log.shift();
      chars -= dropped.text.length;
    }
  }

  function recordLog(item) {
    const stored = { id: item.id, who: item.who, name: item.name, kind: item.kind, text: item.text, time: item.time };
    if (Array.isArray(item.to) && item.to.length) stored.to = [...item.to];
    if (state.log.some((existing) => existing.id === stored.id || sameMessage(existing, stored))) return;
    state.log.push(stored);
    trimLog();
    persistLog();
  }

  async function loadLog() {
    try {
      const saved = await sdk.storage.global.get(LOG_KEY);
      const rawItems = saved && Array.isArray(saved.items) ? saved.items : [];
      const seen = new Set();
      for (const raw of rawItems) {
        const item = normalizeLogItem(raw);
        if (!item || seen.has(item.id)) continue;
        if (state.log.some((existing) => sameMessage(existing, item))) continue;
        seen.add(item.id);
        state.log.push(item);
      }
      trimLog();
      state.diag.storage = "ok";
    } catch (error) {
      state.diag.storage = `failed: ${errorText(error)}`;
      state.diag.lastError = `讀取房間記錄失敗：${errorText(error)}`;
    }
  }

  // ---- live（這次啟動的事件） ----

  function pushLive({ who, name: whoName, kind, text, time, to }) {
    if (!hasVisible(text)) return null; // 0.12.3：淨係空白／隱形字元 → 唔上房（唔好出一條空氣訊息）
    const seq = ++state.seq;
    const item = {
      seq,
      id: `l:${RUN_ID}:${seq}`,
      who,
      name: whoName,
      kind,
      text,
      time: typeof time === "number" && Number.isFinite(time) ? time : Date.now(),
      ...(Array.isArray(to) && to.length ? { to: [...to] } : {}),
    };
    state.live.push(item);
    if (state.live.length > LIVE_LIMIT) state.live.splice(0, state.live.length - LIVE_LIMIT);
    recordLog(item);
    return item;
  }

  function rememberPath(alias, path) {
    if (typeof path !== "string" || !path) return;
    const previous = state.pathOf.get(alias);
    if (previous && previous !== path) state.paths.delete(previous);
    state.paths.set(path, alias);
    state.pathOf.set(alias, path);
  }

  /**
   * 用 session:get 解出每個 member 現在的 sessionPath（未設定的格跳過）。
   * bus 事件的第二個參數是同一個 locator，用它對回人名。
   */
  async function resolvePaths() {
    for (const member of state.members) {
      if (!member.configured) continue;
      try {
        const reply = await sdk.sessions.get({ sessionId: member.sessionId, scope: "all" });
        const path = reply?.session?.path;
        if (typeof path === "string" && path) {
          rememberPath(member.alias, path);
          state.diag.resolved[member.alias] = true;
        } else {
          state.diag.resolved[member.alias] = false;
          state.diag.lastError = `找不到 ${member.name} 的對話（${member.sessionId}）`;
        }
      } catch (error) {
        state.diag.resolved[member.alias] = false;
        state.diag.lastError = `讀取 ${member.name} 失敗：${errorText(error)}`;
      }
    }
  }

  // ---- 收回覆：sdk.bus.subscribe（message_end / agent_end；turn_end 只係單一 step 嘅界，唔用佢收尾） ----

  function onBusEvent(event, sessionPath) {
    try {
      // 診斷（/live 的 diag 看得到）：真 host 有冇送 agent_end？
      const eventType = typeof event?.type === "string" ? event.type : "?";
      state.diag.lastEvent = {
        type: eventType,
        at: Date.now(),
        role: typeof event?.message?.role === "string" ? event.message.role : null,
        sessionPath: typeof sessionPath === "string" ? path.basename(sessionPath) : null,
      };
      if (eventType === "agent_end") state.diag.agentEnds += 1;
      else if (eventType === "message_end") state.diag.messageEnds += 1;
      else if (eventType === "turn_end") state.diag.turnEnds += 1;

      const alias = state.paths.get(sessionPath);
      if (!alias) {
        // 路徑未對上（例如 session 換了 locator、或者設定剛填）：節流重讀設定＋重解一次
        if (Date.now() - lastPathRefresh > PATH_REFRESH_COOLDOWN_MS) {
          lastPathRefresh = Date.now();
          void ensureMembers({ force: true });
        }
        return;
      }
      const member = state.members.find((item) => item.alias === alias);
      if (!member || !member.configured) return;

      if (event?.type === "message_end") {
        const message = event.message;
        if (!message) return;

        if (message.role === "user") {
          // 只認我哋自己送去嘅訊息（/send 嘅 【房】… 或 轉述嘅 【房·轉述】…）：
          // 在 pendingQueue 找到同文 entry → 抽佢出嚟，開（或接）active pending。
          // 使用者本窗手打嘅、或其他來源嘅 user 訊息唔會在隊列裡 → 唔開閘。
          const userText = extractText(message.content);
          if (!userText) return;
          const queue = state.pendingQueue[alias];
          pruneQueue(alias);
          const index = queue.findIndex((entry) => entry.text === userText);
          if (index < 0) return;
          queue.splice(0, index + 1); // 抽走埋之前對唔上嘅舊 entry
          clearIdle(alias);
          // 舊 pending 仲未收（例如中途收到轉述 followUp）：先收它（該 flush 嘅 flush 埋；等回標記唔好清），再開新 pending
          if (state.pending[alias]) finalizeTurn(alias, member, true);
          state.pending[alias] = { text: userText, since: Date.now(), shownMarked: false, fallback: null };
          return;
        }
        if (message.role !== "assistant") return;

        const pending = state.pending[alias];
        // 沒有 pending（唔係回應我哋送去嘅訊息：私聊、排隊中的舊 turn）→ 唔上群。
        if (!pending) return;
        if (Date.now() - pending.since > PENDING_TTL_MS) {
          state.pending[alias] = null;
          return;
        }

        const raw = extractText(message.content);
        // 時間用「收到 message_end 嘅一刻」（≈ 寫入 jsonl 嘅 entry.timestamp），
        // 唔用 message.timestamp：後者係「開始生成」嘅一刻（可能早幾十秒），會同 user 訊息時間撞。
        const time = Date.now();
        if (raw) {
          if (hasRoomMarker(raw)) {
            // 有【群聊】行：只顯示【群聊】那塊（【詳細】及之後不進房）
            const text = extractRoomText(raw);
            if (hasVisible(text)) {
              pushLive({ who: alias, name: member.name, kind: "assistant", text, time });
              pending.shownMarked = true;
              state.waiting[alias] = false;
              void forwardToOtherSide(alias, text);
            }
          } else {
            // 冇【群聊】行：可能係中途 commentary。先留住，成個 agent run 都冇 marked 才收尾用最後一條（第一段）。
            const fallbackText = extractRoomText(raw);
            if (hasVisible(fallbackText)) pending.fallback = { text: fallbackText, time };
          }
        }
        // 係唔係仲有 tool 跟尾？
        //   stopReason === "toolUse" 或 content 有 toolCall → run 未完，清走 idle timer；
        //   否則（stop／length／無）→ arm idle timer 做保險（真 host 冇 agent_end 時用）。
        const content = Array.isArray(message.content) ? message.content : [];
        const hasToolCalls = content.some((block) => block && (block.type === "toolCall" || block.type === "toolUse"));
        if (message.stopReason === "toolUse" || hasToolCalls) clearIdle(alias);
        else armIdle(alias, member);
        return;
      }
      if (event?.type === "turn_end") {
        // 唔好喺 turn_end 收 pending：Pi 嘅 turn = 一個 step（一次 LLM call + tool），
        // 有 tool call 嘅回覆會有多個 step、每個 step 後都出一次 turn_end。
        return;
      }
      if (event?.type === "agent_end") {
        // 真正收尾：成個 agent run 完（會重試就等下一個 agent_end）
        if (event?.willRetry === true) return;
        clearIdle(alias);
        finalizeTurn(alias, member);
      }
    } catch (error) {
      state.diag.lastError = `事件處理失敗：${errorText(error)}`;
    }
  }

  function clearIdle(alias) {
    const timer = state.idleTimers[alias];
    if (timer) {
      clearTimeout(timer);
      state.idleTimers[alias] = null;
    }
  }

  /** 保險 finalize：最後一條 assistant message 唔係 toolUse（冇嘢跟尾），IDLE_FLUSH_MS 內再冇事件就當 run 完。 */
  function armIdle(alias, member) {
    clearIdle(alias);
    state.idleTimers[alias] = setTimeout(() => {
      state.idleTimers[alias] = null;
      const pending = state.pending[alias];
      if (!pending) return;
      state.diag.idleFlushes += 1;
      void sdk.logger.info(`idle finalize ${alias} after ${IDLE_FLUSH_MS}ms without events (agent_end missing?)`);
      finalizeTurn(alias, member);
    }, IDLE_FLUSH_MS);
  }

  /**
   * 一個 agent run 結束（agent_end）：
   *   - 冇 active pending → 唔動（唔係回應我哋送去嘅訊息）；
   *   - 有 → 成個 run 都冇 marked 回覆就推最後一條 fallback（第一段）；然後清 pending。
   * pending 若冇 agent_end（極少）由 PENDING_TTL_MS（10 分鐘）自然過渡。
   */
  function finalizeTurn(alias, member, keepWaiting = false) {
    clearIdle(alias);
    const pending = state.pending[alias];
    if (!pending) return;
    if (!pending.shownMarked && pending.fallback) {
      pushLive({ who: alias, name: member.name, kind: "assistant", text: pending.fallback.text, time: pending.fallback.time });
      void forwardToOtherSide(alias, pending.fallback.text);
    }
    state.pending[alias] = null;
    if (!keepWaiting) state.waiting[alias] = false;
  }

  /** 丢掉 pendingQueue 裡過期（> PENDING_TTL_MS）嘅 entry。 */
  function pruneQueue(alias) {
    const queue = state.pendingQueue[alias];
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].since < cutoff) queue.splice(i, 1);
    }
  }

  /* ---------- 順序送（0.11.0）：deliverToMember／delayedOutboundText／runDelayedSend ---------- */

  /**
   * 送一句去某個 member：排 pendingQueue（FIFO）→ sdk.sessions.send → waiting／rememberPath。
   * 先排隊：host 可能喺 send 回覆之前就 emit 咗我哋嗰句嘅 user message_end；
   * 同文嘅 user message_end 一到 → pendingQueue 抽佢出嚟 → 開 active pending。
   * 排隊（FIFO）確保唔會覆蓋一個仍然等緊回覆嘅舊訊息（例如轉述 或 第二棒）。
   */
  async function deliverToMember(member, text, at = Date.now()) {
    pruneQueue(member.alias);
    const entry = { text, since: at };
    const queue = state.pendingQueue[member.alias];
    queue.push(entry);
    try {
      const reply = await sdk.sessions.send({
        sessionId: member.sessionId,
        scope: "all",
        text,
        deliverAs: "followUp",
      });
      const accepted = reply?.accepted === true;
      if (accepted) {
        const active = state.pending[member.alias];
        // 仲未見到回覆（entry 仍在隊列，或 active 正是這句而未有 marked）→ 亮「等回」
        const stillWaiting = queue.includes(entry) || (active && active.text === text && !active.shownMarked);
        if (stillWaiting) state.waiting[member.alias] = true;
        rememberPath(member.alias, reply?.sessionPath);
      } else {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
      }
      return {
        alias: member.alias,
        name: member.name,
        ok: accepted,
        accepted,
        error: accepted ? null : "對方未接受這句訊息",
      };
    } catch (error) {
      const i = queue.indexOf(entry);
      if (i >= 0) queue.splice(i, 1);
      return {
        alias: member.alias,
        name: member.name,
        ok: false,
        accepted: false,
        error: errorText(error),
      };
    }
  }

  /** 第二棒文字 = 【房】原句 ＋ 房間補充（第一位已回？ — 摘錄佢最後一句；未回就講明）
   *  「已回」用 seq 比（> 送出嗰刻嘅 state.seq）而唔用時間：同一毫秒內嘅先後唔會分唔清。 */
  function delayedOutboundText(original, first, seqAtSend) {
    const replies = state.live.filter(
      (item) => item.kind === "assistant" && item.who === first.alias && (item.seq || 0) > seqAtSend
    );
    let note;
    if (replies.length > 0) {
      let excerpt = String(replies[replies.length - 1].text || "").replace(/\s+/g, " ").trim();
      if (excerpt.length > SECOND_EXCERPT_MAX) excerpt = excerpt.slice(0, SECOND_EXCERPT_MAX) + "…";
      note = `（房間補充：${first.name} 已經回覆 —「${excerpt}」）`;
    } else {
      note = `（房間補充：${first.name} 尚未回覆）`;
    }
    return `${ROOM_SEND_PREFIX}${original}\n\n${note}`;
  }

  /** 其餘各位（第一棒以外）的延遲送：timer 到，或者新 /send 嚟到時即刻 flush。只會做一次。 */
  async function runDelayedSend(reason = "timer") {
    const d = state.delayed;
    if (!d) return null;
    state.delayed = null;
    clearTimeout(d.timer);
    const first = state.members.find((member) => member.alias === d.firstAlias);
    const rest = (d.aliases || [])
      .map((alias) => state.members.find((member) => member.alias === alias))
      .filter((member) => member && member.configured);
    if (!first || !rest.length) return null;
    const text = delayedOutboundText(d.original, first, d.seqAt);
    let last = null;
    const accepted = [];
    for (const member of rest) {
      last = await deliverToMember(member, text, Date.now());
      accepted.push(`${member.name}=${last.accepted === true}`);
    }
    state.diag.delayed = `接力 ${rest.map((member) => member.name).join("、")}（${reason}，${accepted.join("，")}）`;
    await sdk.logger.info(`delayed send -> ${rest.map((member) => member.alias).join(",")} (${reason}) ${accepted.join(",")}`);
    return last;
  }

  /**
   * 轉述（0.9.0）；0.13.0：轉去房裡其餘各位（唔再只有「另一邊」）。
   * 一位 member 喺房講咗一句 → 用 sessions.send 轉去其他 member 嘅 session。
   * 係「真訊息」：文字寫明來自房、唔係使用者講、可以回一兩句（唔想回就唔回）；不加字數上限。
   * - 順序送（0.11.1）：state.delayed 仲 pending（接力未送出）期間唔轉述 —— 第一棒回覆唔會即刻轉去其他 member
   *   （接力送嗰陣會連「第一位已回覆」補充），接力送出後恢復正常。
   * - 防 ping-pong：每位每輪（使用者一發話起）最多 MAX_FORWARDS_PER_SIDE 次；
   *   文字已係【房·轉述】／【房】前綴就不轉；過咗 ROUND_TTL_MS 唔轉。
   * - 轉述唔上房（唔 pushLive／唔 recordLog）。
   * - 會排隊 pendingQueue[other]（{ text: 轉述全文 }）：唔碰／唔覆蓋 other 仍然 pending 嘅 /send（FIFO，other 嘅 user message_end 到才開閘）。
   */
  async function forwardToOtherSide(fromAlias, text) {
    try {
      const clean = typeof text === "string" ? text.trim() : "";
      if (!hasVisible(clean)) return;
      if (clean.startsWith(FORWARD_PREFIX)) return; // 轉述唔再轉述
      if (clean.startsWith(ROOM_SEND_PREFIX)) return;
      if (state.delayed) return; // 0.11.1：接力（30 秒後那幾句）仲等緊送 → 唔轉述（接力已有「第一位已回覆」補充，免得同一句嚟兩次）
      const round = state.round;
      if (!round) return;
      if (Date.now() - round.since > ROUND_TTL_MS) return; // 呢輪過咗
      if ((state.forwardCount[fromAlias] || 0) >= MAX_FORWARDS_PER_SIDE) return; // 呢邊呢輪轉述次數用完（回覆仍上房）
      const from = state.members.find((item) => item.alias === fromAlias);
      const others = state.members.filter((item) => item.configured && item.alias !== fromAlias);
      if (!from || !others.length) return;
      state.forwardCount[fromAlias] = (state.forwardCount[fromAlias] || 0) + 1;
      const forwarded = `${FORWARD_PREFIX}${from.name} 在群聊房說：\n${clean}\n\n（這是房間自動轉述的，不是使用者說的。可以回一兩句；不想回就不用回。）`;
      let sent = 0;
      for (const other of others) {
        pruneQueue(other.alias);
        const entry = { text: forwarded, since: Date.now() };
        state.pendingQueue[other.alias].push(entry);
        try {
          const reply = await sdk.sessions.send({
            sessionId: other.sessionId,
            scope: "all",
            text: forwarded,
            deliverAs: "followUp",
          });
          sent += 1;
          state.diag.forward = `已轉述 ${from.name}→${other.name}（${state.forwardCount[fromAlias]}/${MAX_FORWARDS_PER_SIDE}，accepted=${reply?.accepted === true}）`;
          await sdk.logger.info(`forwarded room reply ${from.alias} -> ${other.alias}`);
        } catch (error) {
          const i = state.pendingQueue[other.alias].indexOf(entry);
          if (i >= 0) state.pendingQueue[other.alias].splice(i, 1);
          state.diag.forward = `轉述失敗 ${from.name}→${other.name}：${errorText(error)}`;
          await sdk.logger.warn(`forward failed ${from.alias} -> ${other.alias}: ${errorText(error)}`);
        }
      }
      if (!sent) state.forwardCount[fromAlias] = Math.max(0, (state.forwardCount[fromAlias] || 0) - 1);
    } catch (error) {
      state.diag.forward = `轉述出錯：${errorText(error)}`;
    }
  }

  // ---- 更舊的歷史：session:history（projection，limit ≤ 200） ----
  // 唔用 session:entries：一次過回整個 entries 樹，呢兩個 session 已 33–39 MB，
  // 超過 host↔app child 的 32 MiB RPC 訊息上限（App RPC message exceeds the 32 MiB limit）。
  // session:history 回的是 user/assistant 的文字投影（細，唔撞上限），但冇 timestamp。
  //
  // 注意 1.6.74-beta 的 host 實作：佢由 branch 最舊開始數、數到 limit（≤200）就停
  // （雖然能力描述寫 "Read recent messages"）。所以讀完要對一對：
  // 回傳尾段要同房間記錄（state.log）有重疊（文字相符）才當佢係「最近嗰段」而採用；
  // 對唔上（即係回咗最舊嗰 200 條）就唔採用 —— 唔會把幾個月前嘅舊訊息插進房間，亦唔算錯誤。

  async function fetchMemberRows(member) {
    const reply = await sdk.sessions.history({ sessionId: member.sessionId, scope: "all", limit: HISTORY_LIMIT });
    const messages = Array.isArray(reply?.messages) ? reply.messages : [];
    const rows = [];
    for (const row of messages) {
      // 私隱：只收「有行首【群聊】標記」嘅 assistant 回覆；user rows（分唔到房送嘅同她私聊嘅）一律唔收。
      if (row?.role !== "assistant") continue;
      const raw = typeof row.content === "string" ? row.content : extractText(row.content);
      if (!hasRoomMarker(raw)) continue;
      const text = extractRoomText(raw);
      if (!text) continue;
      rows.push({ role: "assistant", text, entryId: typeof row.entryId === "string" && row.entryId ? row.entryId : null });
    }
    return rows;
  }

  /** 由 rows 尾部搵一條同房間記錄完全同文嘅（≥ OVERLAP_MIN_CHARS 字）；搵到 = window 包含最近訊息。 */
  function findOverlap(alias, rows) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (row.text.length < OVERLAP_MIN_CHARS) continue;
      const anchor = state.log.find((item) => item.kind === "assistant" && item.who === alias && item.text === row.text);
      if (anchor) return { index: i, anchor };
    }
    return null;
  }

  /** 重疊之前嗰 rows（更舊）→ items。冇 timestamp：用 anchor 之前嘅合成時間排序，畫面唔顯示時間。 */
  function rowsToOlderItems(member, rows, overlap) {
    const items = [];
    for (let k = 0; k < overlap.index; k += 1) {
      const row = rows[k];
      items.push({
        id: `h:${member.alias}:${row.entryId || `i${k}`}`,
        who: member.alias,
        name: member.name,
        kind: "assistant",
        time: overlap.anchor.time - (overlap.index - k),
        text: row.text,
        notime: true,
      });
    }
    return items;
  }

  /** 兩邊的時間線按時間合併；同一句「使用者」同時出現在兩個 session，只留一條。 */
  function mergeHistory(lists) {
    const merged = lists.flat().sort(compareItems);
    const kept = [];
    let lastUser = null;
    for (const item of merged) {
      if (item.kind === "user" && lastUser && lastUser.text === item.text && Math.abs(item.time - lastUser.time) <= 60_000) {
        continue;
      }
      kept.push(item);
      if (item.kind === "user") lastUser = item;
    }
    return kept;
  }

  function hostHistoryNotice() {
    if (!state.hostHistory.error) return null;
    return `讀取更舊的對話記錄失敗（${state.hostHistory.error}）；房間只保留 App 記錄過的訊息`;
  }

  async function saveHostHistoryState() {
    try {
      await sdk.storage.global.set(HOST_HISTORY_KEY, {
        v: 1,
        verdict: state.hostHistory.verdict,
        retryAfter: state.hostHistory.retryAfter,
        error: state.hostHistory.error,
      });
    } catch (error) {
      state.diag.storage = `failed: ${errorText(error)}`;
    }
  }

  async function refreshHostHistory() {
    if (state.hostHistory.inflight) return state.hostHistory.inflight;
    const task = (async () => {
      const errors = [];
      let recent = false;
      const lists = await Promise.all(
        state.members
          .filter((member) => member.configured)
          .map(async (member) => {
          try {
            const rows = await fetchMemberRows(member);
            const overlap = rows.length ? findOverlap(member.alias, rows) : null;
            if (!overlap) return []; // 唔係最近嗰段（或者）冇訊息：唔採用
            recent = true;
            return rowsToOlderItems(member, rows, overlap);
          } catch (error) {
            errors.push(`${member.name}：${errorText(error)}`);
            return [];
          }
        })
      );
      state.hostHistory.items = mergeHistory(lists);
      state.hostHistory.fetchedAt = Date.now();
      if (errors.length) {
        state.hostHistory.error = errors.join("；");
        state.hostHistory.verdict = "error";
        state.diag.history = hostHistoryNotice();
      } else {
        state.hostHistory.error = null;
        state.hostHistory.verdict = recent ? "recent" : "not-recent";
        state.diag.history = null;
      }
      state.hostHistory.retryAfter =
        Date.now() + (state.hostHistory.verdict === "recent" ? HOST_HISTORY_TTL_MS : HOST_HISTORY_SKIP_MS);
      await saveHostHistoryState();
      return state.hostHistory.items;
    })();
    state.hostHistory.inflight = task;
    try {
      return await task;
    } finally {
      state.hostHistory.inflight = null;
    }
  }

  /** reload 之後：上次判讀（not-recent／error）嘅冷卻未過，就唔再打 session:history。 */
  async function loadHostHistoryState() {
    try {
      const saved = await sdk.storage.global.get(HOST_HISTORY_KEY);
      if (!saved || typeof saved !== "object") return;
      const retryAfter = typeof saved.retryAfter === "number" && Number.isFinite(saved.retryAfter) ? saved.retryAfter : 0;
      if (retryAfter <= Date.now()) return;
      state.hostHistory.retryAfter = retryAfter;
      if (saved.verdict === "error" && typeof saved.error === "string" && saved.error) {
        state.hostHistory.error = saved.error;
        state.hostHistory.verdict = "error";
        state.diag.history = hostHistoryNotice();
      } else if (saved.verdict === "not-recent" || saved.verdict === "recent") {
        state.hostHistory.verdict = saved.verdict;
      }
    } catch (error) {
      state.diag.storage = `failed: ${errorText(error)}`;
    }
  }

  /**
   * 房間完整時間線 = session:history 讀到嘅更舊訊息（只有 proven recent 先有）＋ 房間自己嘅記錄（state.log）。
   * log 有嘅（實時時間、send 前嘅 sentAt）優先；host 項目補上 log 冇嘅更舊訊息。
   */
  function timeline() {
    const merged = [...state.hostHistory.items];
    for (const item of state.log) {
      if (merged.some((existing) => existing.id === item.id || sameMessage(existing, item))) continue;
      merged.push(item);
    }
    return merged.sort(compareItems);
  }

  function hostHistoryStatus() {
    const verdict = state.hostHistory.verdict;
    if (verdict === "error") return `error: ${state.hostHistory.error}`;
    if (verdict === "recent") return "ok";
    if (verdict === "not-recent") return "not-recent";
    return "pending";
  }

  // ---- 語音辨識（macOS 本機 SFSpeechRecognizer）----
  // 只接受 app-data 寫入嘅臨時音檔；跑 osascript -l JavaScript assets/stt.jxa.js <file> <locale>（要 app/process.spawn，授權後要重啟 app）。

  async function transcribeAudio(audioBuffer, mimeType, locale) {
    if (process.platform !== "darwin") throw new Error("語音識別只支援 macOS（SFSpeechRecognizer）");
    const fileName = `stt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${audioExtension(mimeType)}`;
    const filePath = path.join(sdk.dataDir, fileName);
    await fs.writeFile(filePath, audioBuffer);
    try {
      const osascript = await sdk.process.resolveExecutable({ candidates: ["osascript", "/usr/bin/osascript"] });
      if (!osascript) throw new Error("找不到 osascript（/usr/bin/osascript）");
      let stdout = "";
      let stderr = "";
      try {
        const result = await execFileAsync(osascript.path, ["-l", "JavaScript", STT_SCRIPT_PATH, filePath, locale], {
          timeout: STT_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
        });
        stdout = result.stdout || "";
        stderr = result.stderr || "";
      } catch (error) {
        const detail = String(error?.stderr || error?.stdout || errorText(error)).trim().slice(0, 300);
        throw new Error(`osascript 執行失敗：${detail || errorText(error)}`);
      }
      return parseSttOutput(stdout, stderr);
    } finally {
      await fs.unlink(filePath).catch(() => {});
    }
  }

  // ---- 提示音（macOS 系統聲 → WAV → base64）----
  // AIFF 在 Chromium 播不到 → 用 afconvert 轉 LEI16 WAV（寫入 dataDir，讀完 unlink），結果 cache 在記憶體。
  let soundCache = null;

  async function loadSound() {
    if (soundCache) return soundCache;
    if (process.platform !== "darwin") throw new Error("提示音只支援 macOS");
    const afconvert = await sdk.process.resolveExecutable({ candidates: ["afconvert", "/usr/bin/afconvert"] });
    if (!afconvert) throw new Error("找不到 afconvert（/usr/bin/afconvert）");
    let lastError = null;
    for (const name of SOUND_CANDIDATES) {
      const source = `/System/Library/Sounds/${name}.aiff`;
      const outPath = path.join(sdk.dataDir, `sound-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.wav`);
      try {
        await execFileAsync(afconvert.path, ["-f", "WAVE", "-d", "LEI16", source, outPath], { timeout: 15_000, maxBuffer: 1024 * 1024 });
        const bytes = await fs.readFile(outPath);
        if (!bytes.length) throw new Error("轉出空檔案");
        soundCache = { mime: "audio/wav", base64: bytes.toString("base64"), name };
        return soundCache;
      } catch (error) {
        lastError = error;
      } finally {
        await fs.unlink(outPath).catch(() => {});
      }
    }
    const detail = String(lastError?.stderr || lastError?.message || lastError || "未知").trim().slice(0, 200);
    throw new Error(`無法轉換系統提示音：${detail}`);
  }

  // ---- 即時語音轉錄（0.12.0）：Swift helper（assets/live-stt.swift）一路出 partial ----
  // 流程：/stt-start（spawn helper，stdin/stdout JSON 行）→ /stt-state（poll 最新 partial）→ /stt-stop（收 final）。
  // binary 由 swiftc compile 去 sdk.dataDir/live-stt（有 cache；source 新咗才再 compile）。
  // 舊 /transcribe（osascript + stt.jxa.js，停咗才一次過識別）保留做 fallback。

  const LIVE_STT_SOURCE = fileURLToPath(new URL("./assets/live-stt.swift", import.meta.url));
  const LIVE_STT_BUILD_TIMEOUT_MS = 180_000;
  const LIVE_STT_READY_TIMEOUT_MS = 20_000;
  const LIVE_STT_STOP_TIMEOUT_MS = 7_000;
  const LIVE_STT_PARTIAL_MAX = 8000;

  const liveStt = {
    status: "idle", // idle | starting | listening | stopping | done | error
    locale: null,
    partial: "", // 當前段（未定稿）最新 partial
    segments: [], // 已定稿嘅段（dictation：一段講完自動定稿，但 helper 繼續聽）
    text: "", // segments 併埋（joinLiveSegments）
    error: null,
    stderr: "",
    proc: null,
    finalPromise: null,
    stopRequested: false,
    startedAt: 0,
  };
  let liveSttBuild = null; // Promise<binPath>（一次 compile，之後 cache）

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /* 帶 timeout 嘅 Promise.race；timeout 時 value = onTimeout()（timer 會清走，唔會吊住 process） */
  function withTimeout(promise, ms, onTimeout) {
    let timer = null;
    return Promise.race([
      promise.then((value) => ({ timedOut: false, value })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true, value: onTimeout() }), ms);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function liveSttErrorText(code, detail) {
    const msg = detail || code;
    if (code === "speech_denied" || code === "speech_not_determined") {
      return `系統未授權「語音辨識」（${msg}）——去 系統設定 › 私隱與保安 › 語音辨識 開返`;
    }
    if (code === "mic_denied") return `系統未授權麥克風（${msg}）——去 系統設定 › 私隱與保安 › 麥克風 開返`;
    if (code === "no_input_device") return `找不到麥克風輸入（${msg}）`;
    if (code === "recognizer_unavailable") return `語音辨識暫時不可用（${msg}）`;
    if (code === "recognition") return `辨識出錯：${msg}`;
    return `即時辨識出錯（${code}${detail ? "：" + detail : ""}）`;
  }

  const MAC_SDK_FALLBACKS = [
    "/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk",
    "/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk",
    "/Library/Developer/CommandLineTools/SDKs/MacOSX26.4.sdk",
    "/Library/Developer/CommandLineTools/SDKs/MacOSX26.2.sdk",
    "/Library/Developer/CommandLineTools/SDKs/MacOSX26.0.sdk",
    "/Library/Developer/CommandLineTools/SDKs/MacOSX15.4.sdk",
    "/Library/Developer/CommandLineTools/SDKs/MacOSX15.2.sdk",
    "/Library/Developer/CommandLineTools/SDKs/MacOSX15.sdk",
  ];

  /* Node --permission 嘅 app child 冇權 fs.readdir 系統目錄 → 用 spawn /bin/ls -1 讀（app 有 process.spawn 權限） */
  async function lsDirNames(dirPath) {
    let ls = "/bin/ls";
    try {
      const resolved = await sdk.process.resolveExecutable({ candidates: ["ls", "/bin/ls"] });
      if (resolved && resolved.path) ls = resolved.path;
    } catch {
      /* 用 /bin/ls */
    }
    const { stdout } = await execFileAsync(ls, ["-1", dirPath], { timeout: 5000, maxBuffer: 512 * 1024 });
    return String(stdout || "")
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  /* swiftc 同 macOS SDK 版本唔夾（例如 compiler 6.3 / default SDK 27）→ 逐個裝咗嘅 SDK 試（版本大先）。
     /bin/ls 都失敗（或用唔到 process.spawn）→ 硬編 candidate list（MAC_SDK_FALLBACKS）照試 */
  async function listMacSdkDirs() {
    const roots = [
      "/Library/Developer/CommandLineTools/SDKs",
      "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs",
    ];
    const found = [];
    const seen = new Set();
    const lsErrors = [];
    let fromLs = false;
    const versionOf = (name) => {
      const m = name.match(/MacOSX(\d+(?:\.\d+)?)/);
      return m ? Number(m[1]) : 0;
    };
    for (const root of roots) {
      let names = [];
      try {
        names = await lsDirNames(root);
      } catch (error) {
        lsErrors.push(`${root}：${errorText(error).slice(0, 100)}`);
        continue;
      }
      if (names.length) fromLs = true;
      for (const n of names) {
        if (!n.endsWith(".sdk")) continue;
        const full = path.join(root, n);
        if (seen.has(full)) continue;
        seen.add(full);
        found.push({ full, name: n, ver: versionOf(n) });
      }
    }
    found.sort((x, y) => y.ver - x.ver || y.name.localeCompare(x.name));
    const dirs = found.map((item) => item.full);
    for (const extra of MAC_SDK_FALLBACKS) {
      if (!dirs.includes(extra)) dirs.push(extra);
    }
    return { dirs, fromLs, lsErrors };
  }

  /* swiftc stderr 好長（Swift module 版本 banner）→ 淨係揀有 "error:" 嘅行整摘要（睇得明啲） */
  function summarizeSwiftcError(raw) {
    const lines = String(raw || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const errs = lines.filter((line) => /error:/i.test(line));
    const pick = (errs.length ? errs : lines).slice(0, 4).join(" | ");
    return pick.slice(0, 400);
  }

  async function ensureLiveSttBinary() {
    if (liveSttBuild) return liveSttBuild;
    liveSttBuild = (async () => {
      const binPath = path.join(sdk.dataDir, "live-stt");
      try {
        const [src, bin] = await Promise.all([fs.stat(LIVE_STT_SOURCE), fs.stat(binPath)]);
        if (bin.size > 0 && bin.mtimeMs >= src.mtimeMs) return binPath;
      } catch {
        /* 未 compile 過 → compile */
      }
      const swiftc = await sdk.process.resolveExecutable({ candidates: ["swiftc", "/usr/bin/swiftc"] });
      if (!swiftc || !swiftc.path) throw new Error("找不到 swiftc（要 Xcode Command Line Tools）");
      const tmpPath = `${binPath}.${process.pid}.tmp`;
      const baseArgs = ["-o", tmpPath, LIVE_STT_SOURCE];
      let lastDetail = "";
      let lastFull = "";
      const attempt = async (extraArgs) => {
        try {
          await execFileAsync(swiftc.path, [...extraArgs, ...baseArgs], { timeout: LIVE_STT_BUILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
          return true;
        } catch (error) {
          lastFull = String(error?.stderr || error?.message || error || "").trim();
          lastDetail = summarizeSwiftcError(lastFull);
          return false;
        }
      };
      // 先跟 default SDK；唔得就逐個 SDK 試
      let built = await attempt([]);
      let sdkNote = "";
      if (!built) {
        const { dirs, fromLs, lsErrors } = await listMacSdkDirs();
        let candidates = dirs;
        const mismatch = /SDK is not supported by the compiler/i.test(lastFull);
        // default SDK 同 swiftc 唔夾：dirs 係 ls 讀返嚟（版本大先）→ 同最大版本號嘅 SDK（連 symlink 重複）都係 default，跳過唔再試
        if (mismatch && fromLs && candidates.length > 0) {
          const sdkVersion = (item) => {
            const m = String(item).match(/MacOSX(\d+(?:\.\d+)?)\.sdk$/);
            return m ? Number(m[1]) : -1;
          };
          const topVersion = sdkVersion(candidates[0]);
          candidates = candidates.filter((item) => sdkVersion(item) !== topVersion);
        }
        let tried = 0;
        for (const sdkPath of candidates) {
          tried += 1;
          if (await attempt(["-sdk", sdkPath])) {
            built = true;
            break;
          }
        }
        if (!built) {
          sdkNote = lsErrors.length
            ? `；${fromLs ? "部分 SDK 目錄讀唔到" : "SDK 目錄讀唔到"}（${lsErrors.join("；")}）——試過 ${tried} 個候選 SDK`
            : `；試過 ${tried} 個候選 SDK`;
        }
      }
      if (!built) {
        await fs.unlink(tmpPath).catch(() => {});
        throw new Error(`swiftc 編譯 live-stt.swift 失敗${sdkNote}${lastDetail ? "：" + lastDetail : ""}`);
      }
      await fs.rename(tmpPath, binPath);
      return binPath;
    })().catch((error) => {
      liveSttBuild = null;
      throw error;
    });
    return liveSttBuild;
  }

  /* 段同段之間併埋：英文（ASCII 字母數字開頭）加一個空格，中文直接黐 */
  function joinLiveSegments(segments) {
    let out = "";
    for (const raw of segments || []) {
      const seg = String(raw || "").trim();
      if (!seg) continue;
      if (out && !/\s$/.test(out) && !/^\s/.test(seg) && /^[A-Za-z0-9]/.test(seg)) out += " ";
      out += seg;
    }
    return out;
  }

  function liveSttSnapshot() {
    return {
      ok: true,
      state: liveStt.status,
      locale: liveStt.locale,
      partial: liveStt.partial,
      segments: liveStt.segments.slice(),
      text: joinLiveSegments(liveStt.segments),
      error: liveStt.error || null,
      since: liveStt.startedAt || null,
    };
  }

  async function startLiveStt(locale) {
    await endLiveStt(); // 收咗上一個先
    let binPath = null;
    try {
      binPath = await ensureLiveSttBinary();
    } catch (error) {
      liveStt.status = "error";
      liveStt.error = `即時辨識準備失敗：${errorText(error)}`;
      state.diag.liveStt = liveStt.error;
      return { ok: false, error: liveStt.error };
    }
    let proc = null;
    try {
      proc = spawn(binPath, [locale], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      liveStt.status = "error";
      liveStt.error = `即時辨識 helper 開唔到：${errorText(error)}`;
      state.diag.liveStt = liveStt.error;
      return { ok: false, error: liveStt.error };
    }
    liveStt.status = "starting";
    liveStt.locale = locale;
    liveStt.partial = "";
    liveStt.segments = [];
    liveStt.text = "";
    liveStt.error = null;
    liveStt.stderr = "";
    liveStt.proc = proc;
    liveStt.stopRequested = false;
    liveStt.startedAt = Date.now();
    LIVE_STT_CHILDREN.add(proc);

    let resolveReady = null;
    let resolveFinal = null;
    const readyP = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const finalP = new Promise((resolve) => {
      resolveFinal = resolve;
    });
    liveStt.finalPromise = finalP;
    const settleReady = (result) => {
      if (resolveReady) {
        const fn = resolveReady;
        resolveReady = null;
        fn(result);
      }
    };
    const settleFinal = (text) => {
      if (resolveFinal) {
        const fn = resolveFinal;
        resolveFinal = null;
        fn(typeof text === "string" ? text : "");
      }
    };

    const handleLine = (line) => {
      const raw = line.trim();
      if (!raw) return;
      let msg = null;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.error) {
        const detail = typeof msg.message === "string" ? msg.message : "";
        liveStt.error = liveSttErrorText(String(msg.error), detail);
        liveStt.status = "error";
        state.diag.liveStt = liveStt.error;
        settleReady({ ok: false, error: liveStt.error });
        if (msg.done === true) settleFinal(joinLiveSegments(liveStt.segments));
        return;
      }
      if (msg.ready === true) {
        if (liveStt.status === "starting") liveStt.status = "listening";
        state.diag.liveStt = `listening（${locale}）`;
        settleReady({ ok: true });
        return;
      }
      if (msg.done === true) {
        liveStt.partial = "";
        liveStt.text = joinLiveSegments(liveStt.segments);
        if (liveStt.status !== "error") liveStt.status = "done";
        state.diag.liveStt = `done（${liveStt.text.length} 字，${liveStt.segments.length} 段，${locale}）`;
        settleFinal(liveStt.text);
        return;
      }
      if (typeof msg.text === "string") {
        const next = msg.text.slice(0, LIVE_STT_PARTIAL_MAX);
        if (msg.final === true) {
          /* 一段定稿（dictation：helper 仲聽緊，唔係 done）；記入 segments、partial 清空 */
          const seg = next.trim();
          if (seg) liveStt.segments.push(seg);
          liveStt.partial = "";
          liveStt.text = joinLiveSegments(liveStt.segments);
          if (liveStt.status === "starting") liveStt.status = "listening";
          state.diag.liveStt = `listening（${locale}，已定稿 ${liveStt.segments.length} 段）`;
          return;
        }
        liveStt.partial = next;
      }
    };

    let buffer = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      liveStt.stderr = (liveStt.stderr + chunk).slice(-600);
    });
    proc.stdin.on("error", () => {});
    proc.on("error", (error) => {
      liveStt.error = `即時辨識 helper 開唔到：${errorText(error)}`;
      liveStt.status = "error";
      state.diag.liveStt = liveStt.error;
      settleReady({ ok: false, error: liveStt.error });
      settleFinal(liveStt.text || liveStt.partial);
    });
    proc.on("exit", (code, signal) => {
      LIVE_STT_CHILDREN.delete(proc);
      if (liveStt.proc === proc) liveStt.proc = null;
      const stopping = liveStt.stopRequested;
      if (!stopping && liveStt.status !== "done" && liveStt.status !== "idle") {
        if (!liveStt.error) {
          const tail = liveStt.stderr.trim().slice(0, 200);
          liveStt.error = `即時辨識中止（code=${code}${signal ? "，" + signal : ""}）${tail ? "：" + tail : ""}`;
          state.diag.liveStt = liveStt.error;
        }
        liveStt.status = "error";
      } else if (liveStt.status === "stopping" || liveStt.status === "listening" || liveStt.status === "starting") {
        if (!liveStt.text) liveStt.text = liveStt.partial;
        if (liveStt.status !== "error") liveStt.status = "done";
      }
      settleReady(liveStt.error ? { ok: false, error: liveStt.error } : { ok: true });
      settleFinal(liveStt.text || liveStt.partial);
    });

    const readyRace = await withTimeout(readyP, LIVE_STT_READY_TIMEOUT_MS, () => ({
      ok: false,
      error: "即時辨識啟動逾時（等不到 helper 準備好）",
    }));
    const ready = readyRace.value || { ok: false, error: "即時辨識啟動失敗" };
    if (!ready.ok) {
      liveStt.stopRequested = true;
      if (!liveStt.error) liveStt.error = ready.error;
      liveStt.status = "error";
      state.diag.liveStt = liveStt.error;
      try {
        proc.kill();
      } catch {
        /* 已 exit */
      }
      return { ok: false, error: liveStt.error };
    }
    return { ok: true, state: "listening", locale };
  }

  async function endLiveStt() {
    const proc = liveStt.proc;
    if (!proc) {
      if (liveStt.status === "listening" || liveStt.status === "starting") {
        liveStt.status = liveStt.text || liveStt.partial ? "done" : "idle";
      }
      const fallbackText = joinLiveSegments(liveStt.segments) || liveStt.partial || "";
      return { ok: true, text: fallbackText };
    }
    liveStt.stopRequested = true;
    if (liveStt.status !== "error") liveStt.status = "stopping";
    const finalP = liveStt.finalPromise || Promise.resolve(joinLiveSegments(liveStt.segments));
    try {
      proc.stdin.write("stop\n");
    } catch {
      try {
        proc.kill();
      } catch {
        /* 已 exit */
      }
    }
    const race = await withTimeout(finalP, LIVE_STT_STOP_TIMEOUT_MS, () => null);
    if (race.timedOut) {
      try {
        proc.kill();
      } catch {
        /* 已 exit */
      }
      /* helper 冇 done：用已定稿嘅段＋最後 partial 砌個結果 */
      const tail = liveStt.partial || "";
      if (tail) {
        liveStt.segments.push(tail);
        liveStt.partial = "";
      }
      liveStt.text = joinLiveSegments(liveStt.segments);
      if (liveStt.status !== "error") liveStt.status = "done";
    }
    if (liveStt.proc === proc) liveStt.proc = null;
    liveStt.finalPromise = null;
    let text = joinLiveSegments(liveStt.segments);
    if (!text) {
      /* 舊 protocol fallback（冇 segments）：用 text／partial */
      text = liveStt.text || liveStt.partial || "";
      if (text && !liveStt.segments.length) liveStt.segments = [text];
    }
    liveStt.text = text;
    liveStt.partial = "";
    state.diag.liveStt = `done（${text.length} 字，${liveStt.segments.length} 段，${liveStt.locale || ""}）`;
    return { ok: true, text };
  }

  // ---- 後端路由（頁面用 hana.api.fetch 呼叫） ----

  await sdk.routes.register((app) => {
    app.get("/live", async (c) => {
      // 0.13.0：member 名單由設定讀（懶讀；改設定最多 MEMBER_REFRESH_MS 後生效）
      try {
        await ensureMembers();
      } catch (error) {
        state.diag.lastError = `讀取設定失敗：${errorText(error)}`;
      }
      const after = intInRange(c.req.query("after"), 0, 0, Number.MAX_SAFE_INTEGER);
      return c.json({
        ok: true,
        items: state.live.filter((item) => item.seq > after),
        cursor: state.seq,
        room: roomName(), // 0.13.2：房名（設定 roomName；留空 = 「房」）
        waiting: { ...state.waiting },
        delayed: state.delayed ? { aliases: [...state.delayed.aliases], names: [...state.delayed.names], at: state.delayed.at } : null,
        members: state.members.map((member) => ({ alias: member.alias, name: member.name, slot: member.slot, configured: member.configured })),
        user: { alias: USER.alias, name: USER.name },
        diag: state.diag,
      });
    });

    // 0.13.0：列 session（title ＋ 啟動 id）—— 設定頁要填 session id，房裡這則幫用戶找
    app.get("/sessions", async (c) => {
      try {
        const reply = await sdk.sessions.list({ scope: "all", lifecycle: "active" });
        const rows = [];
        for (const row of reply?.sessions || []) {
          if (!row?.sessionId) continue;
          rows.push({
            sessionId: row.sessionId,
            title: cleanString(row.title) || cleanString(row.firstMessage) || "（沒有標題）",
            agentName: cleanString(row.agentName),
            messageCount: typeof row.messageCount === "number" ? row.messageCount : null,
            modified: typeof row.modified === "number" || typeof row.modified === "string" ? row.modified : null,
          });
        }
        rows.sort((a, b) => {
          const ta = typeof a.modified === "number" ? a.modified : Date.parse(String(a.modified || "")) || 0;
          const tb = typeof b.modified === "number" ? b.modified : Date.parse(String(b.modified || "")) || 0;
          return tb - ta;
        });
        return c.json({ ok: true, sessions: rows.slice(0, 100), total: rows.length });
      } catch (error) {
        return c.json({ ok: false, error: `讀取 session 清單失敗：${errorText(error)}` }, 500);
      }
    });

    app.get("/history", async (c) => {
      try {
        await ensureMembers();
        const limit = intInRange(c.req.query("limit"), 30, 1, 100);
        const cursor = intInRange(c.req.query("cursor"), 0, 0, 1_000_000);
        const wantFresh = c.req.query("refresh") === "1";
        const now = Date.now();
        const hostStale = now - state.hostHistory.fetchedAt > HOST_HISTORY_TTL_MS;
        if (now >= state.hostHistory.retryAfter && (wantFresh || (cursor === 0 && hostStale))) {
          await refreshHostHistory();
        }
        const all = timeline();
        const end = Math.max(0, all.length - cursor);
        const start = Math.max(0, end - limit);
        const items = all.slice(start, end);
        return c.json({
          ok: true,
          items,
          cursor: cursor + items.length,
          hasMore: start > 0,
          total: all.length,
          history: {
            host: hostHistoryStatus(),
            stored: state.log.length,
          },
        });
      } catch (error) {
        return c.json({ ok: false, error: `讀取舊訊息失敗：${errorText(error)}` }, 500);
      }
    });

    app.post("/send", async (c) => {
      let body = null;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "訊息格式不正確（需要 JSON）" }, 400);
      }
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (!hasVisible(text)) return c.json({ ok: false, error: "沒有文字" }, 400);
      if (text.length > MAX_TEXT_LENGTH) {
        return c.json({ ok: false, error: `訊息太長（上限 ${MAX_TEXT_LENGTH} 字）` }, 400);
      }

      // ---- @ 提及（0.13.0：由設定的顯示名生成）----
      // @某位 member 的顯示名／alias → 只送給那位；@所有人 → 全部；
      // 只 @使用者（冇 @ member）→ 純文字標記、只上房（冇送出）；
      // 冇 @ → 全部 member 送。
      try {
        await ensureMembers();
      } catch (error) {
        state.diag.lastError = `讀取設定失敗：${errorText(error)}`;
      }
      const roomMembers = configuredMembers();
      if (!roomMembers.length) {
        return c.json(
          { ok: false, error: "還沒設定 member：去 Hana「設定 → 多聲房」填成員 1／2 的 session id（房的右上角 ⚙ 有 session id 清單）" },
          400
        );
      }
      const mentions = parseMentions(text, state.members);
      const mentionAll = mentions.includes(MENTION_ALL);
      const mentionedAliases = mentions.filter((alias) => alias !== MENTION_ALL && alias !== USER.alias);
      const mentionOnlyUser = !mentionAll && mentionedAliases.length === 0 && mentions.includes(USER.alias);
      let targets = [];
      if (mentionAll) targets = roomMembers.slice();
      else if (mentionedAliases.length) targets = roomMembers.filter((member) => mentionedAliases.includes(member.alias));
      else if (mentionOnlyUser) targets = [];
      else targets = roomMembers.slice();
      const toField = mentions.length > 0 ? mentions : undefined;

      // 這一輪「使用者說」的時間 = 她按下送出的瞬間（send 都未發生）。
      // 之後才 await send：如果等它們回來才用 Date.now()，對方快到嘅回覆
      // （message.timestamp 係「開始生成」嘅一刻）可能早過呢個時間 → 回覆排到上面。
      const sentAt = Date.now();
      const outboundText = `${ROOM_SEND_PREFIX}${text}`; // 送去 session 嘅版本（含【房】標記）
      const delayMs = secondSendDelayMs();
      const results = [];
      let anyAccepted = false;
      let delayedInfo = null;

      if (targets.length > 0) {
        /* 順序送（0.11.0）：新 /send 之前，上一輪仲等緊嘅接力未送嘅，即刻送咗先（唔好死鎖；順序唔會亂） */
        if (state.delayed) await runDelayedSend("new-send");

        state.roundSeq += 1;
        /* round-robin（0.13.0）：第 1 輪 member0 先，第 2 輪 member1 先…（delay 0 時一樣 rotation，只係即刻送） */
        const ordered = rotateList(targets, state.roundSeq - 1);
        const first = ordered[0];
        const rest = ordered.slice(1);

        const seqAtSend = state.seq; // 接力補充用：seq 大過呢個嘅先算「第一棒送出之後嘅房回覆」
        const r1 = await deliverToMember(first, outboundText, sentAt);
        results.push(r1);
        if (r1.accepted) anyAccepted = true;

        if (rest.length && delayMs > 0) {
          /* 其餘各位：delayMs 之後送（原句＋房間補充）；佢哋嘅回覆照上房（deliverToMember 會排 pendingQueue） */
          const at = Date.now() + delayMs;
          const timer = setTimeout(() => {
            void runDelayedSend("timer");
          }, delayMs);
          state.delayed = {
            timer,
            aliases: rest.map((member) => member.alias),
            names: rest.map((member) => member.name),
            at,
            firstAlias: first.alias,
            original: text,
            since: sentAt,
            seqAt: seqAtSend,
          };
          delayedInfo = { aliases: rest.map((member) => member.alias), names: rest.map((member) => member.name), at };
        } else {
          /* delay 0（測試用／舊行為）：其餘各位即時送，唔加補充 */
          for (const member of rest) {
            const r = await deliverToMember(member, outboundText, sentAt);
            results.push(r);
            if (r.accepted) anyAccepted = true;
          }
        }
      }

      // accepted:true 只代表對方收到了，不代表讀了 —— 訊息流上只顯示「使用者 說」＋「等回」。
      // @使用者（冇 @ member）：純文字標記 → ok:true、上房、冇結果／冇送出、唔開新一輪。
      const items = [];
      if (anyAccepted || mentionOnlyUser || delayedInfo) {
        items.push(pushLive({ who: USER.alias, name: USER.name, kind: "user", text, time: sentAt, to: toField }));
      }
      if (anyAccepted || delayedInfo) {
        // 新一輪（使用者發話）：轉述窗口由呢刻重新計，每位轉述次數歸零
        state.round = { since: sentAt };
        for (const alias of Object.keys(state.forwardCount)) state.forwardCount[alias] = 0;
      }
      return c.json({
        ok: anyAccepted || mentionOnlyUser || Boolean(delayedInfo),
        items,
        cursor: state.seq,
        waiting: { ...state.waiting },
        results,
        mentions,
        delayed: delayedInfo,
      });
    });

    app.get("/sound", async (c) => {
      try {
        const sound = await loadSound();
        return c.json({ ok: true, mime: sound.mime, base64: sound.base64 });
      } catch (error) {
        return c.json({ ok: false, error: `提示音不可用：${errorText(error)}` }, 500);
      }
    });

    app.post("/stt-start", async (c) => {
      let body = null;
      try {
        body = await c.req.json();
      } catch {
        body = null;
      }
      const requested = typeof body?.locale === "string" ? body.locale : "";
      if (requested && !STT_LOCALES.includes(requested)) {
        return c.json({ ok: false, error: `不支援的語言（可用：${STT_LOCALES.join("／")}）` }, 400);
      }
      const locale = requested || STT_DEFAULT_LOCALE;
      const result = await startLiveStt(locale);
      if (!result.ok) return c.json({ ok: false, error: result.error, state: liveStt.status, locale });
      return c.json({ ok: true, state: "listening", locale });
    });

    app.get("/stt-state", (c) => c.json(liveSttSnapshot()));

    app.post("/stt-stop", async (c) => {
      const result = await endLiveStt();
      const text = typeof result.text === "string" ? result.text.trim() : "";
      return c.json({
        ok: true,
        text,
        partial: liveStt.partial,
        segments: liveStt.segments.slice(),
        state: liveStt.status,
        locale: liveStt.locale,
        error: liveStt.error || null,
      });
    });

    app.post("/transcribe", async (c) => {
      let body = null;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "音檔格式不正確（需要 JSON）" }, 400);
      }
      const base64 = typeof body?.audioBase64 === "string" ? body.audioBase64 : "";
      if (!base64) return c.json({ ok: false, error: "沒有音檔" }, 400);
      if (base64.length > STT_MAX_BASE64_CHARS) return c.json({ ok: false, error: "錄音太長（超過上限）" }, 413);
      const mimeType = typeof body?.mimeType === "string" ? body.mimeType : "";
      const requested = typeof body?.locale === "string" ? body.locale : "";
      if (requested && !STT_LOCALES.includes(requested)) {
        return c.json({ ok: false, error: `不支援的語言（可用：${STT_LOCALES.join("／")}）` }, 400);
      }
      const locale = requested || STT_DEFAULT_LOCALE;
      let audioBuffer = null;
      try {
        audioBuffer = Buffer.from(base64, "base64");
      } catch {
        audioBuffer = null;
      }
      if (!audioBuffer || !audioBuffer.length) return c.json({ ok: false, error: "無法解碼音檔" }, 400);
      try {
        const result = await transcribeAudio(audioBuffer, mimeType, locale);
        return c.json({ ok: true, text: result.text, state: result.state, locale });
      } catch (error) {
        return c.json({ ok: false, error: errorText(error), locale }, 500);
      }
    });
  });

  // ---- tool：room_say（給房裡頭 member 在回覆途中分段貼上群聊用）----
  // 唔受隱私閘（pending）限制：tool 係它們主動貼，直接 pushLive（順便 recordLog）。

  function aliasFromContext(context) {
    const sessionId = typeof context?.sessionId === "string" ? context.sessionId : null;
    if (sessionId) {
      const member = state.members.find((item) => item.sessionId === sessionId);
      if (member) return member.alias;
    }
    const sessionPath = typeof context?.sessionPath === "string" ? context.sessionPath : null;
    if (sessionPath) {
      const known = state.paths.get(sessionPath);
      if (known) return known;
      for (const [alias, knownPath] of state.pathOf.entries()) {
        if (knownPath === sessionPath) return alias;
      }
    }
    return null;
  }

  /** 錯誤訊息用：現時 member 的 alias 列表。 */
  function memberAliasList() {
    const list = configuredMembers().map((member) => member.alias);
    return list.length ? list.join("、") : "（還沒有設定 member）";
  }

  let roomSayTool = null;
  try {
    roomSayTool = await sdk.tools.register({
      name: "room_say",
      description:
        "把一段文字貼進「多聲房」房間的訊息流（給房裡的人看）。要分段說就一個回合多次呼叫，每次一條。" +
        "正常回覆有【群聊】標記會自動上房，不需要再呼叫 room_say；這個 tool 是主動貼上（例如想分段、或想補一句）。",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "要貼上群聊的那條訊息（純文字）" },
          who: { type: "string", description: "可選；member 的 alias 或顯示名。一般由呼叫者的 session 自動判斷" },
        },
        required: ["text"],
      },
      execute: async (args) => {
        const text = typeof args?.text === "string" ? args.text.trim() : "";
        if (!hasVisible(text)) {
          return { content: [{ type: "text", text: "room_say 需要 text（不能空白）。" }], isError: true };
        }
        if (text.length > ROOM_SAY_MAX_CHARS) {
          return { content: [{ type: "text", text: `room_say 太長（上限 ${ROOM_SAY_MAX_CHARS} 字）；要分段就多次呼叫。` }], isError: true };
        }
        await ensureMembers();
        let member = null;
        const contextAlias = aliasFromContext(args?.context);
        if (contextAlias) member = state.members.find((item) => item.alias === contextAlias) || null;
        if (!member) member = memberByAliasOrName(args?.who);
        if (!member) {
          return {
            content: [
              {
                type: "text",
                text: `room_say 無法判斷是哪個 session 在說話（context 對不上房裡任何 member）；可以加 who（member 的 alias：${memberAliasList()}）。`,
              },
            ],
            isError: true,
          };
        }
        const item = pushLive({ who: member.alias, name: member.name, kind: "assistant", text, time: Date.now() });
        await forwardToOtherSide(member.alias, text);
        return { content: [{ type: "text", text: `已貼上群聊 ✦ ${member.name}：${text}` }], details: { roomItemId: item.id, seq: item.seq } };
      },
    });
  } catch (error) {
    state.diag.lastError = `註冊 room_say 失敗：${errorText(error)}`;
  }
  void roomSayTool;

  // room_at：貼一句並 @ 指定對象（顯示標籤「對…說」）。who 接受 member 的 alias／顯示名、使用者（ruoyu）、或者 all（所有人）。
  let roomAtTool = null;
  try {
    roomAtTool = await sdk.tools.register({
      name: "room_at",
      description:
        "在「多聲房」房間的訊息流貼一句，並且 @ 指定對象（房間會顯示「對…說」的標籤）。" +
        "who：房裡 member 的 alias 或顯示名、ruoyu（使用者）、all（所有人）。貼的就是你真正想說的那句，不要加前綴。",
      parameters: {
        type: "object",
        properties: {
          who: { type: "string", description: "@ 的對象：member 的 alias／顯示名、ruoyu（使用者）或 all（所有人）" },
          text: { type: "string", description: "要貼上群聊的那條訊息（純文字）" },
        },
        required: ["who", "text"],
      },
      execute: async (args) => {
        const rawTarget = typeof args?.who === "string" ? args.who.trim() : "";
        const text = typeof args?.text === "string" ? args.text.trim() : "";
        await ensureMembers();
        let target = null;
        if (rawTarget === USER.alias || rawTarget === USER.name) target = USER.alias;
        else if (rawTarget.toLowerCase() === MENTION_ALL) target = MENTION_ALL;
        else {
          const member = memberByAliasOrName(rawTarget);
          if (member) target = member.alias;
        }
        if (!target) {
          return {
            content: [
              {
                type: "text",
                text: `room_at 的 who 必須是房裡 member 的 alias／顯示名（${memberAliasList()}）、${USER.alias}（使用者），或者 ${MENTION_ALL}（所有人）。`,
              },
            ],
            isError: true,
          };
        }
        if (!hasVisible(text)) {
          return { content: [{ type: "text", text: "room_at 需要 text（不能空白）。" }], isError: true };
        }
        if (text.length > ROOM_SAY_MAX_CHARS) {
          return { content: [{ type: "text", text: `room_at 太長（上限 ${ROOM_SAY_MAX_CHARS} 字）；要分段就多次呼叫。` }], isError: true };
        }
        const contextAlias = aliasFromContext(args?.context);
        const member = contextAlias ? state.members.find((item) => item.alias === contextAlias) : null;
        if (!member) {
          return {
            content: [
              {
                type: "text",
                text: `room_at 無法判斷是哪個 session 在說話（context 對不上房裡任何 member：${memberAliasList()}）。`,
              },
            ],
            isError: true,
          };
        }
        const item = pushLive({ who: member.alias, name: member.name, kind: "assistant", text, time: Date.now(), to: [target] });
        await forwardToOtherSide(member.alias, text);
        return {
          content: [{ type: "text", text: `已貼上群聊並 @ ${mentionLabel(target)} ✦ ${member.name}：${text}` }],
          details: { roomItemId: item.id, seq: item.seq, to: target },
        };
      },
    });
  } catch (error) {
    state.diag.lastError = `註冊 room_at 失敗：${errorText(error)}`;
  }
  void roomAtTool;

  let subscription = null;
  try {
    subscription = await sdk.bus.subscribe(onBusEvent, { types: ["message_end", "turn_end", "agent_end"] });
    state.diag.subscribe = "ok";
  } catch (error) {
    state.diag.subscribe = `failed: ${errorText(error)}`;
    state.diag.lastError = `收不到回覆：${errorText(error)}`;
  }
  void subscription;

  await loadLog();
  await loadHostHistoryState();

  // 0.13.0：setup 階段讀唔到設定（sdk.config 要 app 載入完成先通）——
  // member／sessionPath 由 /live、/send、/history 同 bus 事件觸發的 ensureMembers() 懶讀。
  lastPathRefresh = Date.now();
  // 即時語音辨識：載入時背景預編譯 helper（第一次按 🎤 就唔使等 compile）
  if (process.platform === "darwin") {
    void ensureLiveSttBinary().catch((error) => {
      state.diag.liveStt = `預編譯失敗：${errorText(error)}`;
    });
  }
  await sdk.logger.info("session-group-chat loaded");
});
