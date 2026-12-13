// 四协议写回结果的结构校验：折叠只能让请求变小，不能把它改坏。
//
// 每个协议的上游各有硬性要求，这里按最严格的那一档检查，返回问题清单（空数组 = 合法）：
//   anthropic  tool_result 必须紧跟在发出对应 tool_use 的 assistant 消息里；消息非空；角色交替
//   chat       role: "tool" 的每一条都必须紧跟在发起它的 assistant 消息之后；tool_calls 全部有结果；消息非空
//   responses  每个 function_call 都有同 call_id 的 function_call_output，反之亦然；条目不混入别的字段
//   gemini     functionCall 都有 functionResponse；parts 非空；纯文本不排在 functionResponse 之后；角色交替
// 用法是对比「写回后」与「写回前」（assertStillValid）：客户端自己发来的形态里原本就有的问题
// ——比如相邻的两条 user、还没有结果的 tool_use——不算到写回头上。
import assert from "node:assert/strict";

/** 多重集差：a 里去掉 b 能抵消的项 */
function minus(a, b) {
  const left = a.slice().sort();
  for (const x of b) {
    const i = left.indexOf(x);
    if (i >= 0) left.splice(i, 1);
  }
  return left;
}

/** 相邻两条消息角色相同（按角色对列出） */
function sameRole(roles) {
  const out = [];
  for (let i = 1; i < roles.length; i++) if (roles[i] !== undefined && roles[i] === roles[i - 1]) out.push("相邻同角色: " + roles[i] + "," + roles[i - 1]);
  return out;
}

const blocksOf = (m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);

function anthropic(out) {
  const p = [];
  const msgs = (Array.isArray(out.messages) ? out.messages : []).filter(Boolean);
  p.push(...sameRole(msgs.map((m) => m.role)));
  let pending = new Set();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const blocks = blocksOf(m);
    if (blocks.length === 0 || (typeof m.content === "string" && m.content === "")) p.push("空消息");
    if (m.role !== "assistant") {
      for (const b of blocks) {
        if (!b || b.type !== "tool_result") continue;
        if (!pending.has(b.tool_use_id)) p.push("tool_result 没有紧跟它的 tool_use: " + b.tool_use_id);
        pending.delete(b.tool_use_id);
      }
      for (const id of pending) p.push("tool_use 没有结果: " + id);
    }
    pending = new Set();
    if (m.role === "assistant") for (const b of blocks) if (b && b.type === "tool_use") pending.add(b.id);
  }
  for (const id of pending) p.push("tool_use 没有结果: " + id);
  return p;
}

function chat(out) {
  const p = [];
  const msgs = (Array.isArray(out.messages) ? out.messages : []).filter(Boolean);
  p.push(...sameRole(msgs.map((m) => (m.role === "tool" || m.role === "system" || m.role === "developer" ? undefined : m.role))));
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (Array.isArray(m.content) && m.content.length === 0) p.push("空消息");
    if (m.role === "tool") {
      // 往前找到最近的一条非 tool 消息：必须是发起了这个调用的 assistant
      let k = i - 1;
      while (k >= 0 && msgs[k].role === "tool") k--;
      const owner = k >= 0 ? msgs[k] : null;
      const own = owner && owner.role === "assistant" && Array.isArray(owner.tool_calls) && owner.tool_calls.some((tc) => tc.id === m.tool_call_id);
      if (!own) p.push("tool 消息没有紧跟它的 tool_calls: " + m.tool_call_id);
    }
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      // 这条 assistant 之后连续的 tool 消息必须覆盖它的全部调用
      let k = i + 1;
      const seen = new Set();
      while (k < msgs.length && msgs[k].role === "tool") {
        seen.add(msgs[k].tool_call_id);
        k++;
      }
      for (const tc of m.tool_calls) if (!seen.has(tc.id)) p.push("tool_call 没有结果: " + tc.id);
    }
  }
  return p;
}

const isCallItem = (it) => it && (it.type === "function_call" || it.type === "custom_tool_call");
const isOutputItem = (it) => it && (it.type === "function_call_output" || it.type === "custom_tool_call_output");

function responses(out) {
  const p = [];
  const items = Array.isArray(out.input) ? out.input : [];
  const open = new Map(); // call_id → 未配对的个数
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    if (isCallItem(it)) {
      if (it.output !== undefined) p.push("function_call 混入了 output 字段: " + it.call_id);
      open.set(it.call_id, (open.get(it.call_id) || 0) + 1);
    } else if (isOutputItem(it)) {
      if ((open.get(it.call_id) || 0) <= 0) p.push("function_call_output 没有对应的 function_call: " + it.call_id);
      else open.set(it.call_id, open.get(it.call_id) - 1);
      if (typeof it.output !== "string" && !Array.isArray(it.output)) p.push("function_call_output 缺 output: " + it.call_id);
    } else if (it.type === "message") {
      if ((Array.isArray(it.content) && it.content.length === 0) || (typeof it.content === "string" && it.content === "")) p.push("空 message");
    }
  }
  for (const [id, n] of open) if (n > 0) p.push("function_call 没有输出: " + id);
  return p;
}

const callPart = (part) => part && (part.functionCall !== undefined ? part.functionCall : part.function_call);
const responsePart = (part) => part && (part.functionResponse !== undefined ? part.functionResponse : part.function_response);
const callKey = (x) => (typeof x.id === "string" ? x.id : "name:" + (typeof x.name === "string" ? x.name : ""));

function gemini(out) {
  const p = [];
  const contents = (Array.isArray(out.contents) ? out.contents : []).filter(Boolean);
  p.push(...sameRole(contents.map((c) => (c.role === "model" ? "assistant" : "user"))));
  // 目标是 Claude 家族时后端反过来要求工具结果在前（bili #5390），不检查文本位置
  const claude = typeof out.model === "string" && /claude/i.test(out.model);
  const open = new Map();
  for (const c of contents) {
    const parts = Array.isArray(c.parts) ? c.parts : [];
    if (parts.length === 0) p.push("空 content");
    const role = c.role === "model" ? "assistant" : "user";
    for (const part of parts) {
      const fc = callPart(part);
      if (fc) {
        if (role === "model") open.set(callKey(fc), (open.get(callKey(fc)) || 0) + 1);
        continue;
      }
      const fr = responsePart(part);
      if (!fr) continue;
      const k = callKey(fr);
      if ((open.get(k) || 0) <= 0) p.push("functionResponse 没有对应的 functionCall: " + k);
      else open.set(k, open.get(k) - 1);
    }
    if (!claude) {
      const first = parts.findIndex((x) => responsePart(x) !== undefined);
      if (first >= 0) {
      for (let i = first + 1; i < parts.length; i++) {
        const x = parts[i];
        // 可移动的纯文本：不带签名、不是 thought 的文本
        if (x && typeof x.text === "string" && x.thought !== true && x.thoughtSignature === undefined) p.push("纯文本排在 functionResponse 之后");
      }
    }
    }
  }
  for (const [k, n] of open) if (n > 0) p.push("functionCall 没有 functionResponse: " + k);
  return p;
}

const CHECKS = { anthropic, chat, responses, gemini };

/** 这个请求体在协议上的结构问题清单 */
export function structureProblems(body, protocol) {
  return CHECKS[protocol](body);
}

/** 写回之后不得引入请求里原本没有的结构问题 */
export function assertStillValid(out, protocol, input, note) {
  const extra = minus(structureProblems(out, protocol), structureProblems(input, protocol));
  assert.deepEqual(extra, [], (note ? note + "：" : "") + "写回后的请求体结构必须仍然合法");
}
