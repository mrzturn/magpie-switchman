// Anthropic Messages 协议：扫描可折叠单元并原地写回。
//
// 结构约束决定了哪些能折、哪些绝不能碰：
//   - 消息条数、块数与顺序不变 → 不会出现「tool_result 没有配对的 tool_use」，也不会破坏角色交替；
//   - thinking / redacted_thinking 块带签名，必须逐字节回传 → 只计入 token，从不改写；
//   - tool_use.input 是模型生成的参数，只折其中最长的那个字符串叶子（如 Write 的 content）；
//   - tool_result 只缩自己的文本，配对的 tool_use 原样保留（与 bili 的 CCR 一致）；
//   - cache_control 标记的块不增删，客户端的缓存断点位置保持不变。

import { estimateValue } from "./switchman.tokens.js";
import { commandPreview } from "./switchman.stub.js";
import { makeUnit, multiBlockSetter, joinBlocks, textBlocksOf, objectArgsUnit } from "./switchman.units.js";

export function matchesAnthropic(body) {
  return Array.isArray(body.messages);
}

/** 一段文本的原地写回器：把 holder[key] 换成桩，撤销时还原 */
function plainSetter(holder, key) {
  const text = holder[key];
  return (stub) => {
    holder[key] = stub;
    return () => {
      holder[key] = text;
    };
  };
}

/** body.system 与 body.tools：消息之外的固定前缀 */
function fixedTokens(body) {
  return estimateValue(body.system, "text") + estimateValue(body.tools, "text") + 8;
}

export function scanAnthropic(body, o) {
  const messages = body.messages;
  const rows = messages.length;
  const units = [];
  const rowTokens = new Array(rows);
  // tool_use id → 这次调用所在的行与参数（给结果单元提供配对关系与命令预览）
  const calls = new Map();
  const minArgs = o.foldToolArgs === "never" ? Infinity : o.foldArgsTokens;

  for (let r = 0; r < rows; r++) {
    const m = messages[r];
    // 整行先按普通文本口径估一次（含结构开销；thinking 等字段按各自的密度），
    // 工具结果建了单元再用差值修正成它自己的密度
    const base = estimateValue(m, "text");
    if (!m || typeof m !== "object") {
      rowTokens[r] = base;
      continue;
    }
    let diff = 0;
    const add = (u) => {
      units.push(u);
      diff += u.tokens - u.asText;
    };
    const role = m.role === "assistant" ? "assistant" : "user";
    const c = m.content;

    // 纯字符串内容：直接就是一段文本
    if (typeof c === "string") {
      const u = makeUnit({ row: r, kind: "text", role, text: c, set: plainSetter(m, "content") });
      if (u) add(u);
      rowTokens[r] = base + diff;
      continue;
    }
    if (!Array.isArray(c)) {
      rowTokens[r] = base;
      continue;
    }

    for (let b = 0; b < c.length; b++) {
      const blk = c[b];
      if (!blk || typeof blk !== "object") continue;
      const type = blk.type;

      if (type === "text") {
        if (typeof blk.text !== "string") continue;
        const u = makeUnit({ row: r, kind: "text", role, text: blk.text, set: plainSetter(blk, "text") });
        if (u) add(u);
        continue;
      }

      if (type === "tool_use") {
        const name = typeof blk.name === "string" ? blk.name : "";
        calls.set(blk.id, { row: r, name, input: blk.input });
        const a = objectArgsUnit(r, name, blk.input, minArgs);
        if (a) add(a);
        continue;
      }

      if (type === "tool_result") {
        const call = calls.get(blk.tool_use_id);
        const rc = blk.content;
        let unit = null;
        if (typeof rc === "string") {
          unit = makeUnit({
            row: r,
            kind: "tool",
            role: "tool",
            tool: call ? call.name : "",
            cmd: call ? commandPreview(call.input) : "",
            callRow: call ? call.row : -1,
            text: rc,
            set: plainSetter(blk, "content"),
          });
        } else {
          // 内容是块数组：只取其中的文本块，图片等其它块原样留在原位
          const blocks = textBlocksOf(rc);
          if (blocks.length === 0) continue;
          unit = makeUnit({
            row: r,
            kind: "tool",
            role: "tool",
            tool: call ? call.name : "",
            cmd: call ? commandPreview(call.input) : "",
            callRow: call ? call.row : -1,
            text: joinBlocks(blocks),
            set: multiBlockSetter(blocks),
          });
        }
        if (unit) add(unit);
      }
    }
    rowTokens[r] = base + diff;
  }

  return { rows, units, rowTokens, fixedTokens: fixedTokens(body) };
}
