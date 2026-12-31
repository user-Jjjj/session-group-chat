// 臨時本機檢查（不進安裝包）：用假的 sdk context 跑 group-chat 的後端邏輯。
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import entry, { parseSttOutput } from "../index.js";

// 0.11.0 順序送：第二棒預設 30 秒後（GROUP_CHAT_SECOND_DELAY_MS）。
// Run #1–#17 沿用舊節奏 → 設 0（即時兩邊送、唔加補充）；Run #18 才用真 delay（80ms）測順序。
process.env.GROUP_CHAT_SECOND_DELAY_MS = "0";

const SAP = "sess_0mth41syi_aaa7681516434f650ccf";
const SHI = "sess_0mqz2mbbr_e0d9038f5bdcb9ff340b";
const P_SAP = "/fake/agents/sapling/sessions/sap.jsonl";
const P_SHI = "/fake/agents/shi/sessions/shi.jsonl";
const pathOf = (sessionId) => (sessionId === SAP ? P_SAP : sessionId === SHI ? P_SHI : null);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const receipt = () => ({ ready: Promise.resolve(), disposeAsync: async () => {} });

class FakeApp {
  constructor() {
    this.routes = new Map();
  }
  get(path, handler) {
    this.routes.set(`GET ${path}`, handler);
  }
  post(path, handler) {
    this.routes.set(`POST ${path}`, handler);
  }
  async call(method, path, { query = {}, body } = {}) {
    const handler = this.routes.get(`${method} ${path}`);
    assert.ok(handler, `route ${method} ${path}`);
    const c = {
      req: {
        query: (key) => query[key],
        json: async () => {
          if (body === undefined) throw new Error("invalid json");
          return body;
        },
      },
      json: (obj, status = 200) => ({ status, body: obj }),
    };
    return handler(c);
  }
}

const makeStorage = (store) => ({
  global: {
    get: async (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined),
    getAll: async () => Object.fromEntries(store),
    set: async (key, value) => { store.set(key, structuredClone(value)); },
    delete: async (key) => { store.delete(key); },
    keys: async () => [...store.keys()],
    onChanged: () => () => {},
  },
  agent: () => ({}),
});

/**
 * 一個「app 實例」連它的假 sdk context。historyRows：sessionId → session:history 回嘅 rows。
 * 假 host 嘅 session:send：emit user message_end（同文）→ onSend（可選）→ 回 accepted。
 */
function makeRun({ store = new Map(), historyRows = {}, historyError = null, dataDir = "/tmp/group-chat-fake", resolveExecutable = async () => null } = {}) {
  const run = {
    store,
    busCb: null,
    filter: null,
    routeApp: null,
    sends: [],
    historyCalls: 0,
    entriesCalls: 0,
    tools: [],
    onSend: null,
    sendError: null,
    skipUserEnd: false,
  };
  run.say = (path, content, extra = {}) =>
    run.busCb({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: content }], ...extra } }, path);
  run.sayUser = (path, text) =>
    run.busCb({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } }, path);
  run.agentEnd = (path, extra = {}) => run.busCb({ type: "agent_end", messages: [], willRetry: false, ...extra }, path);
  run.stepEnd = (path) => run.busCb({ type: "turn_end", message: {} }, path);
  run.context = {
    dataDir,
    logger: { info: async () => {}, warn: async () => {}, error: async () => {} },
    bus: {
      request: async (verb, input) => {
        if (verb === "session:get") {
          const path = pathOf(input.sessionId);
          if (!path) throw new Error("not found");
          return { session: { sessionId: input.sessionId, path } };
        }
        if (verb === "session:send") {
          run.sends.push(input);
          if (run.sendError) {
            const err = run.sendError(input);
            if (err) throw new Error(err);
          }
          const path = pathOf(input.sessionId);
          if (!run.skipUserEnd) run.sayUser(path, input.text);
          if (run.onSend) await run.onSend(input, path);
          return { accepted: true, sessionPath: path };
        }
        if (verb === "session:history") {
          run.historyCalls += 1;
          const err = typeof historyError === "function" ? historyError(input) : historyError;
          if (err) throw new Error(err);
          return { messages: historyRows[input.sessionId] ?? [] };
        }
        if (verb === "session:entries") {
          run.entriesCalls += 1;
          throw new Error("session:entries must not be called");
        }
        throw new Error(`unexpected verb ${verb}`);
      },
      subscribe: (cb, filter) => {
        run.busCb = cb;
        run.filter = filter;
        return receipt();
      },
      emit: async () => {},
      handle: () => () => {},
      hasHandler: () => false,
      getCapability: () => null,
      listCapabilities: () => [],
    },
    routes: {
      register: (registrar) => {
        run.routeApp = new FakeApp();
        registrar(run.routeApp);
        return receipt();
      },
    },
    storage: makeStorage(store),
    tools: { register: (tool) => { run.tools.push(tool); return receipt(); } },
    process: { resolveExecutable },
    hooks: {},
    models: {},
    media: {},
    providers: {},
    capabilities: { get: async () => ({}) },
  };
  return run;
}

const get = (run, path, query = {}) => run.routeApp.call("GET", path, { query });
const post = (run, path, body) => run.routeApp.call("POST", path, { body });
const liveTexts = async (run) => (await get(run, "/live", { after: "0" })).body.items.map((item) => item.text);

const kindRank = (item) => (item.kind === "user" ? 0 : 1);
const compareItems = (a, b) => (a.time || 0) - (b.time || 0) || kindRank(a) - kindRank(b) || a.id.localeCompare(b.id);

// ======================================================================
// Run #1：正常流程（隱私閘：只有回應群聊嗰句嘅 turn 才上房）
// ======================================================================
const run1 = makeRun({
  historyRows: {
    [SAP]: [
      { role: "assistant", content: "【群聊】\n今年六月嘅舊訊息（唔應該入房）\n\n【詳細】\n細節", entryId: "old-1" },
      { role: "user", content: "好耐以前嘅私聊（唔應該入房）", entryId: "old-2" },
    ],
    [SHI]: [],
  },
});
await entry.apply(run1.context);

// 1. 訂閱 filter
assert.deepEqual(run1.filter, { types: ["message_end", "turn_end", "agent_end"] });

// 2. /live 初始
let res = await get(run1, "/live", { after: "0" });
assert.equal(res.body.ok, true);
assert.equal(res.body.items.length, 0);
assert.deepEqual(res.body.waiting, { sapling: false, shi: false });
assert.deepEqual(res.body.diag.resolved, { sapling: true, shi: true });
assert.equal(res.body.diag.subscribe, "ok");
assert.deepEqual(res.body.members.map((m) => m.name), ["sapling", "始"]);

// 3. /history 初始：session:history 回嘅係最舊嗰段（對唔上房間記錄）→ 唔採用、唔算錯
res = await get(run1, "/history", { limit: "10", cursor: "0", refresh: "1" });
assert.equal(res.body.ok, true);
assert.equal(res.body.total, 0);
assert.deepEqual(res.body.items, []);
assert.equal(res.body.history.host, "not-recent");
assert.equal(run1.historyCalls, 2);
assert.equal(run1.entriesCalls, 0, "唔應該再叫 session:entries");

// 私聊：未有任何 pending → assistant message_end 唔上房
run1.say(P_SAP, "可行。做法大概這樣：\n\n（私聊內容，唔應該上房）");
assert.deepEqual(await liveTexts(run1), []);

// 4. /send 成功（假 host 會 emit user message_end 開閘）
res = await post(run1, "/send", { text: "  大家晚安  " });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.results.map((r) => [r.alias, r.ok, r.accepted]), [["sapling", true, true], ["shi", true, true]]);
assert.deepEqual(res.body.waiting, { sapling: true, shi: true });
assert.deepEqual(res.body.items.map((i) => [i.who, i.name, i.text]), [["ruoyu", "若玉", "大家晚安"]]);
assert.deepEqual(run1.sends, [
  { sessionId: SAP, scope: "all", text: "【房】大家晚安", deliverAs: "followUp" },
  { sessionId: SHI, scope: "all", text: "【房】大家晚安", deliverAs: "followUp" },
]);
const cursorAfterSend = res.body.cursor;

// 5. 有 pending：sapling 嘅 marked 回覆上房；commentary／toolResult／toolCall 唔上
run1.busCb(
  { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "（我先查一下）" }] } },
  P_SAP
); // commentary（冇【群聊】行）→ 留住做 fallback，唔即刻上
run1.say(P_SAP, "【群聊】\n晚安。\n\n【詳細】\n長長嘅細節唔應該入房");
run1.say(P_SAP, "（查完，再講一句 commentary）"); // 已經有 marked → 忽略
run1.say(P_SAP, "【群聊頭】唔係標記\n\n【詳細頭】都唔係"); // 行首但是同一行有其他字 → 唔算 marking？→ fallback 已有，唔影響
run1.busCb({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "工具輸出" }] } }, P_SHI);
run1.busCb({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "x", arguments: {} }] } }, P_SHI);
// 不相關 sessionPath（冇 pending）→ 唔上
run1.say("/fake/other/sessions/x.jsonl", "【群聊】\n別人的");

res = await get(run1, "/live", { after: String(cursorAfterSend) });
assert.deepEqual(res.body.items.map((i) => [i.who, i.name, i.kind, i.text]), [["sapling", "sapling", "assistant", "晚安。"]]);
assert.deepEqual(res.body.waiting, { sapling: false, shi: true });

// 6. 始 嘅 turn_end：成個 turn 冇 marked 亦冇 fallback（只有 toolCall/toolResult）→ 唔加任何東西，清等回
run1.agentEnd(P_SHI);
res = await get(run1, "/live", { after: String(cursorAfterSend) });
assert.deepEqual(res.body.waiting, { sapling: false, shi: false });
assert.deepEqual(res.body.items.map((i) => i.text), ["晚安。"]);
// 始 私聊（pending 已清）→ 唔上房
run1.say(P_SHI, "始私聊：呢句唔應該上房");
assert.deepEqual(await liveTexts(run1), ["大家晚安", "晚安。"]);

// 6.5 次序：對方在 /send 未回來前就回 → 若玉條訊息仍然要排在回覆前面
run1.onSend = async (input, path) => {
  if (input.text !== "【房】秒回測試") return;
  // 模擬 14:43 那輪：對方快到，在 /send 還未回來（user item 未 push）之前就 message_end；
  // message.timestamp（開始生成）故意設成 60 秒前，好似真實數據咁早過 user 嗰句。
  await sleep(5);
  if (input.sessionId === SHI) run1.say(path, "【群聊】\n秒回。", { timestamp: Date.now() - 60_000 });
  // 再拖一陣才令 send 回來 → 舊碼（await 完兩個 send 才 Date.now()）的 user 時間會嚴格遲過回覆
  await sleep(25);
};
const beforeFast = (await get(run1, "/live", { after: "0" })).body.cursor;
await sleep(5);
res = await post(run1, "/send", { text: "秒回測試" });
assert.equal(res.body.ok, true);
const userItem = res.body.items[0];
assert.equal(userItem.kind, "user");
const fastReply = (await get(run1, "/live", { after: String(beforeFast) })).body.items.find((i) => i.text === "秒回。");
assert.ok(fastReply, "秒回要入流");
assert.ok(fastReply.time > Date.now() - 55_000, "回覆時間要用收到事件嘅時間，唔係 message.timestamp");
assert.ok(userItem.time < fastReply.time, `user 時間要早過回覆（user ${userItem.time} vs reply ${fastReply.time}）`);
assert.deepEqual([fastReply, userItem].sort(compareItems).map((i) => i.kind), ["user", "assistant"]);
assert.deepEqual(res.body.waiting, { sapling: true, shi: false });

// 6.6 同分 tie-break：同一時間，user 一定在 assistant 前
const tieUser = { id: "t:u", kind: "user", time: 1000 };
const tieAssistant = { id: "t:a", kind: "assistant", time: 1000 };
assert.deepEqual([tieAssistant, tieUser].sort(compareItems).map((i) => i.id), ["t:u", "t:a"]);

// 7. 送失敗：只有 始 拋錯
run1.sendError = (input) => (input.sessionId === SHI ? "session_busy" : null);
res = await post(run1, "/send", { text: "再一句" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.results.map((r) => [r.alias, r.ok, r.error]), [["sapling", true, null], ["shi", false, "session_busy"]]);
assert.deepEqual(res.body.waiting, { sapling: true, shi: false });
assert.equal(res.body.items.at(-1).text, "再一句");

// 8. 兩邊都失敗 → ok:false，不新增若玉訊息
run1.sendError = () => "session_busy";
const beforeFail = (await get(run1, "/live", { after: "0" })).body.items.length;
res = await post(run1, "/send", { text: "送不出的" });
assert.equal(res.body.ok, false);
assert.equal(res.body.items.length, 0);
assert.deepEqual(res.body.results.map((r) => r.ok), [false, false]);
assert.equal((await get(run1, "/live", { after: "0" })).body.items.length, beforeFail);
run1.sendError = null;

// 9. 空白／壞 body 被拒
res = await post(run1, "/send", { text: "   " });
assert.equal(res.status, 400);
res = await post(run1, "/send", { body: undefined });
assert.equal(res.status, 400);

// 9.5 /history = 房間記錄（5 條）：大家晚安、晚安。、秒回測試、秒回。、再一句
res = await get(run1, "/history", { limit: "2", cursor: "0" });
assert.equal(res.body.ok, true);
assert.equal(res.body.total, 5);
assert.deepEqual(res.body.items.map((i) => `${i.name}:${i.text}`), ["始:秒回。", "若玉:再一句"]);
assert.equal(res.body.hasMore, true);
assert.equal(res.body.cursor, 2);
assert.equal(res.body.history.host, "not-recent");
res = await get(run1, "/history", { limit: "2", cursor: "2" });
assert.deepEqual(res.body.items.map((i) => `${i.name}:${i.text}`), ["sapling:晚安。", "若玉:秒回測試"]);
assert.equal(res.body.hasMore, true);
res = await get(run1, "/history", { limit: "2", cursor: "4" });
assert.deepEqual(res.body.items.map((i) => `${i.name}:${i.text}`), ["若玉:大家晚安"]);
assert.equal(res.body.hasMore, false);
assert.equal(res.body.cursor, 5);
res = await get(run1, "/history", { limit: "50", cursor: "0" });
assert.ok(!res.body.items.some((i) => i.text.includes("唔應該入房") || i.text.includes("私聊") || i.text.includes("commentary")));

// ======================================================================
// Run #2：reload（同一個 storage）→ 房間記錄仍在，冷卻已寫入 storage
// ======================================================================
await sleep(250);
const saved = run1.store.get("room.log.v1");
assert.ok(saved && Array.isArray(saved.items), "房間記錄要寫入 storage");
assert.equal(saved.items.length, 5);

const run2 = makeRun({ store: run1.store });
await entry.apply(run2.context);
assert.ok(run2.busCb, "reload 後要重新訂閱");
res = await get(run2, "/history", { limit: "10", cursor: "0", refresh: "1" });
assert.equal(res.body.total, 5);
assert.equal(res.body.items[0].text, "大家晚安");
assert.equal(res.body.items.at(-1).text, "再一句");
assert.equal(run2.historyCalls, 0, "storage 內嘅冷卻未過 → reload 唔再打 session:history");

let live2 = await get(run2, "/live", { after: "0" });
assert.equal(live2.body.items.length, 0);
assert.equal(live2.body.diag.storage, "ok");
assert.equal(live2.body.diag.history, null, "not-recent 唔會出黃字");

// reload 後再送一句；對方回一個冇【群聊】行的回覆 → 要等 turn_end 才以第—段 fallback 上房
res = await post(run2, "/send", { text: "reload 後一句" });
assert.equal(res.body.ok, true);
const newLiveId = res.body.items[0].id;
assert.ok(!saved.items.some((item) => item.id === newLiveId), `新 live id 唔可以撞舊 id（${newLiveId}）`);
run2.say(P_SAP, "reload 後回覆。\n\n第二段唔顯示");
assert.deepEqual(await liveTexts(run2), ["reload 後一句"], "未 turn_end 前唔好推 unmarked fallback");
run2.agentEnd(P_SAP);
live2 = await get(run2, "/live", { after: "0" });
assert.deepEqual(live2.body.items.map((item) => item.text), ["reload 後一句", "reload 後回覆。"]);
res = await get(run2, "/history", { limit: "10", cursor: "0" });
assert.equal(res.body.total, 7);
assert.deepEqual(res.body.items.slice(-2).map((i) => i.text), ["reload 後一句", "reload 後回覆。"]);
assert.ok(res.body.items.some((item) => item.text === "大家晚安"), "舊訊息仍在");

// ======================================================================
// Run #3：「如果 host 嘅 session:history 真係回最近嗰段」→ 只收有【群聊】標記嘅 assistant 回覆
// ======================================================================
const T = 1797662600000;
const store3 = new Map([
  [
    "room.log.v1",
    {
      v: 1,
      items: [
        // 舊 storage 裡的 assistant 文字（含【詳細】）：loadLog 用 extractRoomText 再過一次
        { id: "l:oldrun:1", who: "sapling", name: "sapling", kind: "assistant", text: "晚安，明天再傾。\n\n【詳細】\n舊細節唔應該出現", time: T },
        // 只有【詳細】嘅舊訊息 → extract 後空白 → 丢
        { id: "l:oldrun:2", who: "sapling", name: "sapling", kind: "assistant", text: "【詳細】\n只有細節嘅舊訊息", time: T - 10 },
      ],
    },
  ],
]);
const run3 = makeRun({
  store: store3,
  historyRows: {
    [SAP]: [
      { role: "assistant", content: "【群聊】\n更舊嘅一句（半個鐘前）\n\n【詳細】\n唔該唔好顯示", entryId: "row-1" },
      { role: "assistant", content: "【群聊】\n晚安，明天再傾。\n\n【詳細】\n細節", entryId: "row-2" }, // extract 後同房間記錄重疊
      { role: "assistant", content: "sapling 私聊一句（冇標記，唔應該上房）", entryId: "row-private" },
      { role: "user", content: "若玉私聊一句（唔應該上房）", entryId: "row-user" },
    ],
    [SHI]: [
      { role: "assistant", content: "【群聊】\n始嘅舊回覆（對唔上房間記錄）", entryId: "row-3" },
      { role: "assistant", content: "始私聊一句（冇標記）", entryId: "row-4" },
    ],
  },
});
await entry.apply(run3.context);
res = await get(run3, "/history", { limit: "10", cursor: "0", refresh: "1" });
assert.equal(res.body.ok, true);
assert.equal(res.body.history.host, "ok");
assert.equal(res.body.total, 2);
assert.deepEqual(res.body.items.map((i) => i.text), ["更舊嘅一句（半個鐘前）", "晚安，明天再傾。"]);
assert.equal(res.body.items[0].notime, true, "session:history 冇 timestamp → 標 notime");
assert.equal(res.body.items[0].time, T - 1, "合成時間：排喺 anchor 之前");
assert.equal(res.body.items[0].name, "sapling");
assert.equal(run3.historyCalls, 2);
assert.ok(!res.body.items.some((i) => /私聊|始嘅舊回覆|細節/.test(i.text)), "私聊／對唔上／【詳細】都唔應該出現");
let live3 = await get(run3, "/live", { after: "0" });
assert.equal(live3.body.diag.history, null);

// ======================================================================
// Run #4：session:history 出錯 → 唔會清空房間，diag.history 講明
// ======================================================================
const store4 = new Map();
const run4 = makeRun({
  store: store4,
  historyRows: { [SHI]: [] },
  historyError: (input) => (input.sessionId === SAP ? "history unavailable" : null),
});
await entry.apply(run4.context);
res = await get(run4, "/history", { limit: "10", cursor: "0", refresh: "1" });
assert.equal(res.body.ok, true);
assert.ok(res.body.history.host.startsWith("error"));
assert.match(res.body.history.host, /history unavailable/);
let live4 = await get(run4, "/live", { after: "0" });
assert.match(live4.body.diag.history, /讀取更舊的對話記錄失敗/);
assert.match(live4.body.diag.history, /history unavailable/);
assert.equal(run4.entriesCalls, 0);
assert.ok(store4.get("room.hostHistory.v1"), "error 冷卻要寫入 storage");

// ======================================================================
// Run #5：隱私閘 + 【群聊】／【詳細】兩塊寫法
// ======================================================================
const run5 = makeRun({ store: new Map() });
await entry.apply(run5.context);

// Turn 1：SAP 先 commentary（unmarked）再 marked；SHI 只有 unmarked 多段 → turn_end 才 fallback
res = await post(run5, "/send", { text: "群聊測試" });
assert.equal(res.body.ok, true);
run5.say(P_SAP, "（先查一下）\n\n第二段");
run5.say(P_SAP, "【群聊】\n短句一則。\n\n【詳細】\n長長嘅細節唔應該入房");
run5.say(P_SHI, "第一段。\n第二行。\n\n第二段唔顯示。");
run5.agentEnd(P_SAP);
assert.deepEqual(await liveTexts(run5), ["群聊測試", "短句一則。"], "SAP：只顯示 marked；commentary 被丟（已有 marked）");
run5.agentEnd(P_SHI);
assert.deepEqual(await liveTexts(run5), ["群聊測試", "短句一則。", "第一段。\n第二行。"], "SHI：turn_end 以第一段 fallback 上房");

// Turn 2：SAP 只有【詳細】→ 唔上；SHI 前面有雜字 + 【群聊】： → 只顯示群聊那塊
res = await post(run5, "/send", { text: "turn2" });
assert.equal(res.body.ok, true);
run5.say(P_SAP, "【詳細】\n只有細節。");
run5.agentEnd(P_SAP);
run5.say(P_SHI, "前言唔顯示\n【群聊】：\n收到，知道了。\n\n【詳細】\n唔顯示");
run5.agentEnd(P_SHI);
assert.deepEqual(await liveTexts(run5), ["群聊測試", "短句一則。", "第一段。\n第二行。", "turn2", "收到，知道了。"]);

// Turn 3：SAP marked 冇【詳細】→ 到文字尾；SHI 舊式單段（冇 marker）→ turn_end fallback
res = await post(run5, "/send", { text: "turn3" });
run5.say(P_SAP, "【群聊】\n得一句，冇詳細。");
run5.agentEnd(P_SAP);
run5.say(P_SHI, "舊式回覆，冇 marker。");
run5.agentEnd(P_SHI);
assert.deepEqual(await liveTexts(run5), [
  "群聊測試",
  "短句一則。",
  "第一段。\n第二行。",
  "turn2",
  "收到，知道了。",
  "turn3",
  "得一句，冇詳細。",
  "舊式回覆，冇 marker。",
]);

// Turn 4：正文講到標記（行中／句首有字）唔算標記；群聊段內講到【詳細】照顯示
res = await post(run5, "/send", { text: "turn4" });
run5.say(P_SAP, "我會將【詳細】之後嘅內容全部隱藏，同埋【群聊】到【詳細】之間才顯示。\n\n第二段唔應該出。");
run5.agentEnd(P_SAP);
run5.say(P_SHI, "【群聊】\n講到【詳細】就會停？唔係，呢句係文字。\n\n【詳細】\n真細節");
run5.agentEnd(P_SHI);
assert.deepEqual(await liveTexts(run5), [
  "群聊測試",
  "短句一則。",
  "第一段。\n第二行。",
  "turn2",
  "收到，知道了。",
  "turn3",
  "得一句，冇詳細。",
  "舊式回覆，冇 marker。",
  "turn4",
  "我會將【詳細】之後嘅內容全部隱藏，同埋【群聊】到【詳細】之間才顯示。",
  "講到【詳細】就會停？唔係，呢句係文字。",
]);

// Turn 5：群聊那塊係空 → fallback 第一段（唔計標記行）；行首「【詳細】」+字唔算標記
res = await post(run5, "/send", { text: "turn5" });
run5.say(P_SAP, "前言一句\n【群聊】\n【詳細】\n得細節");
run5.agentEnd(P_SAP);
run5.say(P_SHI, "【詳細】之後全部隱藏。\n\n第二段");
run5.agentEnd(P_SHI);
assert.deepEqual(await liveTexts(run5), [
  "群聊測試",
  "短句一則。",
  "第一段。\n第二行。",
  "turn2",
  "收到，知道了。",
  "turn3",
  "得一句，冇詳細。",
  "舊式回覆，冇 marker。",
  "turn4",
  "我會將【詳細】之後嘅內容全部隱藏，同埋【群聊】到【詳細】之間才顯示。",
  "講到【詳細】就會停？唔係，呢句係文字。",
  "turn5",
  "前言一句",
  "【詳細】之後全部隱藏。",
]);

// 所有 turn 完結後：私聊（冇 pending）唔上房，即使有【群聊】標記
run5.say(P_SAP, "私聊一句：唔應該上房");
run5.say(P_SHI, "【群聊】\n呢句都係私聊（冇 pending）");
assert.equal((await liveTexts(run5)).length, 14);

// ======================================================================
// Run #6：pending 已 arm 但未見到「我們嗰句」嘅 user message_end（例如 session 忙緊私聊）
//   → 期間嘅 assistant 訊息（舊 turn）唔上房；直到我們嗰句真係被處理才開閘
// ======================================================================
const run6 = makeRun({ store: new Map() });
await entry.apply(run6.context);
run6.skipUserEnd = true; // 假 host：send 時唔 emit user message_end（排咗隊）
res = await post(run6, "/send", { text: "排隊中嘅一句" });
assert.equal(res.body.ok, true);
// 舊（私聊）turn 未完，仲有 assistant 訊息 → 未 opened → 唔上房
run6.say(P_SAP, "【群聊】\n舊 turn 講到群聊都唔算");
run6.agentEnd(P_SAP);
assert.deepEqual(await liveTexts(run6), ["排隊中嘅一句"]);
// 若玉喺私聊再講嘢（user message_end 同文唔同）→ 唔開閘
run6.sayUser(P_SAP, "（私聊）若玉講嘅另一句");
run6.say(P_SAP, "私聊回覆，唔應該上房");
// 即使用同一句原文（冇【房】前綴）都唔算（本窗她自己打落去）
run6.sayUser(P_SAP, "排隊中嘅一句");
run6.say(P_SAP, "【群聊】\n跟住嘅唔算群聊回覆");
assert.deepEqual(await liveTexts(run6), ["排隊中嘅一句"]);
// 終於處理我們嗰句：host emit 同文（含【房】前綴）user message_end → 開閘
run6.sayUser(P_SAP, "【房】排隊中嘅一句");
run6.say(P_SAP, "【群聊】\n回應群聊嗰句。\n\n【詳細】\n細節");
run6.agentEnd(P_SAP);
assert.deepEqual(await liveTexts(run6), ["排隊中嘅一句", "回應群聊嗰句。"]);
// 之後私聊唔會再上
run6.say(P_SAP, "【群聊】\n之後嘅私聊");
assert.deepEqual(await liveTexts(run6), ["排隊中嘅一句", "回應群聊嗰句。"]);

// ======================================================================
// Run #7：room_say tool（唔受隱私閘限制）＋ /transcribe 驗證 ＋ parseSttOutput
// ======================================================================
const sttDir = "/tmp/group-chat-fake";
await fs.mkdir(sttDir, { recursive: true });
const run7 = makeRun({ store: new Map(), dataDir: sttDir });
await entry.apply(run7.context);

// tool 有註冊
const roomSay = run7.tools.find((tool) => tool.name === "room_say");
assert.ok(roomSay, "要註冊 room_say");
assert.deepEqual(roomSay.parameters.required, ["text"]);

// 冇任何 pending：tool 叫嘅就直接上房（隱私閘例外）＋寫入 log
let toolResult = await roomSay.execute({ text: "  小S 貼一句  ", context: { sessionId: SAP, sessionPath: P_SAP } });
assert.ok(toolResult.content[0].text.includes("sapling"));
assert.ok(!toolResult.isError);
toolResult = await roomSay.execute({ text: "始貼第二句", context: { sessionId: SHI, sessionPath: P_SHI } });
assert.ok(toolResult.content[0].text.includes("始"));
// 沒有 context sessionId 對得上，但用 who 參數
toolResult = await roomSay.execute({ text: "用 who 指定", who: "shi", context: {} });
assert.ok(toolResult.content[0].text.includes("始"));
// 認唔到人 → isError、唔上房
toolResult = await roomSay.execute({ text: "認唔到人", context: { sessionId: "sess_other" } });
assert.equal(toolResult.isError, true);
// 空白 → isError
assert.equal((await roomSay.execute({ text: "   ", context: { sessionId: SAP } })).isError, true);
// 只有 sessionPath 對得上（冇 sessionId）也認得
//（先確定 state 內有 path → 可以用 sayUser 觸發得嗎？不用；直接靠 who 以外的路：context.sessionPath 會 match state.paths）
toolResult = await roomSay.execute({ text: "用 sessionPath 認人", context: { sessionPath: P_SAP } });
assert.ok(toolResult.content[0].text.includes("sapling"));

res = await get(run7, "/live", { after: "0" });
assert.deepEqual(res.body.items.map((i) => [i.who, i.name, i.kind, i.text]), [
  ["sapling", "sapling", "assistant", "小S 貼一句"],
  ["shi", "始", "assistant", "始貼第二句"],
  ["shi", "始", "assistant", "用 who 指定"],
  ["sapling", "sapling", "assistant", "用 sessionPath 認人"],
]);
res = await get(run7, "/history", { limit: "10", cursor: "0" });
assert.equal(res.body.total, 4, "tool 嘅訊息也要 recordLog");
// room_say 係 bypass 隱私閘：冇 pending 也上；但平時嘅 private message_end 仍然唔上
run7.say(P_SAP, "私聊唔應該上房");
assert.equal((await liveTexts(run7)).length, 4);

// /transcribe 驗證（解讀不到 osascript → 500，但參數錯就 400）
res = await post(run7, "/transcribe", {});
assert.equal(res.status, 400);
res = await post(run7, "/transcribe", { audioBase64: "AAAA", locale: "xx-XX" });
assert.equal(res.status, 400);
assert.match(res.body.error, /zh-HK/);
res = await post(run7, "/transcribe", { audioBase64: Buffer.from("fake-audio").toString("base64"), mimeType: "audio/mp4" });
assert.equal(res.status, 500);
assert.equal(res.body.ok, false);
assert.equal(res.body.locale, "zh-HK", "預設 locale 係 zh-HK");
assert.match(res.body.error, /osascript/);
// 臨時音檔有清走
assert.deepEqual(await fs.readdir(sttDir), [], "音檔用完要 unlink");

// resolveExecutable 回一個假路徑 → execFile 會真的去跑（我們只驗證到佢有叫 execFile 就夠；
// 用一個不存在嘅路徑即可（唔會真係跑 osascript），確認 error 包成 ok:false
const run8 = makeRun({ store: new Map(), dataDir: sttDir, resolveExecutable: async () => ({ path: "/nonexistent/osascript", mtimeMs: 0, size: 1 }) });
await entry.apply(run8.context);
res = await post(run8, "/transcribe", { audioBase64: Buffer.from("fake-audio").toString("base64"), mimeType: "audio/webm;codecs=opus", locale: "zh-TW" });
assert.equal(res.status, 500);
assert.equal(res.body.locale, "zh-TW");
assert.equal(res.body.ok, false);
assert.deepEqual(await fs.readdir(sttDir), [], "失敗時也要 unlink");

// parseSttOutput：從腳本輸出抽 TEXT／state
assert.deepEqual(parseSttOutput("available=true onDevice=false\nstate=done\nTEXT: 你好，我係若玉\n", ""), { text: "你好，我係若玉", state: "done" });
assert.throws(() => parseSttOutput("state=denied\n", ""), /state=denied/);
assert.throws(() => parseSttOutput("", "some stderr"), /some stderr/);

// ======================================================================
// Run #8：多 step 回合（有 tool call）——每個 step 後嘅 turn_end 唔可以收 pending
// ======================================================================
const run9 = makeRun({ store: new Map() });
await entry.apply(run9.context);
res = await post(run9, "/send", { text: "多步測試" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.waiting, { sapling: true, shi: true });

// SAP：step 1 commentary（unmarked）→ turn_end；step 2 marked final → 要上房
run9.say(P_SAP, "我先睇下。");
run9.stepEnd(P_SAP);
let live8 = await get(run9, "/live", { after: "0" });
assert.deepEqual(live8.body.waiting, { sapling: true, shi: true }, "中途 turn_end 唔可以清等回");
assert.deepEqual(live8.body.items.map((i) => i.text), ["多步測試"]);
run9.say(P_SAP, "【群聊】\n做完了，係咁。\n\n【詳細】\n細節");
run9.stepEnd(P_SAP);
assert.deepEqual(await liveTexts(run9), ["多步測試", "做完了，係咁。"], "多步之後 final 都要上房");
run9.agentEnd(P_SAP);
live8 = await get(run9, "/live", { after: "0" });
assert.deepEqual(live8.body.waiting, { sapling: false, shi: true });

// SHI：多 step 全部冇 marker → 用最後一條第一段 fallback；agent_end（willRetry 除外）才推
run9.say(P_SHI, "查緊，第 1 步。");
run9.stepEnd(P_SHI);
assert.ok(!(await liveTexts(run9)).includes("查緊，第 1 步。"));
run9.say(P_SHI, "查完，最後答案。\n\n第二段唔要");
run9.stepEnd(P_SHI);
run9.agentEnd(P_SHI, { willRetry: true }); // 會 retry：未係真正收尾
assert.ok(!(await liveTexts(run9)).includes("查完，最後答案。"), "willRetry 嘅 agent_end 唔好收尾");
run9.say(P_SHI, "重試後嘅最後答案。\n\n第二段唔要");
run9.agentEnd(P_SHI);
assert.deepEqual(await liveTexts(run9), ["多步測試", "做完了，係咁。", "重試後嘅最後答案。"]);
live8 = await get(run9, "/live", { after: "0" });
assert.deepEqual(live8.body.waiting, { sapling: false, shi: false });
// agent_end 之後嘅私聊仍然唔上
run9.say(P_SHI, "【群聊】\n之後私聊");
assert.equal((await liveTexts(run9)).length, 3);

// ======================================================================
// Run #10：轉述（0.9.0）——真訊息、收到轉述開閘、每邊每輪最多 2 次
// ======================================================================
const FWD = "【房·轉述】";
const fwdSends = (run) => run.sends.filter((s) => s.text.startsWith(FWD));
const run10 = makeRun({ store: new Map() });
await entry.apply(run10.context);

let r10 = await post(run10, "/send", { text: "轉述測試" });
assert.equal(r10.body.ok, true);
run10.sends.length = 0; // 清走原本兩個【房】send

// 1) SAP 喺房回覆（marked）→ 轉述去 SHI（SAP 1/2）
run10.say(P_SAP, "【群聊】\n小S：收到～\n\n【詳細】\n唔好轉述呢句");
await sleep(20);
let f = fwdSends(run10);
assert.equal(f.length, 1);
assert.equal(f[0].sessionId, SHI);
assert.equal(f[0].scope, "all");
assert.equal(f[0].deliverAs, "followUp");
assert.ok(f[0].text.startsWith(`${FWD}sapling 在群聊房說：\n小S：收到～\n\n`));
assert.ok(f[0].text.includes("不是若玉說的"));
assert.ok(f[0].text.includes("可以回一兩句；不想回就不用回"));
assert.ok(!f[0].text.includes("不用回覆"), "唔再寫「不用回覆」");
assert.ok(!f[0].text.includes("唔好轉述"), "【詳細】那塊唔好轉述");
assert.match((await get(run10, "/live", { after: "0" })).body.diag.forward, /已轉述 sapling→始（1\/2/);
assert.ok(!(await liveTexts(run10)).some((t) => t.includes(FWD)), "轉述本身唔上房");
run10.agentEnd(P_SAP);

// （假 host 嘅 session:send 對轉述也 emit 了 user message_end → SHI 開咗 pending）
// 2) SHI 回覆個轉述（marked）→ 上房，再轉述返 SAP（SHI 1/2）
run10.say(P_SHI, "【群聊】\n始：我知喇。\n\n【詳細】\n細節");
await sleep(20);
f = fwdSends(run10);
assert.equal(f.length, 2, "SHI 回覆轉述 → 轉返 SAP");
assert.equal(f[1].sessionId, SAP);
assert.ok(f[1].text.startsWith(`${FWD}始 在群聊房說：\n始：我知喇。\n\n`));
run10.agentEnd(P_SHI);

// 3) 再各回一次：SAP 2/2 → SHI；SHI 2/2 → SAP
run10.say(P_SAP, "【群聊】\n小S：好。");
await sleep(20);
run10.agentEnd(P_SAP);
run10.say(P_SHI, "【群聊】\n始：嗯。");
await sleep(20);
run10.agentEnd(P_SHI);
f = fwdSends(run10);
assert.deepEqual(f.map((s) => s.sessionId), [SHI, SAP, SHI, SAP], "A→B、B→A、A→B、B→A 共 4 次");
assert.match((await get(run10, "/live", { after: "0" })).body.diag.forward, /已轉述 始→sapling（2\/2/);

// 4) 兩邊都到 2 次上限：SAP 再回覆照上房，但唔再轉述（所以 SHI 唔會再有 pending）；SHI 用 room_say 講也唔再轉
run10.say(P_SAP, "【群聊】\n小S：第三次，唔轉。");
await sleep(20);
run10.agentEnd(P_SAP);
const roomSay10Early = run10.tools.find((t) => t.name === "room_say");
await roomSay10Early.execute({ text: "始：第三次，唔轉。", context: { sessionId: SHI } });
await sleep(20);
assert.equal(fwdSends(run10).length, 4, "到 2 次上限就唔再轉述");
assert.deepEqual(await liveTexts(run10), [
  "轉述測試",
  "小S：收到～",
  "始：我知喇。",
  "小S：好。",
  "始：嗯。",
  "小S：第三次，唔轉。",
  "始：第三次，唔轉。",
]);
res = await get(run10, "/history", { limit: "20", cursor: "0" });
assert.ok(!res.body.items.some((i) => i.text.includes(FWD)), "轉述唔記入 log");

// 5) 冇 pending（agent_end 完晒）之後嘅私聊唔上房
run10.say(P_SAP, "【群聊】\n呢句係私聊回覆（冇 pending）");
assert.equal((await liveTexts(run10)).length, 7);

// 6) 若玉再發一句 → counter 重置 → 又可以轉述 2 次
r10 = await post(run10, "/send", { text: "第二輪" });
assert.equal(r10.body.ok, true);
run10.sends.length = 0;
run10.say(P_SAP, "【群聊】\n小S：第二輪第一句。");
await sleep(20);
f = fwdSends(run10);
assert.equal(f.length, 1, "新一輪 counter 重置");
assert.equal(f[0].sessionId, SHI);
run10.agentEnd(P_SAP);
// room_say 也轉述（同一輪 SAP 第二次 → 2/2 → 之後就唔轉）
const roomSay10 = run10.tools.find((t) => t.name === "room_say");
await roomSay10.execute({ text: "小S用 tool 講一句", context: { sessionId: SAP } });
await sleep(20);
f = fwdSends(run10);
assert.equal(f.length, 2);
assert.ok(f[1].text.includes("小S用 tool 講一句"));
await roomSay10.execute({ text: "小S第三次 tool", context: { sessionId: SAP } });
await sleep(20);
assert.equal(fwdSends(run10).length, 2, "SAP 已到 2/2");
assert.ok((await liveTexts(run10)).includes("小S第三次 tool"), "回覆本身仍上房");

// ======================================================================
// Run #11：轉述防護——文字已係轉述前綴唔再轉；過咗 ROUND_TTL 唔轉
// ======================================================================
const run11 = makeRun({ store: new Map() });
await entry.apply(run11.context);
res = await post(run11, "/send", { text: "前綴防護" });
assert.equal(res.body.ok, true);
run11.sends.length = 0;
run11.say(P_SAP, "【群聊】\n【房·轉述】呢句唔應該再轉\n\n【詳細】\n…");
await sleep(20);
assert.equal(fwdSends(run11).length, 0, "轉述前綴嘅文字唔再轉述");
assert.ok((await liveTexts(run11)).includes("【房·轉述】呢句唔應該再轉"), "回覆本身仍上房");
run11.agentEnd(P_SAP);

// 過咗 ROUND_TTL_MS（10 分鐘）：room_say 也唔轉述（用 patch Date.now +11 分鐘）
res = await post(run11, "/send", { text: "太遲" });
assert.equal(res.body.ok, true);
run11.sends.length = 0;
const realNow = Date.now;
Date.now = () => realNow() + 11 * 60_000;
try {
  const roomSay11 = run11.tools.find((t) => t.name === "room_say");
  await roomSay11.execute({ text: "太遲嘅 tool 訊息", context: { sessionId: SAP } });
  await sleep(20);
  assert.ok((await liveTexts(run11)).includes("太遲嘅 tool 訊息"), "訊息本身仍上房");
  assert.equal(fwdSends(run11).length, 0, "過咗 ROUND_TTL 唔轉述");
} finally {
  Date.now = realNow;
}

// ======================================================================
// Run #12：冇 agent_end 嘅保險——最後一條唔係 toolUse → 4 秒 idle 後 flush fallback
// ======================================================================
const run12 = makeRun({ store: new Map() });
await entry.apply(run12.context);
res = await post(run12, "/send", { text: "idle 測試" });
assert.equal(res.body.ok, true);
// SAP：最後一條（stopReason stop）冇【群聊】→ arm idle timer（4 秒）；唔送 agent_end
run12.busCb({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "嗯。\n\n（回不回，是我選的。）" }] } }, P_SAP);
assert.ok(!(await liveTexts(run12)).includes("嗯。"), "idle timer 未到唔好即刻上");
let live12 = await get(run12, "/live", { after: "0" });
assert.equal(live12.body.diag.lastEvent.type, "message_end");
assert.equal(live12.body.diag.lastEvent.role, "assistant");
assert.equal(live12.body.diag.agentEnds, 0);
await sleep(4500);
assert.ok((await liveTexts(run12)).includes("嗯。"), "冇 agent_end：4 秒 idle 後 fallback 要上房");
live12 = await get(run12, "/live", { after: "0" });
assert.equal(live12.body.diag.idleFlushes, 1);
// idle flush 之後 pending 已清：再嚟嘅私聊唔上房
run12.say(P_SAP, "【群聊】\n之後私聊");
assert.ok(!(await liveTexts(run12)).includes("之後私聊"));
run12.agentEnd(P_SAP);
live12 = await get(run12, "/live", { after: "0" });
assert.equal(live12.body.diag.agentEnds, 1, "agent_end 到達時要計數（diagnose 真 host 有冇送）");
assert.equal(live12.body.diag.lastEvent.type, "agent_end");

// ======================================================================
// Run #13：toolUse 之後唔 arm idle timer（多步回合唔可以被 idle flush 食咗）
// ======================================================================
const run13 = makeRun({ store: new Map() });
await entry.apply(run13.context);
res = await post(run13, "/send", { text: "toolUse 測試" });
assert.equal(res.body.ok, true);
run13.busCb(
  {
    type: "message_end",
    message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "查緊。" }, { type: "toolCall", id: "c1", name: "x", arguments: {} }] },
  },
  P_SHI
);
await sleep(4500);
assert.ok(!(await liveTexts(run13)).includes("查緊。"), "toolUse 之後唔應該 idle finalize");
let live13 = await get(run13, "/live", { after: "0" });
assert.equal(live13.body.diag.idleFlushes, 0);
// pending 仍然健在：佢再出 marked final 都要上房
run13.say(P_SHI, "【群聊】\n做好了。");
assert.ok((await liveTexts(run13)).includes("做好了。"));
run13.agentEnd(P_SHI);

// ======================================================================
// Run #14：中途收到轉述（pending 被新 message 頂上）→ 舊 pending 嘅 fallback 要 flush 埋
// ======================================================================
const run14 = makeRun({ store: new Map() });
await entry.apply(run14.context);
res = await post(run14, "/send", { text: "替換測試" });
assert.equal(res.body.ok, true);
run14.say(P_SAP, "前半。\n\n第二段"); // unmarked（stop）→ fallback 暫存；未到 idle
assert.ok(!(await liveTexts(run14)).includes("前半。"));
const roomSay14 = run14.tools.find((t) => t.name === "room_say");
await roomSay14.execute({ text: "始：hi", context: { sessionId: SHI } }); // → 轉述去 SAP → fake emit user msg_end
await sleep(30);
assert.ok((await liveTexts(run14)).includes("前半。"), "舊 pending 被替換前 fallback 要 flush");
assert.ok(!(await liveTexts(run14)).some((t) => t.startsWith(FWD)), "轉述唔上房");
// 新 pending（轉述）已開：SAP 回覆轉述要上房
run14.say(P_SAP, "【群聊】\n咁我回一句。");
assert.ok((await liveTexts(run14)).includes("咁我回一句。"));
run14.agentEnd(P_SAP);

// ======================================================================
// Run #15：@ 提及（0.11.0：@ 唔再 restrict 送件 —— 兩邊都送，to 照記；@若玉-only 照舊唔送）
// ======================================================================
const run15 = makeRun({ store: new Map() });
await entry.apply(run15.context);

res = await post(run15, "/send", { text: "@小S 你好呀" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.mentions, ["sapling"]);
assert.equal(run15.sends.length, 2, "@小S 都係兩邊送（0.11.0）");
assert.deepEqual(run15.sends.map((x) => x.sessionId), [SAP, SHI]);
assert.equal(run15.sends[0].text, "【房】@小S 你好呀");
assert.equal(run15.sends[1].text, "【房】@小S 你好呀");
assert.deepEqual(res.body.items.map((i) => [i.who, i.text, i.to]), [["ruoyu", "@小S 你好呀", ["sapling"]]]);
assert.deepEqual(res.body.waiting, { sapling: true, shi: true });
assert.equal(res.body.results.length, 2);
// 兩邊都開咗閘 → 兩邊 marked 回覆都上房
run15.say(P_SAP, "【群聊】\n小S：收到。");
run15.say(P_SHI, "【群聊】\n始：我都收到。");
assert.ok((await liveTexts(run15)).includes("小S：收到。"));
assert.ok((await liveTexts(run15)).includes("始：我都收到。"));
run15.agentEnd(P_SAP);
run15.agentEnd(P_SHI);

// @始 → 兩邊都送（to 記 shi）
run15.sends.length = 0;
res = await post(run15, "/send", { text: "@始 你講" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.mentions, ["shi"]);
assert.equal(run15.sends.length, 2);
assert.deepEqual(run15.sends.map((x) => x.sessionId), [SAP, SHI]);
assert.deepEqual(res.body.items[0].to, ["shi"]);
run15.agentEnd(P_SAP);
run15.agentEnd(P_SHI);

// @若玉（冇 @ AI）→ 照舊：只是標記，唔送任何 session；waiting 不變
run15.sends.length = 0;
const waitingBeforeRuoyu = { ...(await get(run15, "/live", { after: "0" })).body.waiting };
res = await post(run15, "/send", { text: "@若玉 自己記住" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.mentions, ["ruoyu"]);
assert.equal(run15.sends.length, 0, "@若玉 唔送 session");
assert.deepEqual(res.body.results, []);
assert.deepEqual(res.body.items.map((i) => [i.who, i.text, i.to]), [["ruoyu", "@若玉 自己記住", ["ruoyu"]]]);
assert.deepEqual(res.body.waiting, waitingBeforeRuoyu, "@若玉 唔影響 waiting");
assert.equal(res.body.delayed, null, "@若玉 唔會排第二棒");

// @小S @始 兩位 → 兩邊都送
run15.sends.length = 0;
res = await post(run15, "/send", { text: "@小S @始 兩位好" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.mentions, ["sapling", "shi"]);
assert.deepEqual(run15.sends.map((x) => x.sessionId), [SAP, SHI]);
assert.deepEqual(res.body.items[0].to, ["sapling", "shi"]);
run15.agentEnd(P_SAP);
run15.agentEnd(P_SHI);

// 唔係 @ 詞（@shirt）→ 唔算提及 → 照舊兩邊送
run15.sends.length = 0;
res = await post(run15, "/send", { text: "@shirt 唔係提及" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.mentions, []);
assert.equal(run15.sends.length, 2);
assert.equal(res.body.items[0].to, undefined);
run15.agentEnd(P_SAP);
run15.agentEnd(P_SHI);

// `to` 要記入 /history
res = await get(run15, "/history", { limit: "50", cursor: "0" });
const histMention = res.body.items.find((i) => i.text === "@小S 你好呀");
assert.ok(histMention);
assert.deepEqual(histMention.to, ["sapling"]);

// ======================================================================
// Run #16：room_at tool（貼一句並 @ 對象）＋ /sound route
// ======================================================================
const run16 = makeRun({ store: new Map(), dataDir: sttDir });
await entry.apply(run16.context);
const roomAt = run16.tools.find((t) => t.name === "room_at");
assert.ok(roomAt, "要註冊 room_at");
assert.deepEqual(roomAt.parameters.required, ["who", "text"]);
let r16 = await roomAt.execute({ who: "ruoyu", text: "若玉，答你。", context: { sessionId: SAP } });
assert.ok(!r16.isError);
assert.ok(r16.content[0].text.includes("若玉"));
assert.equal(r16.details.to, "ruoyu");
res = await get(run16, "/live", { after: "0" });
assert.deepEqual(res.body.items.map((i) => [i.who, i.name, i.text, i.to]), [["sapling", "sapling", "若玉，答你。", ["ruoyu"]]]);
assert.equal((await roomAt.execute({ who: "nobody", text: "x", context: { sessionId: SAP } })).isError, true);
assert.equal((await roomAt.execute({ who: "ruoyu", text: "   ", context: { sessionId: SAP } })).isError, true);
assert.equal((await roomAt.execute({ who: "ruoyu", text: "x", context: {} })).isError, true);
// /sound：resolveExecutable 回 null → 500 提示音不可用
res = await get(run16, "/sound");
assert.equal(res.status, 500);
assert.equal(res.body.ok, false);
assert.match(res.body.error, /提示音不可用/);

// fake afconvert：寫一個假 WAV 去 outPath（$6），內容記住來源檔名（$5）→ /sound 回 base64＋用完 unlink
const fakeAfconvert = "/tmp/group-chat-fake/fake-afconvert.sh";
await fs.writeFile(fakeAfconvert, "#!/bin/sh\nprintf 'SRC=%s' \"$(basename \"$5\")\" > \"$6\"\n", { mode: 0o755 });
const run17 = makeRun({
  store: new Map(),
  dataDir: sttDir,
  resolveExecutable: async (input) =>
    input.candidates.includes("afconvert") ? { path: fakeAfconvert, mtimeMs: 0, size: 1 } : null,
});
await entry.apply(run17.context);
res = await get(run17, "/sound");
assert.equal(res.status, 200);
assert.equal(res.body.ok, true);
assert.equal(res.body.mime, "audio/wav");
assert.equal(Buffer.from(res.body.base64, "base64").toString(), "SRC=Morse.aiff", "提示音第一個候選係 Morse（0.10.2）");
assert.deepEqual(await fs.readdir(sttDir), ["fake-afconvert.sh"], "轉出的 wav 用完要 unlink");
// 第二次（cache）仍然有聲
res = await get(run17, "/sound");
assert.equal(res.body.ok, true);
assert.equal(Buffer.from(res.body.base64, "base64").toString(), "SRC=Morse.aiff");
// 清走 fake 腳本（免得影響下一次跑嘅 readdir 斷言）
await fs.unlink(fakeAfconvert).catch(() => {});

// ======================================================================
// Run #18：順序送（0.11.0）——第一棒即刻、第二棒 80ms 後（原句＋房間補充）；奇偶輪流
// ======================================================================
process.env.GROUP_CHAT_SECOND_DELAY_MS = "80";
const run18 = makeRun({ store: new Map() });
await entry.apply(run18.context);
/* 注意：房間照舊有「轉述」（【房·轉述】…）——係另一個 send；呢度只數「若玉／第二棒」嘅 send */
const plainSends = (run) => run.sends.filter((x) => !String(x.text).startsWith("【房·轉述】"));

// 第一輪（roundSeq 1，奇數）→ sapling 先、始做第二棒（80ms 後）
res = await post(run18, "/send", { text: "順序一" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.results.map((r) => [r.alias, r.accepted]), [["sapling", true]]);
assert.equal(plainSends(run18).length, 1, "第二棒未送");
assert.equal(plainSends(run18)[0].sessionId, SAP);
assert.equal(plainSends(run18)[0].text, "【房】順序一");
assert.deepEqual(res.body.waiting, { sapling: true, shi: false });
assert.ok(res.body.delayed && res.body.delayed.alias === "shi", "/send 回應有 delayed: { alias, at }");
assert.equal(typeof res.body.delayed.at, "number");
let live18 = await get(run18, "/live", { after: "0" });
assert.equal(live18.body.delayed.alias, "shi", "/live 都見到 delayed");
// 第一棒（sapling）marked 回覆上房 → 30 秒（呢度 80ms）未到之前已經回咗
run18.say(P_SAP, "【群聊】\n第一棒：我答。");
run18.agentEnd(P_SAP);
assert.ok((await liveTexts(run18)).includes("第一棒：我答。"));
// 0.11.1：state.delayed 仲 pending（第二棒未送）→ 第一棒回覆唔會轉述（唔會有【房·轉述】send）
await sleep(15);
assert.equal(run18.sends.filter((x) => String(x.text).startsWith("【房·轉述】")).length, 0, "第二棒未送 → 唔轉述");
// 等第二棒 timer → 始收到：原句＋房間補充（摘錄 sapling 嘅回覆）
await sleep(180);
assert.equal(plainSends(run18).length, 2);
assert.equal(plainSends(run18)[1].sessionId, SHI);
assert.equal(plainSends(run18)[1].text, "【房】順序一\n\n（房間補充：sapling 已經回覆 —「第一棒：我答。」）");
live18 = await get(run18, "/live", { after: "0" });
assert.equal(live18.body.delayed, null, "第二棒已送 → delayed 清咗");
assert.deepEqual(live18.body.waiting, { sapling: false, shi: true });
// 第二棒嘅回覆都上房（pendingQueue 有排到嗰句）；第二棒送完（delayed 清咗）→ 轉述恢復正常
run18.say(P_SHI, "【群聊】\n第二棒：始收到。");
run18.agentEnd(P_SHI);
assert.ok((await liveTexts(run18)).includes("第二棒：始收到。"));
await sleep(20);
const fwd18 = run18.sends.filter((x) => String(x.text).startsWith("【房·轉述】"));
assert.equal(fwd18.length, 1, "第二棒送出後，轉述恢復（始→sapling）");
assert.equal(fwd18[0].sessionId, SAP);
assert.match(fwd18[0].text, /第二棒：始收到。/);

// 第二輪（roundSeq 2，偶數）→ 始先、sapling 做第二棒；第一棒（始）未回 → 補充講「尚未回覆」
run18.sends.length = 0;
res = await post(run18, "/send", { text: "順序二" });
assert.deepEqual(res.body.results.map((r) => r.alias), ["shi"]);
assert.equal(res.body.delayed.alias, "sapling");
await sleep(180);
assert.equal(plainSends(run18).length, 2);
assert.equal(plainSends(run18)[0].sessionId, SHI);
assert.equal(plainSends(run18)[1].sessionId, SAP);
assert.equal(plainSends(run18)[1].text, "【房】順序二\n\n（房間補充：始 尚未回覆）");
run18.say(P_SHI, "【群聊】\n始：我先答。");
run18.say(P_SAP, "【群聊】\n小S：我後答。");
run18.agentEnd(P_SHI);
run18.agentEnd(P_SAP);
assert.ok((await liveTexts(run18)).includes("小S：我後答。"));

// 第三輪：30 秒（80ms）內再 /send → 上一輪第二棒即刻 flush 咗先（唔死鎖），再做新一輪
run18.sends.length = 0;
res = await post(run18, "/send", { text: "第三輪一" }); // roundSeq 3（奇）→ sapling 先，始等
assert.equal(res.body.delayed.alias, "shi");
assert.equal(plainSends(run18).length, 1);
res = await post(run18, "/send", { text: "第三輪二" }); // roundSeq 4（偶）→ flush 舊第二棒（去始），再送新一輪第一棒（始）
assert.equal(plainSends(run18).length, 3);
assert.equal(plainSends(run18)[1].sessionId, SHI);
assert.equal(plainSends(run18)[1].text, "【房】第三輪一\n\n（房間補充：sapling 尚未回覆）");
assert.equal(plainSends(run18)[2].sessionId, SHI);
assert.equal(plainSends(run18)[2].text, "【房】第三輪二");
assert.equal(res.body.delayed.alias, "sapling");
await sleep(180);
assert.equal(plainSends(run18).length, 4);
assert.equal(plainSends(run18)[3].sessionId, SAP);
assert.equal(plainSends(run18)[3].text, "【房】第三輪二\n\n（房間補充：始 尚未回覆）");
run18.agentEnd(P_SAP);
run18.agentEnd(P_SHI);

// 第四：@小S 都係順序送（兩邊）；只 @若玉 唔送、唔排第二棒
run18.sends.length = 0;
res = await post(run18, "/send", { text: "@小S 呢句兩邊都送" }); // roundSeq 5（奇）→ sapling 先
assert.deepEqual(res.body.mentions, ["sapling"]);
assert.equal(res.body.results.length, 1);
assert.equal(plainSends(run18).length, 1);
assert.equal(plainSends(run18)[0].sessionId, SAP);
assert.equal(res.body.delayed.alias, "shi");
assert.deepEqual(res.body.items[0].to, ["sapling"]);
await sleep(180);
assert.equal(plainSends(run18).length, 2);
assert.equal(plainSends(run18)[1].sessionId, SHI);
run18.sends.length = 0;
res = await post(run18, "/send", { text: "@若玉 只係標記" });
assert.equal(res.body.ok, true);
assert.equal(res.body.delayed, null);
assert.equal(run18.sends.length, 0);

// 第五：第一棒送失敗（sapling 拋錯）都照排第二棒；第二棒照送（補充：尚未回覆）
run18.sends.length = 0;
run18.sendError = (input) => (input.sessionId === SAP ? "session_busy" : null);
res = await post(run18, "/send", { text: "第一棒失敗" }); // roundSeq 6（偶）→ shi 先，sapling 第二棒
run18.sendError = null;
assert.deepEqual(res.body.results.map((r) => [r.alias, r.ok]), [["shi", true]]);
assert.equal(res.body.delayed.alias, "sapling");
await sleep(180);
assert.equal(plainSends(run18).length, 2);
assert.equal(plainSends(run18)[1].sessionId, SAP);
assert.equal(plainSends(run18)[1].text, "【房】第一棒失敗\n\n（房間補充：始 尚未回覆）");
run18.agentEnd(P_SAP);
run18.agentEnd(P_SHI);

// ======================================================================
// Run #19：即時語音轉錄（0.12.0）—— /stt-start、/stt-state、/stt-stop（假 swiftc + 假 helper）
// dictation 模式：一段講完自動定稿（final:true + segment）→ 繼續聽（helper 唔 exit）；stop → 當前段 final + done
// ======================================================================
{
  const liveDir = await fs.mkdtemp("/tmp/group-chat-live-test-");
  const marker = `${liveDir}/compiles.log`;

  // 假 helper：ready → 40ms「你」→ 80ms「你好」→ 120ms 段 0 定稿 → 160ms 段 1「世界」→ 200ms「世界呀」
  // → stop：段 1 定稿 + done + exit 0
  const helperSrc = `${liveDir}/helper.mjs`;
  await fs.writeFile(
    helperSrc,
    `process.stdout.write(JSON.stringify({ ready: true, locale: process.argv[2] || "zh-HK" }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const timers = [
  setTimeout(() => out({ text: "你", final: false, segment: 0 }), 40),
  setTimeout(() => out({ text: "你好", final: false, segment: 0 }), 80),
  setTimeout(() => out({ text: "你好", final: true, segment: true, index: 0 }), 120),
  setTimeout(() => out({ text: "世界", final: false, segment: 1 }), 160),
  setTimeout(() => out({ text: "世界呀", final: false, segment: 1 }), 200),
];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  if (buf.includes("stop")) {
    for (const t of timers) clearTimeout(t);
    out({ text: "世界呀", final: true, segment: true, index: 1 });
    out({ done: true });
    setTimeout(() => process.exit(0), 15);
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );

  // 假 swiftc：args 有 -o → 寫個 shebang + helperSrc 去 out（chmod 755）；compile 次數記入 marker
  const writeFakeSwiftc = async (file, helperPath, markerPath) => {
    await fs.writeFile(
      file,
      `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
if (outIdx < 0) { process.stderr.write("no -o\\n"); process.exit(2); }
if (args.includes("-sdk")) { process.stderr.write("unexpected -sdk retry\\n"); process.exit(2); }
${markerPath ? `fs.appendFileSync(${JSON.stringify(markerPath)}, "compile\\n");` : ""}
fs.writeFileSync(args[outIdx + 1], "#!" + process.execPath + "\\n" + fs.readFileSync(${JSON.stringify(helperPath)}, "utf8"), { mode: 0o755 });
`,
      { mode: 0o755 },
    );
  };
  const fakeSwiftc = `${liveDir}/fake-swiftc.mjs`;
  await writeFakeSwiftc(fakeSwiftc, helperSrc, marker);

  const liveData = `${liveDir}/data`;
  await fs.mkdir(liveData, { recursive: true });
  const liveResolve = async (input) => (input.candidates.includes("swiftc") ? { path: fakeSwiftc, mtimeMs: 0, size: 1 } : null);
  const run19 = makeRun({ store: new Map(), dataDir: liveData, resolveExecutable: liveResolve });
  await entry.apply(run19.context);

  // 語言驗證（同 /transcribe 一樣）
  res = await post(run19, "/stt-start", { locale: "xx-XX" });
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);

  // 開即時辨識：compile 一次 → spawn helper → ready
  res = await post(run19, "/stt-start", { locale: "zh-HK" });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.state, "listening");
  assert.equal((await fs.readFile(marker, "utf8")).trim().split("\n").length, 1, "第一次先 compile");

  // 段 0 partial（80ms 有「你好」）
  await sleep(100);
  let st = await get(run19, "/stt-state");
  assert.equal(st.body.state, "listening");
  assert.deepEqual(st.body.segments, []);
  assert.equal(st.body.partial, "你好");
  assert.equal(st.body.text, "");

  // 段 0 自動定稿（120ms）→ 段 1 partial —— helper 冇 exit，仍然 listening
  await sleep(130);
  st = await get(run19, "/stt-state");
  assert.equal(st.body.state, "listening", "自動定稿之後仍然 listening");
  assert.deepEqual(st.body.segments, ["你好"]);
  assert.equal(st.body.partial, "世界呀");
  assert.equal(st.body.text, "你好");

  // 停止 → 當前段定稿 + done
  res = await post(run19, "/stt-stop", {});
  assert.equal(res.body.ok, true);
  assert.equal(res.body.text, "你好世界呀");
  assert.deepEqual(res.body.segments, ["你好", "世界呀"]);
  assert.equal(res.body.state, "done");
  st = await get(run19, "/stt-state");
  assert.equal(st.body.state, "done");
  assert.equal(st.body.text, "你好世界呀");
  assert.deepEqual(st.body.segments, ["你好", "世界呀"]);

  // 再開：唔會再 compile（binary mtime 新過 source＋同一個 app instance cache）
  res = await post(run19, "/stt-start", { locale: "zh-HK" });
  assert.equal(res.body.ok, true);
  assert.equal((await fs.readFile(marker, "utf8")).trim().split("\n").length, 1, "第二次唔再 compile");
  await sleep(230);
  res = await post(run19, "/stt-stop", {});
  assert.equal(res.body.text, "你好世界呀");

  // 新 app instance、同一個 dataDir：已 cache binary → 就算 resolveExecutable 回 null 都開得到
  const run19b = makeRun({ store: new Map(), dataDir: liveData, resolveExecutable: async () => null });
  await entry.apply(run19b.context);
  res = await post(run19b, "/stt-start", { locale: "zh-HK" });
  assert.equal(res.body.ok, true, "cache binary 唔使再 compile");
  res = await post(run19b, "/stt-stop", {});
  assert.equal(res.body.ok, true);

  // default SDK 同 swiftc 唔夾（模擬若玉部機：compiler 6.3 / default SDK 27）→ ls（/bin/ls）讀到嘅其他 SDK 要試到
  // （MacOSX26.5.sdk 成功）；local-check 唔靠真實 SDK 目錄 → 硬編 fallback list 一定有 MacOSX26.5.sdk 呢個候選
  const sdkMarker = `${liveDir}/sdk-compiles.log`;
  const sdkSwiftc = `${liveDir}/sdk-swiftc.mjs`;
  await fs.writeFile(
    sdkSwiftc,
    `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
if (outIdx < 0) { process.stderr.write("no -o\\n"); process.exit(2); }
const sdkIdx = args.indexOf("-sdk");
const sdk = sdkIdx >= 0 ? args[sdkIdx + 1] : "";
if (!sdk.endsWith("MacOSX26.5.sdk")) {
  process.stderr.write("error: failed to build module 'Swift'; this SDK is not supported by the compiler (SDK: " + (sdk || "default") + ")\\n");
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(sdkMarker)}, "compile:" + sdk + "\\n");
fs.writeFileSync(args[outIdx + 1], "#!" + process.execPath + "\\n" + fs.readFileSync(${JSON.stringify(helperSrc)}, "utf8"), { mode: 0o755 });
`,
    { mode: 0o755 },
  );
  const sdkData = `${liveDir}/data-sdk`;
  await fs.mkdir(sdkData, { recursive: true });
  const run19e = makeRun({
    store: new Map(),
    dataDir: sdkData,
    resolveExecutable: async (input) => (input.candidates.includes("swiftc") ? { path: sdkSwiftc, mtimeMs: 0, size: 1 } : null),
  });
  await entry.apply(run19e.context);
  res = await post(run19e, "/stt-start", { locale: "zh-HK" });
  assert.equal(res.body.ok, true, "default SDK 唔夾 → 要試其他 SDK 成功");
  const sdkLog = (await fs.readFile(sdkMarker, "utf8")).trim().split("\n");
  assert.equal(sdkLog.length, 1, "第一個成功嘅 SDK 就停（唔會逐個試晒）");
  assert.match(sdkLog[0], /MacOSX26\.5\.sdk$/);
  res = await post(run19e, "/stt-stop", {});
  assert.equal(res.body.ok, true);

  // compile 失敗 → /stt-start ok:false（UI 見 ok:false fallback 舊 /transcribe）＋ state:error
  const failSwiftc = `${liveDir}/fail-swiftc.mjs`;
  await fs.writeFile(failSwiftc, `#!${process.execPath}\nprocess.stderr.write("boom: sdk mismatch\\n"); process.exit(1);\n`, { mode: 0o755 });
  const failData = `${liveDir}/data-fail`;
  await fs.mkdir(failData, { recursive: true });
  const run19c = makeRun({
    store: new Map(),
    dataDir: failData,
    resolveExecutable: async (input) => (input.candidates.includes("swiftc") ? { path: failSwiftc, mtimeMs: 0, size: 1 } : null),
  });
  await entry.apply(run19c.context);
  res = await post(run19c, "/stt-start", { locale: "zh-HK" });
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /即時辨識準備失敗/);
  assert.match(res.body.error, /boom/);
  assert.match(res.body.error, /候選 SDK/, "錯誤訊息要講明試過幾多個候選 SDK");
  st = await get(run19c, "/stt-state");
  assert.equal(st.body.state, "error");

  // helper 中途 crash → state:error、/stt-stop 用最後 partial 做 text
  const crashHelper = `${liveDir}/crash-helper.mjs`;
  await fs.writeFile(
    crashHelper,
    `process.stdout.write(JSON.stringify({ ready: true, locale: "zh-HK" }) + "\\n");
process.stdout.write(JSON.stringify({ text: "一半", final: false, segment: 0 }) + "\\n");
setTimeout(() => { process.stderr.write("audio device lost\\n"); process.exit(1); }, 60);
`,
  );
  const crashSwiftc = `${liveDir}/crash-swiftc.mjs`;
  await writeFakeSwiftc(crashSwiftc, crashHelper, null);
  const crashData = `${liveDir}/data-crash`;
  await fs.mkdir(crashData, { recursive: true });
  const run19d = makeRun({
    store: new Map(),
    dataDir: crashData,
    resolveExecutable: async (input) => (input.candidates.includes("swiftc") ? { path: crashSwiftc, mtimeMs: 0, size: 1 } : null),
  });
  await entry.apply(run19d.context);
  res = await post(run19d, "/stt-start", { locale: "zh-HK" });
  assert.equal(res.body.ok, true);
  await sleep(220);
  st = await get(run19d, "/stt-state");
  assert.equal(st.body.state, "error");
  assert.equal(st.body.partial, "一半");
  assert.match(st.body.error, /即時辨識中止/);
  res = await post(run19d, "/stt-stop", {});
  assert.equal(res.body.ok, true);
  assert.equal(res.body.text, "一半");

  await fs.rm(liveDir, { recursive: true, force: true });
}

process.env.GROUP_CHAT_SECOND_DELAY_MS = "0";
console.log("local check OK");