// 折叠内核：纯函数，不碰 I/O。输入一次协议扫描的结果和配置，输出「折哪些、折成什么」。
// 同步中间件与 Bun 钩子调用的是同一个函数，所以钩子归档的原文恰好就是中间件要替换掉的那几段。
//
// 核心策略（取自 bili 的 acp-kernel，并针对「网关里没有跨请求状态」这一点重新表述）：
//
//   1. 原地折叠：不删消息、不并消息，只把单元的内容换成桩。消息条数、块数、顺序全部不变，
//      所以 tool_use / tool_result 的配对、角色交替、首条 user 规则天然成立，
//      也不需要 bili 那套 turn-integrity 回退。
//   2. 只看前缀：一个单元折不折，只取决于它之前的内容（累计可见量）和它自己。
//      客户端每轮都重发完整历史，于是同一单元每轮得到同一个决定——桩的字节稳定，前缀缓存能命中；
//      历史变长时已折的不会展开（单调），新折的总发生在新鲜区边界附近，缓存损失只有那一小段。
//   3. 三道闸，从松到紧：
//        huge     工具结果超过 hugeToolTokens：离开新鲜区就折（对应 bili 的 CCR「到达即存」）
//        budget   前缀可见量超过预算后，达到 minFoldTokens 的工具结果才开始折
//        emergency 可见量仍压到 emergencyRatio 以上时，从最旧起折更多种类的单元，直到降到目标
//   4. 新鲜区：结尾至少 keepRecentMessages 条、且累计 keepRecentTokens 以内的内容不动，
//      新鲜区里的工具结果所配对的那次调用也一并留下。用户消息与 system 永不在常规规则里折。
//   5. 折了必须更省：桩的 token 超过原文一半的单元不折（否则「折叠」反而把上下文撑大）。

import { contextWindowFor } from "./switchman.options.js";
import { hash64 } from "./switchman.hash.js";
import { renderStub, archivePathFor } from "./switchman.stub.js";

/** 新鲜区从哪一行开始（该行及之后的都不折） */
function freshZoneStart(scan, o) {
  const rows = scan.rows;
  const rt = scan.rowTokens;
  const units = scan.units;
  let from = rows;
  let acc = 0;
  for (let r = rows - 1; r >= 0; r--) {
    from = r;
    acc += rt[r];
    if (rows - r >= o.keepRecentMessages && acc > o.keepRecentTokens) break;
  }
  // 配对扩展：新鲜区里的工具结果，它配对的那次调用也留下。
  // units 按行升序，而 from 只会变小，所以从后往前一趟就能走到不动点。
  for (let i = units.length - 1; i >= 0; i--) {
    const u = units[i];
    if (u.kind !== "tool") continue;
    if (u.row < from) break;
    if (u.callRow >= 0 && u.callRow < from) from = u.callRow;
  }
  return from;
}

/** 紧急安全阀里哪些单元可以动 */
function emergencyEligible(u, o) {
  if (u.role === "system") return false;
  if (u.kind === "tool") return u.tokens >= o.emergencyMinToolTokens;
  if (u.kind === "args") return o.foldToolArgs !== "never" && u.tokens >= o.foldArgsTokens;
  if (u.kind === "text") {
    return u.role === "assistant"
      ? u.tokens >= o.emergencyTextTokens
      : u.role === "user" && u.tokens > o.userFoldTokens;
  }
  return false;
}

function describe(u) {
  if (u.kind === "tool") return u.tool ? "tool result " + u.tool : "tool result";
  if (u.kind === "args") return u.tool ? "tool call " + u.tool + " args" : "tool call args";
  return u.role === "assistant" ? "assistant message" : u.role === "user" ? "user message" : "message";
}

/** 给单元算出 ref 并渲染桩 */
function renderItem(u, reason, o) {
  const ref = hash64(u.text);
  const parts = {
    what: describe(u),
    cmd: u.cmd,
    tokens: u.tokens,
    ref,
    text: u.text,
    archive: o.archive ? archivePathFor(o.archiveDir, ref) : null,
  };
  // 工具调用的参数（如 Write 的 content）是模型自己写出来的文件内容：桩里不保留任何正文行，
  // 只留一行标记。保留首尾几行的话，桩看上去就像一个「中段被省略的合法文件」，
  // 模型下次写类似文件时会照着把中段省掉。
  const preview = u.kind === "args" ? 0 : o.stubHeadLines;
  const tailShown = u.kind === "args" ? 0 : o.stubTailLines;
  let stub = renderStub(Object.assign(parts, { head: preview, tail: tailShown, maxChars: o.stubLineChars }));
  // 原文不算大时，完整的首尾预览显得太贵：缩成「一行头、一行尾」再试一次，让中小结果也折得动
  if (stub.tokens * o.tokenScale * 2 > u.tokens && (preview > 1 || tailShown > 1 || o.stubLineChars > 80)) {
    const slim = renderStub(Object.assign(parts, { head: preview > 0 ? 1 : 0, tail: tailShown > 0 ? 1 : 0, maxChars: 80 }));
    if (slim.tokens < stub.tokens) stub = slim;
  }
  return {
    unit: u,
    index: -1,
    ref,
    stub: stub.text,
    // 与单元同一把尺子（tokenScale）
    stubTokens: Math.round(stub.tokens * o.tokenScale),
    reason,
  };
}

/**
 * 算出折叠计划。
 * scan 是协议适配器的输出，maxOutput 是请求声明的输出上限（没有为 0）。
 * 返回 { applied, window, budget, emergency, target, protectFrom, raw, after, … }。
 */
export function planFold(scan, o, model, maxOutput) {
  const units = scan.units;
  const rows = scan.rows;
  const rowTokens = scan.rowTokens;
  // tokenScale：所有估算值整体缩放（阈值本身不缩放），供别的 tokenizer 校准
  const scale = o.tokenScale;
  let fixed = Math.round(scan.fixedTokens * scale);
  for (let i = 0; i < units.length; i++) units[i].tokens = Math.round(units[i].tokens * scale);
  for (let r = 0; r < rows; r++) rowTokens[r] = Math.round(rowTokens[r] * scale);

  // 窗口与三档阈值。输入真正能用的是「窗口 − 输出预留」：
  //   - 请求写了 max tokens：至少按它算（夹在窗口的 5%–50%）；
  //   - 但不低于窗口的固定比例。像 ZCode 这类客户端每轮按「窗口 − 上一轮实际输入」重算 max tokens，
  //     直接照搬会让阈值每轮抖动，折叠集合忽大忽小，前缀缓存反复作废；有了下限，阈值只在
  //     max tokens 超过这个比例时才跟着变，而且只会单调收紧。
  const window = contextWindowFor(model, o);
  let reserve = window * o.outputReserveRatio;
  if (maxOutput > 0) {
    const m = maxOutput < window * 0.05 ? window * 0.05 : maxOutput > window * 0.5 ? window * 0.5 : maxOutput;
    if (m > reserve) reserve = m;
  }
  const usable = window - reserve;
  const budget = Math.floor(Math.min(window * o.budgetRatio, usable * 0.85));
  const emergency = Math.floor(Math.min(window * o.emergencyRatio, usable * 0.97));
  const target = Math.floor(Math.min(window * o.emergencyTargetRatio, usable * 0.8));

  const protectFrom = freshZoneStart(scan, o);
  const applied = [];
  const folded = new Array(units.length);
  const argsAlways = o.foldToolArgs === "always";
  let raw = fixed;
  let v = fixed;

  // 第一遍：huge 与 budget。按行推进，先把该行里不可折的部分计入，再依次看行内单元。
  let ui = 0;
  for (let r = 0; r < rows; r++) {
    raw += rowTokens[r];
    let rowUnitTokens = 0;
    const first = ui;
    while (ui < units.length && units[ui].row === r) {
      rowUnitTokens += units[ui].tokens;
      ui++;
    }
    v += rowTokens[r] - rowUnitTokens;
    for (let k = first; k < ui; k++) {
      const u = units[k];
      let reason = null;
      if (r < protectFrom) {
        // 工具结果，以及 foldToolArgs=always 时的调用参数（两者同等对待）
        if (u.kind === "tool" || (argsAlways && u.kind === "args")) {
          if (u.tokens >= o.hugeToolTokens) reason = "huge";
          else if (u.tokens >= o.minFoldTokens && v + u.tokens > budget) reason = "budget";
        }
      }
      if (reason !== null) {
        const item = renderItem(u, reason, o);
        // 折了必须明显更省，否则不如不动
        if (item.stubTokens * 2 <= u.tokens) {
          item.index = k;
          applied.push(item);
          folded[k] = true;
          v += item.stubTokens;
          continue;
        }
      }
      v += u.tokens;
    }
  }

  // 第二遍：紧急安全阀。可见量（含新鲜区）仍压不到 emergency 以下时，折更多种类的单元直到降到 target。
  // 从新往旧折：改动尽量落在靠近结尾的地方，已缓存的前缀少作废；trigger 与 target 之间的带宽
  // 就是下次触发前可增长的余量。历史变长后只会继续往更旧的折，已折的不会复原。
  let after = v;
  if (after > emergency) {
    for (let k = units.length - 1; k >= 0 && after > target; k--) {
      const u = units[k];
      if (folded[k] || u.row >= protectFrom || !emergencyEligible(u, o)) continue;
      const item = renderItem(u, "emergency", o);
      if (item.stubTokens * 2 <= u.tokens) {
        item.index = k;
        applied.push(item);
        folded[k] = true;
        after -= u.tokens - item.stubTokens;
      }
    }
  }

  const counts = { huge: 0, budget: 0, emergency: 0 };
  for (let i = 0; i < applied.length; i++) counts[applied[i].reason]++;

  return {
    applied,
    window,
    budget,
    emergency,
    target,
    protectFrom,
    rows,
    freshRows: rows - protectFrom,
    unitCount: units.length,
    raw,
    after,
    saved: raw - after,
    counts,
  };
}

/** 把计划写回请求体。任何一步出错就整体撤销——绝不把改了一半的请求发出去。 */
export function applyPlan(plan) {
  const undo = [];
  const applied = plan.applied;
  try {
    for (let i = 0; i < applied.length; i++) undo.push(applied[i].unit.set(applied[i].stub));
  } catch (e) {
    for (let i = undo.length - 1; i >= 0; i--) {
      try {
        undo[i]();
      } catch (ignored) {
        // 撤销失败也只是让这个请求走 magpie 的 fail-open
      }
    }
    throw e;
  }
}
