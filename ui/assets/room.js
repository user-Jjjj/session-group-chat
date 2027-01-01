import { hana } from "./sdk.js";

const POLL_MS = 1200;
const PAGE_SIZE = 30;
const DEDUPE_WINDOW_MS = 120_000;
const MAX_TEXTAREA_PX = 132;
const MIC_MAX_RECORD_MS = 120_000; // 最長錄 2 分鐘（之後自動停）
const LIVE_STT_POLL_MS = 400; // 即時轉錄（0.12.0）：每 0.4 秒 poll /stt-state 最新 partial
const LIVE_LISTENING_HINT = "正在聽…（即時轉錄中，再按一下停止）";
// MediaRecorder 的 mimeType：優先用 Apple 語音辨識吃得下嘅 mp4/m4a，其次 webm/ogg
const MIC_MIME_CANDIDATES = ["audio/mp4", "audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];

const els = {
  conn: document.getElementById("conn"),
  connText: document.getElementById("conn-text"),
  notice: document.getElementById("notice"),
  flow: document.getElementById("flow"),
  waiting: document.getElementById("waiting"),
  input: document.getElementById("input"),
  send: document.getElementById("send"),
  hint: document.getElementById("hint"),
  mic: document.getElementById("mic"),
  voice: document.getElementById("voice"),
  mention: document.getElementById("mention"),
  soundToggle: document.getElementById("sound-toggle"),
  idsToggle: document.getElementById("ids-toggle"),
  idsPanel: document.getElementById("ids-panel"),
  roomTitle: document.getElementById("room-title"),
};

// @ 提及選單（0.13.0）：由設定裡的 member 名單生成（顯示名），另加「所有人」；使用者唔在選單
const MENTION_ALL = "all";
let mentionState = null; // { start, end, items, index }

// 新訊息提示音（macOS 系統聲，經後端 /sound 取 WAV）
let soundEnabled = true;
try {
  soundEnabled = window.localStorage.getItem("room.sound") !== "off";
} catch {
  soundEnabled = true;
}
let soundAudio = null;
let soundLoading = null;

// member 名單同使用者名由後端 /live 送來（後端由 app 設定讀；房間自己不再寫死）
let user = { alias: "ruoyu", name: "使用者" };
let members = [];
const ROOM_NAME_DEFAULT = "房";
let roomName = ROOM_NAME_DEFAULT;

/** 0.13.2：房名（設定 roomName；留空 = 「房」）—— 同時改房頂同頁面標題 */
function setRoomName(raw) {
  const name = typeof raw === "string" && raw.trim() ? raw.trim() : ROOM_NAME_DEFAULT;
  if (name === roomName) return;
  roomName = name;
  if (els.roomTitle) els.roomTitle.textContent = name;
  document.title = name;
}

const items = []; // 依時間升序
const seen = new Set(); // item.id
let liveCursor = 0; // /live 的 seq 游標
let historyCursor = 0; // 已載入幾條舊訊息（由新到舊）
let historyHasMore = false;
let loadingOlder = false;
let sending = false;
let pollTimer = null;
let noticeText = null;

// 錄音（按一下開始，再按一下停）
let recorder = null;
let recorderChunks = [];
let micStream = null;
let recording = false;
let transcribing = false;
let micAutoStopTimer = null;
let liveMic = false; // 用緊即時轉錄（Swift helper；/stt-start → /stt-state → /stt-stop）
let liveSttTimer = null; // poll timer
let liveSttPrev = ""; // 當前段最後 partial（計 delta 用；唔係輸入框內容）
let liveSttSegCount = 0; // 已消化幾多個定稿段（/stt-state 嘅 segments）
let liveSttWarned = false; // partial 突然變短／改寫時，狀態行提示過未
let liveSttMismatch = false; // 有 diff 唔對（改寫）→ 收尾提示（sticky）
let liveSttAppended = false; // 今次 session 有冇 append 過

// ---------- 小工具 ----------

async function api(path, init) {
  const response = await hana.api.fetch(path, init);
  const raw = await response.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    throw new Error((data && data.error) || `HTTP ${response.status}`);
  }
  if (!data) throw new Error("回覆格式不對");
  return data;
}

function formatTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const now = new Date();
  const time = date.toLocaleTimeString("zh-Hant", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (date.toDateString() === now.toDateString()) return time;
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

/**
 * 次序：時間升序；同一刻「使用者」（user）排先，最後用 id 穩定排序。
 * 回覆嘅 message.timestamp 係「開始生成」嘅一刻，可能同送出嗰刻差唔多，所以同分要 user 先。
 */
function kindRank(item) {
  return item.kind === "user" ? 0 : 1;
}

function compareItems(a, b) {
  return (a.time || 0) - (b.time || 0) || kindRank(a) - kindRank(b) || a.id.localeCompare(b.id);
}

// 0.12.x 舊記錄的 alias（寫死年代的 sapling／shi）；只為舊訊息的「對…說」標籤好看，唔影響新邏輯
const LEGACY_NAMES = { sapling: "Agent A", shi: "Agent B" };

function nameOf(alias) {
  if (alias === user.alias) return user.name;
  if (alias === MENTION_ALL) return "所有人";
  const found = members.find((member) => member.alias === alias);
  return found ? found.name : LEGACY_NAMES[alias] || alias;
}

function mentionLabelOf(alias) {
  return nameOf(alias);
}

/** @ 選單的候選：已設定的 member（顯示名）＋ 所有人。 */
function mentionCandidates() {
  const list = members
    .filter((member) => member.configured !== false)
    .map((member) => ({ label: member.name, alias: member.alias }));
  if (list.length > 1) list.push({ label: "所有人", alias: MENTION_ALL });
  return list;
}

function setConn(state) {
  els.conn.dataset.state = state;
  els.connText.textContent = state === "online" ? "在線" : state === "offline" ? "斷線" : "連線中";
}

function setNotice(text) {
  if (text === noticeText) return;
  noticeText = text;
  els.notice.hidden = !text;
  els.notice.textContent = text || "";
}

function setHint(text) {
  els.hint.hidden = !text;
  els.hint.textContent = text || "";
}

// ---------- 合併／去重 ----------

function isDuplicateOfOtherSource(item) {
  return items.findIndex(
    (existing) =>
      existing.source !== item.source &&
      existing.kind === item.kind &&
      existing.who === item.who &&
      existing.text === item.text &&
      Math.abs((existing.time || 0) - (item.time || 0)) < DEDUPE_WINDOW_MS
  );
}

/**
 * history 與 live 可能重疊（App 啟動後、頁面載入前的那幾條）。
 * 同一條訊息兩邊都有時，留 history 那條（有穩定的 entry id）。
 */
function mergeItems(incoming) {
  let changed = false;
  for (const raw of incoming) {
    if (!raw || typeof raw.id !== "string" || seen.has(raw.id)) continue;
    const item = { ...raw, source: raw.source || "live" };
    const duplicateIndex = isDuplicateOfOtherSource(item);
    if (duplicateIndex >= 0) {
      if (item.source === "history") {
        const [dropped] = items.splice(duplicateIndex, 1);
        seen.delete(dropped.id);
      } else {
        continue;
      }
    }
    items.push(item);
    seen.add(item.id);
    changed = true;
  }
  if (changed) items.sort(compareItems);
  return changed;
}

// ---------- 畫面 ----------

function itemNode(item) {
  const article = document.createElement("article");
  const foundMember = members.find((member) => member.alias === item.who);
  article.className = `msg who-${item.who} kind-${item.kind || "assistant"}${foundMember && foundMember.slot ? ` who-slot-${foundMember.slot}` : ""}`;
  article.dataset.id = item.id;

  const head = document.createElement("div");
  head.className = "msg-head";

  const name = document.createElement("span");
  name.className = "msg-name";
  name.textContent = item.name || nameOf(item.who);

  const time = document.createElement("time");
  time.className = "msg-time";
  // session:history 嗰邊冇 timestamp → 唔顯示假時間
  time.textContent = item.notime ? "" : formatTime(item.time);

  head.append(name, time);

  if (Array.isArray(item.to) && item.to.length) {
    const badge = document.createElement("span");
    badge.className = "msg-to";
    badge.textContent = `（對${item.to.map(mentionLabelOf).join("、")}說）`;
    head.append(badge);
  }

  const body = document.createElement("div");
  body.className = "msg-text";
  body.textContent = item.text || "";

  article.append(head, body);
  return article;
}

function render() {
  const flow = els.flow;
  const previousHeight = flow.scrollHeight;
  const previousTop = flow.scrollTop;
  const atBottom = previousHeight - previousTop - flow.clientHeight < 48;

  const fragment = document.createDocumentFragment();

  const older = document.createElement("div");
  older.className = "older";
  older.hidden = !historyHasMore;
  older.textContent = loadingOlder ? "載入中…" : "向上捲動，載入更舊的訊息";
  fragment.appendChild(older);

  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = loadingOlder ? "正在讀取舊訊息…" : "還沒有訊息。從現在起，房間會記錄所有訊息（reload 後仍然保留）。";
    fragment.appendChild(empty);
  }

  for (const item of items) fragment.appendChild(itemNode(item));

  flow.replaceChildren(fragment);

  if (atBottom) flow.scrollTop = flow.scrollHeight;
  else flow.scrollTop = previousTop + (flow.scrollHeight - previousHeight);
}

function applyWaiting(waiting, delayed) {
  const waitingNames = [];
  for (const member of members) {
    if (member.configured === false) continue;
    if (waiting && waiting[member.alias] === true) waitingNames.push(member.name);
  }
  const parts = [];
  if (waitingNames.length) parts.push(`已送出，等待回覆：${waitingNames.join("、")}`);
  // 順序送（0.11.0；0.13.0：其餘各位一個 timer 送）
  if (delayed && ((Array.isArray(delayed.names) && delayed.names.length) || delayed.name)) {
    const names = Array.isArray(delayed.names) && delayed.names.length ? delayed.names : [delayed.name || delayed.alias];
    const secs = Math.max(0, Math.ceil((Number(delayed.at) - Date.now()) / 1000));
    parts.push(`下一棒：${names.join("、")}（${Number.isFinite(secs) ? secs : 0} 秒後送出）`);
  }
  els.waiting.hidden = parts.length === 0;
  els.waiting.textContent = parts.join("；");
  els.waiting.title = waitingNames.length ? "accepted 只代表對方收到，不代表讀了" : "";
}

function applyDiag(diag) {
  if (!diag) return;
  const problems = [];
  if (typeof diag.subscribe === "string" && diag.subscribe !== "ok" && diag.subscribe !== "pending") {
    problems.push(`收不到回覆（${diag.subscribe}）`);
  }
  if (diag.resolved) {
    for (const member of members) {
      if (diag.resolved[member.alias] === false) problems.push(`讀取 ${member.name} 的對話失敗`);
    }
  }
  if (diag.history) problems.push(diag.history);
  if (typeof diag.storage === "string" && diag.storage.startsWith("failed")) {
    problems.push(`無法保存房間記錄（${diag.storage}）`);
  }
  if (diag.setup) problems.push(diag.setup);
  if (diag.lastError) problems.push(diag.lastError);
  setNotice(problems.length ? [...new Set(problems)].join("；") : null);
}

// ---------- 資料 ----------

async function pollLive() {
  const data = await api(`live?after=${liveCursor}`);
  if (data.ok !== true) throw new Error(data.error || "回覆格式不對");
  if (Array.isArray(data.members)) {
    const next = data.members;
    const changed = next.length !== members.length
      || next.some((m, i) => !members[i] || m.alias !== members[i].alias || m.name !== members[i].name || m.slot !== members[i].slot);
    members = next;
    if (changed) render();
  }
  if (typeof data.room === "string") setRoomName(data.room);
  if (data.user && typeof data.user === "object" && typeof data.user.name === "string" && data.user.name) {
    user = { alias: typeof data.user.alias === "string" && data.user.alias ? data.user.alias : user.alias, name: data.user.name };
  }
  if (typeof data.cursor === "number") liveCursor = Math.max(liveCursor, data.cursor);
  applyWaiting(data.waiting || {}, data.delayed);
  applyDiag(data.diag);
  if (Array.isArray(data.items) && data.items.length) {
    if (mergeItems(data.items.map((item) => ({ ...item, source: "live" })))) {
      render();
      // 房裡有新訊息（/live 輪詢收到的新嘢）就播一下；自己 send() 嘅回音唔計
      void playChime();
    }
  }
}

async function loadHistory({ fresh }) {
  if (loadingOlder && !fresh) return;
  if (!fresh && !historyHasMore) return;
  loadingOlder = true;
  render();
  try {
    const cursor = fresh ? 0 : historyCursor;
    const query = `history?limit=${PAGE_SIZE}&cursor=${cursor}${fresh ? "&refresh=1" : ""}`;
    const data = await api(query);
    if (data.ok !== true) throw new Error(data.error || "回覆格式不對");
    if (fresh) {
      historyCursor = 0;
      historyHasMore = false;
    }
    mergeItems((data.items || []).map((item) => ({ ...item, source: "history" })));
    historyCursor = typeof data.cursor === "number" ? data.cursor : historyCursor + (data.items || []).length;
    historyHasMore = data.hasMore === true;
  } catch (error) {
    setNotice(`讀取舊訊息失敗：${error.message}`);
  } finally {
    loadingOlder = false;
    render();
  }
}

async function send() {
  if (sending) return;
  const text = els.input.value.trim();
  if (!text) return;
  sending = true;
  els.send.disabled = true;
  setHint(null);
  try {
    const data = await api("send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (typeof data.cursor === "number") liveCursor = Math.max(liveCursor, data.cursor);
    applyWaiting(data.waiting || {}, data.delayed);
    if (Array.isArray(data.items) && data.items.length) {
      mergeItems(data.items.map((item) => ({ ...item, source: "live" })));
    }
    const failed = (data.results || []).filter((result) => !result.ok);
    if (failed.length) {
      setHint(failed.map((result) => `未能送出到 ${result.name}：${result.error}`).join("；"));
    } else if (data.ok !== true) {
      setHint(data.error || "訊息沒有送出");
    }
    if (data.ok === true) {
      els.input.value = "";
      autoGrow();
    }
    render();
  } catch (error) {
    // 甚麼都沒送到：文字留在輸入框，講明未送出
    setHint(`送出失敗：${error.message}（訊息未送出）`);
  } finally {
    sending = false;
    els.send.disabled = false;
    els.input.focus();
  }
}

// ---------- 錄音 → 語音辨識（辨識完只填入輸入框，唔自動送） ----------

function setVoice(text) {
  els.voice.hidden = !text;
  els.voice.textContent = text || "";
}

function setMicUi(state) {
  els.mic.dataset.state = state; // idle | recording | busy
  els.mic.setAttribute("aria-pressed", state === "recording" ? "true" : "false");
  els.mic.disabled = state === "busy";
  els.mic.textContent = state === "recording" ? "⏹" : "🎤";
  els.mic.title = state === "recording" ? "再按一下停止（並識別）" : "按一下開始錄音";
}

function stopMicTracks() {
  if (micStream) {
    for (const track of micStream.getTracks()) track.stop();
  }
  micStream = null;
}

function pickMicMime() {
  if (typeof window.MediaRecorder?.isTypeSupported !== "function") return "";
  for (const candidate of MIC_MIME_CANDIDATES) {
    if (window.MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "";
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("無法讀取錄音檔"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}

async function startRecording() {
  if (transcribing || recording) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    setVoice("這個環境不支援錄音（沒有 getUserMedia）");
    return;
  }
  // 0.12.0：先試即時轉錄（/stt-start → Swift helper 邊講邊出 partial）；唔得就 fallback 舊 MediaRecorder
  transcribing = true;
  setMicUi("busy");
  setVoice("語音辨識準備中…（第一次可能要等幾秒）");
  let live = null;
  try {
    live = await api("stt-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ locale: "zh-HK" }),
    });
  } catch (error) {
    live = { ok: false, error: error?.message || String(error) };
  }
  transcribing = false;
  if (live && live.ok === true) {
    liveMic = true;
    liveSttPrev = "";
    liveSttSegCount = 0;
    liveSttWarned = false;
    liveSttMismatch = false;
    liveSttAppended = false;
    recording = true;
    setMicUi("recording");
    setVoice(LIVE_LISTENING_HINT);
    liveSttTimer = window.setInterval(() => void pollLiveStt(), LIVE_STT_POLL_MS);
    micAutoStopTimer = window.setTimeout(() => stopRecording(), MIC_MAX_RECORD_MS);
    return;
  }
  await startLegacyRecording((live && live.error) || "未知錯誤");
}

/* 舊方法（fallback）：MediaRecorder 錄 → 停 → /transcribe（osascript 一次過識別） */
async function startLegacyRecording(reason) {
  if (typeof window.MediaRecorder === "undefined") {
    setMicUi("idle");
    setVoice("這個環境不支援錄音（沒有 MediaRecorder）");
    return;
  }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    setMicUi("idle");
    setVoice(`無法開啟麥克風：${error?.message || error}（需要麥克風權限）`);
    return;
  }
  const mime = pickMicMime();
  try {
    recorder = mime ? new window.MediaRecorder(micStream, { mimeType: mime }) : new window.MediaRecorder(micStream);
  } catch (error) {
    stopMicTracks();
    recorder = null;
    setMicUi("idle");
    setVoice(`無法開始錄音：${error?.message || error}`);
    return;
  }
  recorderChunks = [];
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) recorderChunks.push(event.data);
  };
  recorder.onstop = () => void finishRecording();
  recorder.onerror = (event) => {
    setVoice(`錄音錯誤：${event?.error?.message || "未知"}`);
    recording = false;
    setMicUi("idle");
    stopMicTracks();
  };
  recorder.start();
  recording = true;
  liveMic = false;
  setMicUi("recording");
  setVoice(reason ? `即時辨識唔得（${reason}）→ 用舊方法錄音，停止後才識別；再按一下停止` : "錄音中…（再按一下停止）");
  micAutoStopTimer = window.setTimeout(() => stopRecording(), MIC_MAX_RECORD_MS);
}

function stopRecording() {
  if (micAutoStopTimer) {
    window.clearTimeout(micAutoStopTimer);
    micAutoStopTimer = null;
  }
  if (!recording) return;
  if (liveMic) {
    recording = false;
    void finishLiveStt();
    return;
  }
  if (!recorder) return;
  recording = false;
  try {
    recorder.stop(); // onstop → finishRecording（先唔好停 tracks，等 recorder 收尾）
  } catch {
    setMicUi("idle");
    stopMicTracks();
  }
}

/* 即時轉錄：partial 只 append「相對上一個 partial 嘅新字」（common prefix 之後嘅 delta）。
   輸入框一路可以打字／改；她改嘅字唔會被 partial 覆蓋（partial 同 partial 比，唔同輸入框比）。 */
function partialDelta(prev, next) {
  if (!next) return { delta: "", bad: false, rebase: false };
  if (!prev) return { delta: next, bad: false, rebase: false };
  if (next === prev) return { delta: "", bad: false, rebase: false };
  if (next.startsWith(prev)) return { delta: next.slice(prev.length), bad: false, rebase: false };
  let cp = 0;
  const max = Math.min(prev.length, next.length);
  while (cp < max && prev[cp] === next[cp]) cp += 1;
  if (next.length < prev.length && cp === next.length) {
    /* 突然變短（next 係 prev 嘅前綴）→ 可能係暫態：唔郁文字、保留 prev */
    return { delta: "", bad: true, rebase: false };
  }
  /* 大改寫 → 唔郁文字、記低新 baseline */
  return { delta: "", bad: true, rebase: true };
}

/* 將 delta append 去輸入框文字尾；保留她自己改咗嘅內容同 caret（caret 原本喺尾就跟去尾） */
function appendToInput(delta) {
  if (!delta) return false;
  const el = els.input;
  const current = el.value;
  let sep = "";
  if (current && !/\s$/.test(current) && !/^\s/.test(delta) && /^[A-Za-z0-9]/.test(delta)) sep = " ";
  const start = el.selectionStart;
  const end = el.selectionEnd;
  const atEnd = start === current.length && end === current.length;
  el.value = current + sep + delta;
  if (document.activeElement === el && typeof start === "number" && typeof end === "number") {
    if (atEnd) el.setSelectionRange(el.value.length, el.value.length);
    else el.setSelectionRange(Math.min(start, el.value.length), Math.min(end, el.value.length));
  }
  autoGrow();
  return true;
}

function applyLivePartial(next) {
  if (!next) return;
  const diff = partialDelta(liveSttPrev, next);
  if (diff.delta) {
    appendToInput(diff.delta);
    liveSttPrev = next;
    liveSttAppended = true;
    if (liveSttWarned) {
      liveSttWarned = false;
      if (liveMic && recording) setVoice(LIVE_LISTENING_HINT);
    }
    return;
  }
  if (diff.bad) {
    if (diff.rebase) liveSttPrev = next;
    liveSttMismatch = true;
    if (!liveSttWarned) {
      liveSttWarned = true;
      setVoice("辨識暫停，睇唔清？再講一次");
    }
    return;
  }
  if (next !== liveSttPrev) liveSttPrev = next;
}

/* 消化一個 /stt-state 或 /stt-stop snapshot（dictation：segments＝已定稿嘅段、partial＝當前段）
   - 新定稿嘅段：相對上一個 partial 補 delta（冇見過 partial 就成段補）
   - 之後嘅新段：順序成段補
   - 當前段 partial：照 applyLivePartial（只 append delta）
   全程唔覆蓋她改嘅字。 */
function consumeLiveState(segments, partial) {
  const list = Array.isArray(segments) ? segments : [];
  let changed = false;
  for (let i = liveSttSegCount; i < list.length; i++) {
    const seg = typeof list[i] === "string" ? list[i].trim() : "";
    const prev = i === liveSttSegCount ? liveSttPrev : "";
    if (seg) {
      const diff = partialDelta(prev, seg);
      if (diff.bad) {
        liveSttMismatch = true;
      } else if (diff.delta) {
        appendToInput(diff.delta);
        liveSttAppended = true;
        changed = true;
      }
    }
    liveSttPrev = "";
  }
  if (list.length > liveSttSegCount) liveSttSegCount = list.length;
  if (changed && liveSttWarned && liveMic && recording) {
    liveSttWarned = false;
    setVoice(LIVE_LISTENING_HINT);
  }
  applyLivePartial(typeof partial === "string" ? partial.trim() : "");
}

/* 即時轉錄：poll /stt-state（dictation：一段講完自動定稿 → segments；繼續聽 → partial） */
async function pollLiveStt() {
  if (!liveMic || !recording) return;
  let data = null;
  try {
    data = await api("stt-state");
  } catch {
    return; // 下一次 poll 再試
  }
  if (!liveMic || !recording) return;
  consumeLiveState(data?.segments, data?.partial);
}

/* 即時轉錄收尾：/stt-stop → 消化最後嘅 segments／partial（只補 delta；唔覆蓋她改嘅字；唔自動送） */
async function finishLiveStt() {
  if (liveSttTimer) {
    window.clearInterval(liveSttTimer);
    liveSttTimer = null;
  }
  transcribing = true;
  setMicUi("busy");
  setVoice("完成中…");
  let failure = null;
  try {
    const data = await api("stt-stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    if (data.ok !== true) throw new Error(data.error || "識別失敗");
    if (Array.isArray(data.segments)) {
      consumeLiveState(data.segments, typeof data.partial === "string" ? data.partial : "");
      if (!data.segments.length && !liveSttPrev && typeof data.text === "string" && data.text.trim()) {
        /* 舊 protocol（冇 segments）：成段當 final 補 */
        const diff = partialDelta("", data.text.trim());
        if (diff.delta) {
          appendToInput(diff.delta);
          liveSttAppended = true;
        }
      }
    } else if (typeof data.text === "string" && data.text.trim()) {
      const diff = partialDelta(liveSttPrev, data.text.trim());
      if (diff.bad) liveSttMismatch = true;
      else if (diff.delta) {
        appendToInput(diff.delta);
        liveSttAppended = true;
      }
    }
    if (data.error && !els.input.value.trim()) failure = data.error;
  } catch (error) {
    failure = error?.message || String(error);
  } finally {
    transcribing = false;
    liveMic = false;
    liveSttPrev = "";
    liveSttSegCount = 0;
    liveSttWarned = false;
    if (!recording) setMicUi("idle");
  }
  const mismatch = liveSttMismatch;
  const appended = liveSttAppended;
  liveSttMismatch = false;
  liveSttAppended = false;
  const hasText = els.input.value.trim().length > 0;
  if (mismatch) {
    setVoice("辨識結果改寫咗，冇自動補（你嘅文字冇郁過）");
  } else if (!hasText && failure) {
    setVoice(`識別失敗：${failure}`);
  } else if (!hasText) {
    setVoice("沒有識別到內容（再試一次？）");
  } else if (failure) {
    setVoice(`即時辨識有小問題（${failure}）；已保留現有文字`);
  } else {
    setVoice(null);
  }
  if (!mismatch && appended && document.activeElement !== els.input) els.input.focus();
}

async function finishRecording() {
  const mimeType = (recorder && recorder.mimeType) || "";
  const blob = new Blob(recorderChunks, { type: mimeType || "audio/mp4" });
  recorder = null;
  recorderChunks = [];
  stopMicTracks();
  if (!blob.size) {
    setMicUi("idle");
    setVoice("沒有錄到聲音（再試一次？）");
    return;
  }
  await transcribe(blob);
}

async function transcribe(blob) {
  transcribing = true;
  setMicUi("busy");
  setVoice("識別中…");
  try {
    const audioBase64 = await blobToBase64(blob);
    // 固定 zh-HK（使用者講口語；UI 沒語言選單）
    const data = await api("transcribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ audioBase64, mimeType: blob.type || "", locale: "zh-HK" }),
    });
    if (data.ok !== true) throw new Error(data.error || "識別失敗");
    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (!text) {
      setVoice("沒有識別到內容（再試一次？）");
      return;
    }
    // 辨識完唔自動送：填入輸入框，她自己看一眼再按送出；完成唔出狀態文字
    els.input.value = els.input.value.trim() ? `${els.input.value.trim()} ${text}` : text;
    autoGrow();
    els.input.focus();
    setVoice(null);
  } catch (error) {
    setVoice(`識別失敗：${error?.message || error}`);
  } finally {
    transcribing = false;
    if (!recording) setMicUi("idle");
  }
}

function toggleMic() {
  if (transcribing) return;
  if (recording) stopRecording();
  else void startRecording();
}

// ---------- 輸入框 ----------

function autoGrow() {
  els.input.style.height = "auto";
  const next = Math.min(els.input.scrollHeight, MAX_TEXTAREA_PX);
  els.input.style.height = `${next}px`;
}

// ---------- @ 提及選單 ----------

function hideMention() {
  mentionState = null;
  if (!els.mention) return;
  els.mention.hidden = true;
  els.mention.replaceChildren();
}

function renderMentionMenu() {
  if (!els.mention) return;
  if (!mentionState || !mentionState.items.length) {
    hideMention();
    return;
  }
  els.mention.replaceChildren();
  mentionState.items.forEach((item, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `mention-item${index === mentionState.index ? " active" : ""}`;
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", index === mentionState.index ? "true" : "false");
    button.textContent = `@${item.label}`;
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      chooseMention(index);
    });
    els.mention.appendChild(button);
  });
  els.mention.hidden = false;
}

function updateMentionMenu() {
  if (!els.mention) return;
  const input = els.input;
  const caret = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
  const before = input.value.slice(0, caret);
  const match = /@([^\s@]{0,12})$/.exec(before);
  if (!match) {
    hideMention();
    return;
  }
  const query = match[1].toLowerCase();
  const items = mentionCandidates().filter(
    (item) => item.label.toLowerCase().startsWith(query) || item.alias.toLowerCase().startsWith(query)
  );
  if (!items.length) {
    hideMention();
    return;
  }
  mentionState = { start: caret - match[0].length, end: caret, items, index: 0 };
  renderMentionMenu();
}

function chooseMention(index) {
  if (!mentionState) return;
  const item = mentionState.items[index] || mentionState.items[0];
  const input = els.input;
  const inserted = `@${item.label} `;
  const value = input.value;
  input.value = value.slice(0, mentionState.start) + inserted + value.slice(mentionState.end);
  const caret = mentionState.start + inserted.length;
  hideMention();
  input.focus();
  try {
    input.setSelectionRange(caret, caret);
  } catch {
    /* ignore */
  }
  autoGrow();
}
// ---------- ⚙ session id 清單（設定要填 session id；房裡這則幫用戶找）----------

function hideIdsPanel() {
  if (!els.idsPanel) return;
  els.idsPanel.hidden = true;
  els.idsPanel.replaceChildren();
  if (els.idsToggle) els.idsToggle.setAttribute("aria-pressed", "false");
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 退下試舊方法 */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok === true;
  } catch {
    return false;
  }
}

function idsRow(row) {
  const line = document.createElement("div");
  line.className = "ids-row";

  const title = document.createElement("span");
  title.className = "ids-title";
  title.textContent = [row.title, row.agentName ? `（${row.agentName}）` : ""].join("");

  const id = document.createElement("code");
  id.className = "ids-id";
  id.textContent = row.sessionId;

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "mention-item";
  copy.textContent = "複製";
  copy.addEventListener("click", () => {
    void copyText(row.sessionId).then((ok) => {
      copy.textContent = ok ? "已複製" : "長按選取";
      window.setTimeout(() => {
        copy.textContent = "複製";
      }, 1500);
    });
  });

  line.append(title, id, copy);
  return line;
}

async function toggleIdsPanel() {
  if (!els.idsPanel) return;
  if (!els.idsPanel.hidden) {
    hideIdsPanel();
    return;
  }
  els.idsPanel.replaceChildren();
  els.idsPanel.hidden = false;
  els.idsToggle?.setAttribute("aria-pressed", "true");

  const hint = document.createElement("p");
  hint.className = "ids-hint";
  hint.textContent =
    "在 Hana「設定 → 多聲房」填「成員 N · session id」：複製上面／下面的 session id 貼過去（改完 1–3 秒內生效，唔使 reload）。";
  els.idsPanel.appendChild(hint);

  const loading = document.createElement("p");
  loading.className = "ids-hint";
  loading.textContent = "讀取 session 清單…";
  els.idsPanel.appendChild(loading);

  try {
    const data = await api("sessions");
    if (data.ok !== true) throw new Error(data.error || "回覆格式不對");
    loading.remove();
    const rows = Array.isArray(data.sessions) ? data.sessions : [];
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "ids-hint";
      empty.textContent = "找不到 session（或者未授權讀取 session 清單）。";
      els.idsPanel.appendChild(empty);
      return;
    }
    for (const row of rows) els.idsPanel.appendChild(idsRow(row));
    if (typeof data.total === "number" && data.total > rows.length) {
      const more = document.createElement("p");
      more.className = "ids-hint";
      more.textContent = `淨係列了最近 ${rows.length} 個（共有 ${data.total} 個）。`;
      els.idsPanel.appendChild(more);
    }
  } catch (error) {
    loading.textContent = `讀取 session 清單失敗：${error.message}`;
  }
}

// ---------- 新訊息提示音 ----------

function setSoundUi() {
  if (!els.soundToggle) return;
  els.soundToggle.setAttribute("aria-pressed", soundEnabled ? "true" : "false");
  els.soundToggle.textContent = soundEnabled ? "🔔" : "🔕";
  els.soundToggle.title = soundEnabled ? "新訊息提示音：開（點一下關閉）" : "新訊息提示音：關（點一下開啟）";
}

function toggleSound() {
  soundEnabled = !soundEnabled;
  try {
    window.localStorage.setItem("room.sound", soundEnabled ? "on" : "off");
  } catch {
    /* ignore */
  }
  setSoundUi();
}

async function ensureSound() {
  if (soundAudio) return soundAudio;
  if (!soundLoading) {
    soundLoading = (async () => {
      const data = await api("sound");
      if (data.ok !== true || typeof data.base64 !== "string") throw new Error(data.error || "提示音不可用");
      const binary = window.atob(data.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: typeof data.mime === "string" ? data.mime : "audio/wav" });
      const audio = new Audio(URL.createObjectURL(blob));
      audio.preload = "auto";
      soundAudio = audio;
      return audio;
    })();
  }
  try {
    return await soundLoading;
  } finally {
    soundLoading = null;
  }
}

async function playChime() {
  if (!soundEnabled) return;
  try {
    const audio = await ensureSound();
    audio.currentTime = 0;
    const played = audio.play();
    if (played && typeof played.catch === "function") {
      played.catch(() => {
        /* autoplay 被封（尚未有用戶手勢）就忽略 */
      });
    }
  } catch {
    /* 取不到提示音或環境播不到：不影響主流程 */
  }
}

function bindEvents() {
  els.send.addEventListener("click", () => void send());
  els.mic.addEventListener("click", () => toggleMic());
  if (els.soundToggle) els.soundToggle.addEventListener("click", toggleSound);
  if (els.idsToggle) els.idsToggle.addEventListener("click", () => void toggleIdsPanel());

  els.input.addEventListener("input", () => {
    autoGrow();
    updateMentionMenu();
  });
  els.input.addEventListener("click", updateMentionMenu);
  els.input.addEventListener("blur", () => {
    // 點選單（mousedown preventDefault）不會 blur；真正離開就收起選單
    window.setTimeout(() => {
      if (document.activeElement !== els.input) hideMention();
    }, 120);
  });
  els.input.addEventListener("keydown", (event) => {
    if (mentionState && mentionState.items.length) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        mentionState.index = (mentionState.index + 1) % mentionState.items.length;
        renderMentionMenu();
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        mentionState.index = (mentionState.index - 1 + mentionState.items.length) % mentionState.items.length;
        renderMentionMenu();
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.isComposing) {
        event.preventDefault();
        chooseMention(mentionState.index);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        hideMention();
        return;
      }
    }
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void send();
  });

  els.flow.addEventListener("scroll", () => {
    if (els.flow.scrollTop <= 24 && historyHasMore && !loadingOlder) void loadHistory({ fresh: false });
  });
}

// ---------- 啟動 ----------

async function pollLoop() {
  try {
    await pollLive();
    setConn("online");
  } catch (error) {
    setConn("offline");
    setNotice(`連不上 App 後端：${error.message}`);
  } finally {
    pollTimer = window.setTimeout(pollLoop, POLL_MS);
  }
}

async function init() {
  bindEvents();
  setMicUi("idle");
  setSoundUi();
  try {
    await hana.ready();
  } catch (error) {
    setNotice(`App 握手失敗：${error.message}`);
  }
  await loadHistory({ fresh: true });
  await pollLive().catch((error) => {
    setConn("offline");
    setNotice(`連不上 App 後端：${error.message}`);
  });
  pollTimer = window.setTimeout(pollLoop, POLL_MS);
}

window.addEventListener("beforeunload", () => {
  if (pollTimer) window.clearTimeout(pollTimer);
  if (micAutoStopTimer) window.clearTimeout(micAutoStopTimer);
  if (liveSttTimer) window.clearInterval(liveSttTimer);
  if (liveMic) {
    try {
      void hana.api.fetch("stt-stop", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
    } catch {
      /* page is going away */
    }
  }
  if (recorder && recording) {
    try { recorder.stop(); } catch { /* page is going away */ }
  }
  stopMicTracks();
});

void init();
