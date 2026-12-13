// OpenAI Chat Completions 协议（也覆盖各类 OpenAI 兼容端点）：扫描可折叠单元并原地写回。
//
// 结构约束：
//   - 消息条数不变、tool_calls 数组不动 → 每条 role:tool 消息都有它配对的调用；
//   - reasoning_content 等推理字段原样保留，只计入 token；
//   - tool_calls[].function.arguments 是 JSON 字符串，只折其中最长的字符串叶子，写回时重新序列化；
//   - system / developer 消息与工具声明属于固定前缀，从不折叠。

import { estimateValue } from "./switchman.tokens.js";
import { commandPreviewFromJson } from "./switchman.stub.js";
import { makeUnit, multiBlockSetter, joinBlocks, textBlocksOf, jsonArgsUnit } from "./switchman.units.js";

export function matchesChat(body) {
  return Array.isArray(body.messages);
}

function plainSetter(holder, key) {
  const text = holder[key];
  return (stub) => {
    holder[key] = stub;
    return () => {
      holder[key] = text;
    };
  };
}

function fixedTokens(body) {
  return estimateValue(body.tools, "text") + estimateValue(body.functions, "text") + 8;
}

export function scanChat(body, o) {
  const messages = body.messages;
  const rows = messages.length;
  const units = [];
  const rowTokens = new Array(rows);
  // tool_call id → 这次调用所在的行与参数串
  const calls = new Map();
  const minArgs = o.foldToolArgs === "never" ? Infinity : o.foldArgsTokens;

  for (let r = 0; r < rows; r++) {
    const m = messages[r];
    // 整行先按普通文本口径估，工具结果建单元后再用差值修正成它自己的密度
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
    const role = m.role;
    const isTool = role === "tool";

    // 工具调用：先登记配对关系，再看参数里有没有值得折叠的大字符串
    const tcs = m.tool_calls;
    if (Array.isArray(tcs)) {
      for (let k = 0; k < tcs.length; k++) {
        const tc = tcs[k];
        if (!tc || typeof tc !== "object") continue;
        const fn = tc.function;
        if (!fn || typeof fn !== "object") continue;
        const name = typeof fn.name === "string" ? fn.name : "";
        calls.set(tc.id, { row: r, name, args: fn.arguments });
        const a = jsonArgsUnit(r, name, fn, "arguments", minArgs);
        if (a) add(a);
      }
    }

    const c = m.content;
    let unit = null;
    if (typeof c === "string") {
      if (isTool) {
        const call = calls.get(m.tool_call_id);
        unit = makeUnit({
          row: r,
          kind: "tool",
          role: "tool",
          tool: call ? call.name : "",
          cmd: call ? commandPreviewFromJson(call.args) : "",
          callRow: call ? call.row : -1,
          text: c,
          set: plainSetter(m, "content"),
        });
      } else if (role === "assistant" || role === "user") {
        unit = makeUnit({ row: r, kind: "text", role, text: c, set: plainSetter(m, "content") });
      }
    } else if (Array.isArray(c)) {
      // 内容零件：只取文本零件；image_url、refusal 等零件没有 text 字段，自然跳过
      const blocks = textBlocksOf(c);
      if (blocks.length > 0) {
        if (isTool) {
          const call = calls.get(m.tool_call_id);
          unit = makeUnit({
            row: r,
            kind: "tool",
            role: "tool",
            tool: call ? call.name : "",
            cmd: call ? commandPreviewFromJson(call.args) : "",
            callRow: call ? call.row : -1,
            text: joinBlocks(blocks),
            set: multiBlockSetter(blocks),
          });
        } else if (role === "assistant" || role === "user") {
          unit = makeUnit({ row: r, kind: "text", role, text: joinBlocks(blocks), set: multiBlockSetter(blocks) });
        }
      }
    }
    if (unit) add(unit);
    rowTokens[r] = base + diff;
  }

  return { rows, units, rowTokens, fixedTokens: fixedTokens(body) };
}
