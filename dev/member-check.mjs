// 本機檢查（假 sdk，唔經真 host）：多聲房 0.13.0 的 N 個 member 行為（設定 → 成員、@、round-robin、轉述）。
// 跑：`node dev/member-check.mjs`（由 app 目錄跑）。
import assert from "node:assert/strict";

const S1 = "sess_AAA111";
const S2 = "sess_BBB222";
const S3 = "sess_CCC333";
const S4 = "sess_DDD444";
const P = { [S1]: "/fake/a/1.jsonl", [S2]: "/fake/b/2.jsonl", [S3]: "/fake/c/3.jsonl", [S4]: "/fake/d/4.jsonl" };
const pathOf = (id) => P[id] || null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const receipt = () => ({ ready: Promise.resolve(), disposeAsync: async () => {} });

class FakeApp {
  constructor() { this.routes = new Map(); }
  get(p, h) { this.routes.set(`GET ${p}`, h); }
  post(p, h) { this.routes.set(`POST ${p}`, h); }
  async call(method, path, { query = {}, body } = {}) {
    const h = this.routes.get(`${method} ${path}`);
    assert.ok(h, `route ${method} ${path}`);
    const c = {
      req: {
        query: (k) => query[k],
        json: async () => {
          if (body === undefined) throw new Error("invalid json");
          return body;
        },
      },
      json: (obj, status = 200) => ({ status, body: obj }),
    };
    return h(c);
  }
}

function makeRun({ configValues = {}, titles = {}, store = new Map() } = {}) {
  const run = { sends: [], tools: [], routeApp: null, busCb: null, configValues, sessionsListCalls: 0 };
  run.say = (path, content) =>
    run.busCb({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: content }] } }, path);
  run.context = {
    dataDir: "/tmp/gc-n-fake",
    logger: { info: async () => {}, warn: async () => {}, error: async () => {} },
    bus: {
      request: async (verb, input) => {
        if (verb === "session:get") {
          const p = pathOf(input.sessionId);
          if (!p) throw new Error("session not found");
          return { session: { sessionId: input.sessionId, path: p } };
        }
        if (verb === "session:send") {
          run.sends.push(input);
          const p = pathOf(input.sessionId);
          run.busCb({ type: "message_end", message: { role: "user", content: [{ type: "text", text: input.text }] } }, p);
          return { accepted: true, sessionPath: p };
        }
        if (verb === "session:history") return { messages: [] };
        if (verb === "session:list") {
          run.sessionsListCalls += 1;
          return {
            sessions: Object.entries(titles).map(([sessionId, title]) => ({
              sessionId, title, path: pathOf(sessionId), agentName: "agent-x", messageCount: 3, modified: 1,
              ownerPluginId: null, kind: null, visibility: "private", lifecycle: "active", archivedAt: null,
            })),
          };
        }
        if (verb === "session:entries") throw new Error("session:entries must not be called");
        throw new Error(`unexpected verb ${verb}`);
      },
      subscribe: (cb) => { run.busCb = cb; return receipt(); },
    },
    routes: {
      register: (registrar) => {
        run.routeApp = new FakeApp();
        registrar(run.routeApp);
        return receipt();
      },
    },
    storage: {
      global: {
        get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        getAll: async () => Object.fromEntries(store),
        set: async (k, v) => { store.set(k, structuredClone(v)); },
        delete: async (k) => { store.delete(k); },
        keys: async () => [...store.keys()],
        onChanged: () => () => {},
      },
      agent: () => ({}),
    },
    tools: { register: (t) => { run.tools.push(t); return receipt(); } },
    process: { resolveExecutable: async () => null },
    hooks: {},
    models: {},
    media: {},
    providers: {},
    capabilities: { get: async () => ({}) },
    config: {
      get: (k) => configValues[k],
      getAll: () => ({ ...configValues }),
      getSchema: () => null,
      getState: () => ({ global: { ...configValues }, agents: {}, sessions: {} }),
      set: () => {},
      setMany: () => {},
      forkSession: () => ({ copied: false }),
      discardSession: () => ({ discarded: false }),
    },
  };
  return run;
}

const { default: entry } = await import("../index.js");
const get = (run, path, query = {}) => run.routeApp.call("GET", path, { query });
const post = (run, path, body) => run.routeApp.call("POST", path, { body });

// ---------- Run A：三個 member（一個用自動標題、一個自訂 alias）＋自訂房名 ----------
const runA = makeRun({
  configValues: {
    roomName: "  午后房  ",
    member1SessionId: S1, member1Name: "阿甲", member1Alias: "a",
    member2SessionId: S2, member2Name: "", member2Alias: "",
    member3SessionId: S3, member3Name: "阿丙", member3Alias: "c",
    member4SessionId: "", member4Name: "", member4Alias: "",
  },
  titles: { [S1]: "第一本窗", [S2]: "第二本窗", [S3]: "第三本窗" },
});
await entry.apply(runA.context);
assert.deepEqual(runA.tools.map((t) => t.name), ["room_say", "room_at"]);
assert.equal(JSON.stringify(runA.tools).includes('"enum"'), false, "who 唔再係寫死 enum");

let res = await get(runA, "/live", { after: "0" });
assert.equal(res.body.room, "午后房", "房名由設定讀（trim 過）");
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.members.map((m) => [m.alias, m.name, m.slot, m.configured]), [
  ["a", "阿甲", 1, true],
  ["member2", "第二本窗", 2, true],
  ["c", "阿丙", 3, true],
]);
assert.deepEqual(res.body.waiting, { a: false, member2: false, c: false });
assert.deepEqual(res.body.diag.resolved, { a: true, member2: true, c: true });
assert.equal(res.body.diag.setup, null);
assert.deepEqual(res.body.user, { alias: "ruoyu", name: "使用者" });

res = await get(runA, "/sessions");
assert.equal(res.body.ok, true);
assert.equal(res.body.total, 3);
assert.deepEqual(res.body.sessions.map((s) => s.title).sort(), ["第一本窗", "第三本窗", "第二本窗"].sort());

// round-robin：第 1 輪 a 先
process.env.GROUP_CHAT_SECOND_DELAY_MS = "0";
res = await post(runA, "/send", { text: "早安" });
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.results.map((r) => r.alias), ["a", "member2", "c"]);
assert.deepEqual(runA.sends.map((s) => s.sessionId), [S1, S2, S3]);
assert.deepEqual(res.body.mentions, []);
assert.deepEqual(res.body.items.map((i) => [i.who, i.name, i.text]), [["ruoyu", "使用者", "早安"]]);

runA.sends.length = 0;
res = await post(runA, "/send", { text: "第二輪" });
assert.deepEqual(res.body.results.map((r) => r.alias), ["member2", "c", "a"]);
assert.deepEqual(runA.sends.map((s) => s.sessionId), [S2, S3, S1]);

runA.sends.length = 0;
res = await post(runA, "/send", { text: "第三輪" });
assert.deepEqual(res.body.results.map((r) => r.alias), ["c", "a", "member2"]);

// @顯示名 → 只送那位
runA.sends.length = 0;
res = await post(runA, "/send", { text: "@阿丙 你答一下" });
assert.deepEqual(res.body.mentions, ["c"]);
assert.deepEqual(res.body.results.map((r) => r.alias), ["c"]);
assert.deepEqual(runA.sends.map((s) => s.sessionId), [S3]);
assert.deepEqual(res.body.items.map((i) => i.to), [["c"]]);

// @alias
runA.sends.length = 0;
res = await post(runA, "/send", { text: "@member2 幫我睇" });
assert.deepEqual(res.body.results.map((r) => r.alias), ["member2"]);
assert.deepEqual(runA.sends.map((s) => s.sessionId), [S2]);

// @所有人 → 三位都送
runA.sends.length = 0;
res = await post(runA, "/send", { text: "@所有人 一齊睇" });
assert.deepEqual(res.body.mentions, ["all"]);
assert.equal(res.body.results.length, 3);
assert.deepEqual(new Set(runA.sends.map((s) => s.sessionId)), new Set([S1, S2, S3]));

// @使用者（冇 @ member）→ 只上房，唔送
runA.sends.length = 0;
res = await post(runA, "/send", { text: "@使用者 記住呢件事" });
assert.deepEqual(res.body.mentions, ["ruoyu"]);
assert.equal(runA.sends.length, 0);
assert.equal(res.body.ok, true);
assert.deepEqual(res.body.results, []);
assert.deepEqual(res.body.items.map((i) => i.to), [["ruoyu"]]);

// 回覆上房 + 轉述去其餘各位
runA.sends.length = 0;
res = await post(runA, "/send", { text: "講一句" });
runA.sends.length = 0;
runA.say(P[S1], "【群聊】\n我嘅回覆。\n\n【詳細】\n細節唔上房");
await sleep(10);
res = await get(runA, "/live", { after: "0" });
const last = res.body.items[res.body.items.length - 1];
assert.deepEqual([last.who, last.name, last.text], ["a", "阿甲", "我嘅回覆。"]);
await sleep(5);
assert.deepEqual(runA.sends.map((s) => s.sessionId), [S2, S3], "轉述去其餘兩位");
assert.ok(runA.sends.every((s) => s.text.startsWith("【房·轉述】阿甲 在群聊房說：")));

// room_say
const roomSay = runA.tools.find((t) => t.name === "room_say");
let toolRes = await roomSay.execute({ text: "  貼一句  ", context: { sessionId: S2, sessionPath: P[S2] } });
assert.equal(toolRes.isError, undefined);
assert.ok(toolRes.content[0].text.includes("第二本窗"));
toolRes = await roomSay.execute({ text: "用 who", who: "c", context: {} });
assert.ok(toolRes.content[0].text.includes("阿丙"));
toolRes = await roomSay.execute({ text: "認唔到", context: { sessionId: "sess_other" } });
assert.equal(toolRes.isError, true);
assert.ok(toolRes.content[0].text.includes("a、member2、c"));

// room_at
const roomAt = runA.tools.find((t) => t.name === "room_at");
toolRes = await roomAt.execute({ who: "阿甲", text: "同你講", context: { sessionId: S3 } });
assert.ok(toolRes.content[0].text.includes("@ 阿甲"));
toolRes = await roomAt.execute({ who: "all", text: "同大家講", context: { sessionId: S3 } });
assert.ok(toolRes.content[0].text.includes("@ 所有人"));
toolRes = await roomAt.execute({ who: "ruoyu", text: "同使用者講", context: { sessionId: S3 } });
assert.ok(toolRes.content[0].text.includes("@ 使用者"));
toolRes = await roomAt.execute({ who: "nobody", text: "x", context: { sessionId: S3 } });
assert.equal(toolRes.isError, true);

// ---------- Run B：完全冇設定 → 兩格「未設定」 ----------
const runB = makeRun({});
await entry.apply(runB.context);
res = await get(runB, "/live", { after: "0" });
assert.equal(res.body.room, "房", "冇設定房名 → 「房」");
assert.deepEqual(res.body.members.map((m) => [m.alias, m.name, m.configured]), [
  ["member1", "未設定", false],
  ["member2", "未設定", false],
]);
assert.deepEqual(res.body.waiting, {});
assert.ok(typeof res.body.diag.setup === "string" && res.body.diag.setup.includes("還沒設定"));
res = await post(runB, "/send", { text: "冇人應" });
assert.equal(res.status, 400);
assert.equal(res.body.ok, false);
assert.ok(res.body.error.includes("還沒設定"));

// ---------- Run C：順序送（delay）＋ round-robin ----------
process.env.GROUP_CHAT_SECOND_DELAY_MS = "60";
const runC = makeRun({
  configValues: {
    member1SessionId: S1, member1Name: "甲", member1Alias: "",
    member2SessionId: S2, member2Name: "乙", member2Alias: "",
    member3SessionId: S3, member3Name: "丙", member3Alias: "",
  },
});
await entry.apply(runC.context);
res = await get(runC, "/live", { after: "0" });
assert.deepEqual(res.body.members.map((m) => m.alias), ["member1", "member2", "member3"]);
res = await post(runC, "/send", { text: "慢慢講" });
assert.deepEqual(res.body.results.map((r) => r.alias), ["member1"]);
assert.deepEqual(res.body.delayed.names, ["乙", "丙"]);
assert.equal(res.body.delayed.aliases.length, 2);
assert.equal(runC.sends.length, 1);
await sleep(160);
assert.deepEqual(runC.sends.map((s) => s.sessionId), [S1, S2, S3]);
assert.ok(runC.sends[1].text.includes("房間補充：甲 尚未回覆"), "接力帶房間補充");
res = await get(runC, "/live", { after: "0" });
assert.equal(res.body.delayed, null);

// ---------- Run D：只填 1 個 member ----------
const runD = makeRun({ configValues: { member4SessionId: S4, member4Name: "", member4Alias: "solo" } });
await entry.apply(runD.context);
process.env.GROUP_CHAT_SECOND_DELAY_MS = "0";
res = await get(runD, "/live", { after: "0" });
assert.equal(res.body.room, "房", "房名留空 → 「房」");
assert.deepEqual(res.body.members.map((m) => [m.alias, m.slot, m.configured]), [["solo", 4, true]]);
res = await post(runD, "/send", { text: "一個人" });
assert.deepEqual(res.body.results.map((r) => r.alias), ["solo"]);
assert.equal(res.body.delayed, null);

console.log("ALL N-MEMBER CHECKS PASSED");
process.exit(0);
