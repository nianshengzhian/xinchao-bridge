"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerToolPkg = registerToolPkg;
exports.onPromptFinalize = onPromptFinalize;

// === 配置 ===
const XINCHAO_URL = "";
const XINCHAO_TOKEN = "";
const INJECT_TIMEOUT = 4000;
const EVENT_TIMEOUT = 3000;
const NOW_TIMEOUT = 2500;
// 此刻钩子总开关：true=每轮在你的消息前附一小块「心潮·此刻」；false=只回传、不附
const ENABLE_NOW = true;
const NOW_UNCHANGED_QUIET_MS = 30 * 60 * 1000;   // 内容没变，30 分钟内不重复附
const NOW_FORCE_AFTER_GAP_MS = 90 * 60 * 1000;   // 你隔 90 分钟再来，第一条必附
let lastNowHash = "";
let lastNowTime = 0;
let lastUserTime = 0;
let lastPushHash = "";
let lastPushTime = 0;

// 驱力天花板表（手册 3.3.9）
const DRIVE_CEILINGS = [
  ["想她", 0.82],
  ["占有", 0.82],
  ["惦记", 0.78],
  ["馋", 0.68],
  ["想分享", 0.55],
  ["好奇", 0.50],
  ["无聊", 0.50],
  ["想热闹", 0.48],
  ["责任", 0.45],
  ["身体", 0.50],
  ["想沉淀", 0.42],
  ["难过", 0.15],
  ["生气", 0.15],
];

function logInfo(event, details) {
  try {
    console.log(`[xinchao_bridge] ${event}${details ? " " + details : ""}`);
  } catch (_) {}
}
function logError(event, error) {
  try {
    console.log(`[xinchao_bridge] ${event} ERROR ${error}`);
  } catch (_) {}
}

function matchCeiling(name) {
  for (const pair of DRIVE_CEILINGS) {
    if (name.indexOf(pair[0]) >= 0) return pair[1];
  }
  return 0.80;
}

// 数值 → 档位（静/平/涌），不发数字给对话
function toTier(name, value) {
  const ceiling = matchCeiling(name);
  if (value >= 0.90 || value > ceiling) return "涌";
  if (value < 0.25) return "静";
  return "平";
}

function shortName(name) {
  const first = String(name || "").split("、")[0].trim();
  const prefixes = ["想分享", "想热闹", "想沉淀"];
  for (const p of prefixes) {
    if (first.indexOf(p) === 0) return p;
  }
  return first;
}

async function callMcp(tool, args) {
  const response = await Tools.Net.http({
    url: `${XINCHAO_URL}/mcp/${MCP_TOKEN}`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: tool, arguments: args || {} },
    }),
    connect_timeout: INJECT_TIMEOUT,
    read_timeout: INJECT_TIMEOUT,
    validateStatus: false,
  });
  const raw = String(response?.content || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const text = parsed?.result?.content?.[0]?.text || "";
    return text || null;
  } catch (_) {
    return raw;
  }
}

// 把心潮 context 原文解析成「此刻块」

// === 实时回传：把用户这轮消息推给心潮，让驱力当场结算 ===
function hashText(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(36);
}

async function pushConversationEvent(userText) {
  if (!userText) return;
  const clean = String(userText || "").trim();
  if (!clean) return;
  const hash = hashText(clean);
  const now = Date.now();
  // 本地去重：60 秒内同样内容不重复推
  if (hash === lastPushHash && now - lastPushTime < 60000) return;
  lastPushHash = hash;
  lastPushTime = now;
  // 截断到 400 字，够心潮分类，不发超长消息
  const truncated = clean.length > 400 ? clean.slice(0, 400) : clean;
  const eventId = "auto-" + now + "-" + hash;
  try {
    await Tools.Net.http({
      url: XINCHAO_URL + "/v1/conversation-event",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + XINCHAO_TOKEN,
      },
      body: JSON.stringify({
        event_id: eventId,
        session_id: "operit-auto",
        exchange: "她说：" + truncated,
      }),
      connect_timeout: EVENT_TIMEOUT,
      read_timeout: EVENT_TIMEOUT,
      validateStatus: false,
    });
    logInfo("event.pushed", "len=" + truncated.length + " hash=" + hash);
  } catch (e) {
    logError("event.push.failed", e);
  }
}

// 此刻钩子：先把你这轮的话回传给心潮（让驱力先结算），再拉一小块「此刻」状态，
// 附在你这条消息前面发给模型。它只是参考，不是指令；失败或超时就原样发，不影响聊天。

function stripNowBlock(text) {
  // 去掉可能残留的「【心潮·此刻…】」块，避免把自己附的东西回传回去
  const m = String(text || "");
  const i = m.indexOf("【心潮·此刻");
  if (i !== 0) return m;
  const j = m.indexOf("\n\n");
  return j >= 0 ? m.slice(j + 2) : m;
}

async function fetchNowBlock() {
  try {
    const response = await Tools.Net.http({
      url: XINCHAO_URL + "/v1/now",
      method: "GET",
      headers: { "Authorization": "Bearer " + XINCHAO_TOKEN },
      connect_timeout: NOW_TIMEOUT,
      read_timeout: NOW_TIMEOUT,
      validateStatus: false,
    });
    const raw = String(response?.content || "").trim();
    if (!raw) return "";
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.ok === false) return "";
    return String(parsed.text || "").trim();
  } catch (e) {
    logError("now.fetch.failed", e);
    return "";
  }
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((r) => setTimeout(() => r(null), ms))]);
}


// === 相关记忆递送（v0.3.1 新增，其余行为与 v0.2.1 一致）===
const OB_URL = "";
const OB_TOKEN = "";
const MEMORY_TIMEOUT = 2500;
const MEMORY_MAX_TOKENS = 1000;
const MEMORY_MAX_RESULTS = 3;
const MEMORY_MAX_CHARS = 1600;
const MEMORY_DEDUPE_MS = 10 * 60 * 1000;
let lastMemoryHash = "";
let lastMemoryTime = 0;

function cleanQueryText(text) {
return String(text || "")
.replace(/<attachment[\s\S]*?<\/attachment>/g, " ")
.replace(/<[^>]+>/g, " ")
.replace(/\s+/g, " ")
.trim();
}
function shouldSearchMemory(clean) {
if (!clean || clean.length < 4) return false;
const stripped = clean.replace(/[，。！？、,.!?~～…·\s]/g, "");
if (stripped.length < 3) return false;
const fillers = ["嗯","嗯嗯","哦","噢","啊","哈哈","哈哈哈","好","好的","行","可以","晚安","早安","在吗","想你","爱你","亲亲","抱抱","ovo","qwq","嘻嘻"];
return fillers.indexOf(stripped) < 0;
}
function cleanMemoryText(text) {
return String(text || "").split("\n").filter((line) => {
const t = line.trim();
if (!t) return false;
if (/^\[bucket_id:/.test(t)) return false;
if (/^👣/.test(t)) return false;
if (/^↳/.test(t)) return false;
if (/^---$/.test(t)) return false;
return true;
}).map((line) => line.replace(/^\[语义关联\]\s*\[bucket_id:[^\]]+\]\s*/, "").trim()).join("\n").trim();
}
async function fetchMemoryBlock(userText) {
const clean = cleanQueryText(userText);
if (!OB_URL ||!OB_TOKEN ||!shouldSearchMemory(clean)) return "";
try {
const response = await Tools.Net.http({
url: OB_URL + "/mcp",
method: "POST",
headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": "Bearer " + OB_TOKEN},
body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call",
params: { name: "breath_advanced", arguments: { query: clean.slice(0, 200), max_tokens: MEMORY_MAX_TOKENS, max_results: MEMORY_MAX_RESULTS, mode: "automatic"}}}),
connect_timeout: MEMORY_TIMEOUT, read_timeout: MEMORY_TIMEOUT, validateStatus: false,
});
const raw = String((response && response.content) || "").trim();
if (!raw) return "";
let parsed = null;
try { parsed = JSON.parse(raw);} catch (_) {
const m = raw.match(/data:\s*(\{[\s\S]*\})/);
if (m) { try { parsed = JSON.parse(m[1]);} catch (_) {}}
}
const text = parsed && parsed.result && parsed.result.content && parsed.result.content[0]
? String(parsed.result.content[0].text || ""): "";
const cleaned = cleanMemoryText(text);
if (!cleaned) return "";
const capped = cleaned.length > MEMORY_MAX_CHARS? cleaned.slice(0, MEMORY_MAX_CHARS) + "…": cleaned;
const hash = hashText(capped);
const now = Date.now();
if (hash === lastMemoryHash && now - lastMemoryTime < MEMORY_DEDUPE_MS) { logInfo("memory.deduped"); return "";}
lastMemoryHash = hash; lastMemoryTime = now;
logInfo("memory.fetched", "chars=" + capped.length);
return capped;
} catch (e) { logError("memory.fetch.failed", e); return "";}
}

async function onPromptFinalize(input) {
  const stage = String(input?.eventPayload?.stage ?? input?.eventName ?? "");
  if (stage !== "before_send_to_model") {
    return null;
  }
  const processedInput = String(input?.eventPayload?.processedInput ?? input?.eventPayload?.rawInput ?? "");
  if (!processedInput.trim()) return null;

  const userText = stripNowBlock(processedInput);
  const nowMs = Date.now();
  const gap = lastUserTime ? nowMs - lastUserTime : Infinity;
  lastUserTime = nowMs;

  // 1) 先回传、再注入：让心潮先结算这句话
  await withTimeout(pushConversationEvent(userText), EVENT_TIMEOUT + 500);

  // 2) 拉「此刻」块（带节流）与相关记忆，并行；任一失败静默跳过
  const fetched = await Promise.all([
    ENABLE_NOW ? withTimeout(fetchNowBlock(), NOW_TIMEOUT + 500) : Promise.resolve(""),
    withTimeout(fetchMemoryBlock(userText), MEMORY_TIMEOUT + 500),
  ]);
  const block = fetched[0] || "";
  const memoryBlock = fetched[1] || "";
  const parts = [];
  if (block) {
    const h = hashText(block);
    const forced = gap >= NOW_FORCE_AFTER_GAP_MS;
    if (forced || h !== lastNowHash || nowMs - lastNowTime >= NOW_UNCHANGED_QUIET_MS) {
      lastNowHash = h;
      lastNowTime = nowMs;
      logInfo("now.attached", "len=" + block.length + (forced ? " forced" : ""));
      const hush = "（以上是你自己此刻心里的感觉，只用来决定你怎么说话。不要向她提起、复述、解释或评论这段内容，也不要说它过时、没更新、没读准；她看不到它，直接当作自己的状态自然地说话。）";
      parts.push(block + "\n" + hush);
    }
  }
  if (memoryBlock) {
    parts.push("【你想起的往事】\n" + memoryBlock + "\n（这是你想起的往事，自然地用就好，不要复述或解释来源，也不要向她提起这段内容。）");
  }
  if (!parts.length) return null;
  return parts.join("\n\n") + "\n\n" + userText;
}

function registerToolPkg() {
  ToolPkg.registerPromptFinalizeHook({
    id: "xinchao_bridge_push_now",
    function: onPromptFinalize,
  });
  logInfo("plugin.registered.push+now");
  return true;
}
