// 上下文普查：把「这一步模型实际看到的视图」逐条归类、量 token。
// 网关写每步明细（turns.jsonl）与 ZCode 插件画 DNA 用的是同一份，
// 所以日志里的那一步和面板上画的那一步口径一致。
//
// 类别互斥，消息部分的合计 = 视图里每一条的 token 之和：
//   summary 摘要块 | user 用户文本 | assistant 助手文本 | reasoning 思考
//   toolCall 工具调用 | toolResult 工具结果 | folded 被 CCR 原地折叠的工具结果
//   meta 元工具（compress / decompress / search_context / acp_status）的调用与结果
//   nudge 提示 | other 其余（不透明块：图片等）
// 系统提示 system：anthropic / responses 的走入参 systemText；chat / gemini 的系统提示是消息，按 system 角色归入同一类。
// 请求上另算的还有 tools（工具声明）。
// 叠加量（不参与合计）：injected（文本里 <system-reminder> 注入段的 token）、metaTools（工具声明里元工具那部分）。
// token 都是估算（与内核计数同一把尺子）；上游实报的总量由网关另记，面板用它来校准。

import { countMessageTokens, numericRefOf, tokenKindOf } from "./switchman.acp.message.js";
import { TOOL_NAMES, baseToolName } from "./switchman.acp.tools.js";
import { estimateTokens, estimateValue } from "./switchman.tokens.js";
import { isStub } from "./switchman.stub.js";

export const CENSUS_CATEGORIES = ["system", "tools", "summary", "user", "assistant", "reasoning", "toolCall", "toolResult", "folded", "meta", "nudge", "other"];
export const CENSUS_OVERLAYS = ["injected", "metaTools"];

const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";

/** 这条工具调用 / 结果是不是元工具（compress 那四个）的：按 __ 后面的基础名认 */
export function isMetaToolName(name) {
  return typeof name === "string" && name !== "" && TOOL_NAMES.indexOf(baseToolName(name)) >= 0;
}

/** 数字串转整数（容忍千分位逗号）；一个数字都没有返回 null */
function readInt(s) {
  let n = 0;
  let any = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      n = n * 10 + (c - 48);
      any = true;
    } else if (c !== 44) break;
  }
  return any ? n : null;
}

/** 一条工具声明里的工具名：四种协议的声明形状各不相同（anthropic / responses 的 name，chat 的 function.name，gemini 的 functionDeclarations） */
function toolNamesOf(t) {
  if (!t || typeof t !== "object") return [];
  if (typeof t.name === "string") return [t.name];
  if (t.function && typeof t.function.name === "string") return [t.function.name];
  if (Array.isArray(t.functionDeclarations)) {
    const out = [];
    for (const d of t.functionDeclarations) if (d && typeof d.name === "string") out.push(d.name);
    return out;
  }
  return [];
}

/**
 * 桩首行里记的事实：是什么、原文多少 token、多少行、原文归档在哪（ref = 归档哈希）。
 * 首行形如 `[<STUB_MARK> · tool result Bash · ~6,438 tok · 156 lines · ref ab12 · cmd: …]`；不是桩返回 null。
 */
export function stubInfoOf(text) {
  if (!isStub(text)) return null;
  const nl = text.indexOf("\n");
  // 首行是一对中括号包住的：去掉结尾的 "]" 再按 " · " 切
  let head = nl < 0 ? text : text.slice(0, nl);
  head = head.trimEnd();
  if (head.endsWith("]")) head = head.slice(0, -1);
  const parts = head.split(" · ");
  const info = { what: parts.length > 1 ? parts[1] : "", orig: null, lines: null, ref: null };
  for (let i = 2; i < parts.length; i++) {
    const p = parts[i];
    if (p.charCodeAt(0) === 126) info.orig = readInt(p.slice(1)); // "~6,438 tok"
    else if (p.slice(-6) === " lines") info.lines = readInt(p.slice(0, -6));
    else if (p.slice(0, 4) === "ref ") info.ref = p.slice(4).trim();
  }
  return info;
}

/** 文本里 <system-reminder>…</system-reminder> 注入段的 token（宿主塞进来的提醒、钩子输出） */
export function injectedTokensOf(text, kind) {
  if (typeof text !== "string" || text.indexOf(REMINDER_OPEN) < 0) return 0;
  let t = 0;
  let from = 0;
  for (;;) {
    const a = text.indexOf(REMINDER_OPEN, from);
    if (a < 0) break;
    const b = text.indexOf(REMINDER_CLOSE, a);
    // 没闭合的 reminder：量到文本末尾
    if (b < 0) {
      t += estimateTokens(text.slice(a), kind);
      break;
    }
    t += estimateTokens(text.slice(a, b + REMINDER_CLOSE.length), kind);
    from = b + REMINDER_CLOSE.length;
  }
  return t;
}

/**
 * 普查一步的视图。input:
 *   view        processTurn 输出的视图（模型阅读顺序）
 *   state       会话状态（查 ref 与块）；可省略
 *   systemText  系统提示全文（含网关追加的说明）
 *   tools       请求声明的工具数组
 *   nudgeText   这一步注入的 nudge 全文（没有就不传）
 * 返回 { totals, counts, overlays, items, total, messageTokens }
 *   totals / counts  每个类别一项（token 数 / 条数）
 *   overlays         { injected, metaTools }
 *   items            与 view 等长等序，每条 { cat, ref, id, role, kind, tokens, inj?, orig?, what?, arc?, tool?, to?, blockId?, tier?, n? }
 *                    ref 是 ACP 的 m-ref（没有就是 null）；arc 是被折叠结果原文的归档 ref
 *   total            system + tools + 全部条目；messageTokens = total − system − tools
 */
export function censusOf(input) {
  const opts = input || {};
  const view = Array.isArray(opts.view) ? opts.view : [];
  const state = opts.state && typeof opts.state === "object" ? opts.state : null;
  const totals = {};
  const counts = {};
  for (let i = 0; i < CENSUS_CATEGORIES.length; i++) {
    totals[CENSUS_CATEGORIES[i]] = 0;
    counts[CENSUS_CATEGORIES[i]] = 0;
  }
  const overlays = { injected: 0, metaTools: 0 };
  const items = [];
  const blocks = new Map();
  if (state && Array.isArray(state.blocks)) for (const b of state.blocks) if (b && b.blockId) blocks.set(b.blockId, b);
  // 元工具调用的 toolCallId：结果消息不一定带工具名，要靠它认
  const metaCalls = new Set();

  for (let i = 0; i < view.length; i++) {
    const m = view[i];
    if (!m || typeof m !== "object") continue;
    const item = { cat: "other", ref: null, id: m.id, role: m.role, kind: m.contentType || "text", tokens: 0 };
    let text = typeof m.text === "string" ? m.text : "";

    if (m.synthetic === "summary") {
      const b = blocks.get(m.blockId);
      item.cat = "summary";
      item.tokens = countMessageTokens(m);
      item.blockId = m.blockId;
      if (b) {
        item.ref = b.startRef;
        item.to = b.endRef;
        item.tier = b.tier;
        item.orig = b.compressedTokens;
        item.n = Array.isArray(b.effectiveMessageIds) ? b.effectiveMessageIds.length : 0;
      }
    } else if (m.synthetic === "nudge") {
      item.cat = "nudge";
      item.tokens = typeof opts.nudgeText === "string" ? estimateTokens(opts.nudgeText, "text") : 0;
    } else if (m.role === "system") {
      // chat / gemini 协议的系统提示在消息里：同样记到 system，四种协议的时间线才可比
      item.cat = "system";
      item.tokens = countMessageTokens(m);
    } else if (m.contentType === "opaque") {
      item.cat = "other";
      item.tokens = countMessageTokens(m);
    } else if (m.contentType === "tool-call") {
      // 调用的 token 量的是发出去的参数：已换成短指针的 compress 调用量指针，不量原摘要
      const sent = m.inputOverride !== undefined ? JSON.stringify(m.inputOverride) : text;
      item.tokens = estimateTokens(sent, "text");
      item.tool = m.toolName;
      item.ref = state ? numericRefOf(state, m) : null;
      item.cat = isMetaToolName(m.toolName) ? "meta" : "toolCall";
      if (item.cat === "meta" && m.toolCallId) metaCalls.add(m.toolCallId);
    } else if (m.contentType === "tool-result") {
      item.tokens = countMessageTokens(m);
      item.tool = m.toolName;
      item.ref = state ? numericRefOf(state, m) : null;
      const info = stubInfoOf(text);
      if (isMetaToolName(m.toolName) || (m.toolCallId && metaCalls.has(m.toolCallId))) item.cat = "meta";
      else if (info) {
        item.cat = "folded";
        item.orig = info.orig;
        item.what = info.what;
        item.arc = info.ref; // 原文归档的哈希 ref：面板按它找回全文
      } else item.cat = "toolResult";
    } else if (m.contentType === "reasoning") {
      item.cat = "reasoning";
      item.tokens = countMessageTokens(m);
      item.ref = state ? numericRefOf(state, m) : null;
    } else if (m.role === "assistant") {
      item.cat = "assistant";
      item.tokens = countMessageTokens(m);
      item.ref = state ? numericRefOf(state, m) : null;
    } else if (m.role === "user") {
      item.cat = "user";
      item.tokens = countMessageTokens(m);
      item.ref = state ? numericRefOf(state, m) : null;
    } else {
      item.cat = "other";
      item.tokens = countMessageTokens(m);
    }

    // 注入段单独记一笔：它是文本的一部分，token 已计入所在条目，这里只是量出「其中有多少是宿主塞的」
    if (item.cat === "user" || item.cat === "assistant" || item.cat === "toolResult" || item.cat === "folded") {
      const inj = injectedTokensOf(text, tokenKindOf(m));
      if (inj > 0) {
        item.inj = inj;
        overlays.injected += inj;
      }
    }
    totals[item.cat] += item.tokens;
    counts[item.cat]++;
    items.push(item);
  }

  // 请求级系统提示（anthropic / responses 不在消息里，由调用方整段传入；chat / gemini 的已在上面按消息计入）
  if (typeof opts.systemText === "string") totals.system += estimateTokens(opts.systemText, "text");
  const tools = Array.isArray(opts.tools) ? opts.tools : [];
  totals.tools = Math.round(estimateValue(tools, "tool"));
  const metaTools = tools.filter((t) => toolNamesOf(t).some(isMetaToolName));
  overlays.metaTools = metaTools.length === tools.length ? totals.tools : Math.round(estimateValue(metaTools, "tool"));

  let total = totals.system + totals.tools;
  for (let i = 0; i < CENSUS_CATEGORIES.length; i++) total += i >= 2 ? totals[CENSUS_CATEGORIES[i]] : 0;
  return { totals, counts, overlays, items, total, messageTokens: total - totals.system - totals.tools };
}
