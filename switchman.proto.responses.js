// OpenAI Responses 协议：扫描可折叠单元并原地写回。
//
// input[] 是条目列表，条目类型很多，这里按「形状」而不是按类型名识别：
//   - 带 call_id 且带 arguments（JSON 字符串）/ input（文本）/ 对象型 arguments 的，是一次工具调用；
//   - 带 call_id 且带 output（字符串或内容零件数组）的，是这次调用的结果；
//   - message 条目的文本零件（input_text / output_text）是正文；
//   - reasoning 条目（带加密内容与 id）以及各类服务端工具调用条目原样保留，只计入 token。
// 条目条数与顺序不变，所以调用与结果永远配对。

import { estimateValue } from "./switchman.tokens.js";
import { commandPreviewFromJson } from "./switchman.stub.js";
import {
  makeUnit,
  multiBlockSetter,
  joinBlocks,
  textBlocksOf,
  jsonArgsUnit,
  objectArgsUnit,
  stringArgsUnit,
} from "./switchman.units.js";

export function matchesResponses(body) {
  return Array.isArray(body.input);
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

/** body.instructions 与 body.tools：条目之外的固定前缀 */
function fixedTokens(body) {
  return estimateValue(body.instructions, "text") + estimateValue(body.tools, "text") + 8;
}

export function scanResponses(body, o) {
  const items = body.input;
  const rows = items.length;
  const units = [];
  const rowTokens = new Array(rows);
  // call_id → 这次调用所在的行与参数串
  const calls = new Map();
  const minArgs = o.foldToolArgs === "never" ? Infinity : o.foldArgsTokens;

  for (let r = 0; r < rows; r++) {
    const it = items[r];
    // 整行先按普通文本口径估，工具结果建单元后再用差值修正成它自己的密度
    const base = estimateValue(it, "text");
    // input 里允许直接放一段字符串当提示词：没有结构，不动
    if (!it || typeof it !== "object") {
      rowTokens[r] = base;
      continue;
    }
    let diff = 0;
    const add = (u) => {
      units.push(u);
      diff += u.tokens - u.asText;
    };

    if (it.type === "message") {
      const role =
        it.role === "assistant" ? "assistant" : it.role === "system" || it.role === "developer" ? "system" : "user";
      let unit = null;
      if (typeof it.content === "string") {
        unit = makeUnit({ row: r, kind: "text", role, text: it.content, set: plainSetter(it, "content") });
      } else {
        const blocks = textBlocksOf(it.content);
        if (blocks.length > 0) {
          unit = makeUnit({ row: r, kind: "text", role, text: joinBlocks(blocks), set: multiBlockSetter(blocks) });
        }
      }
      if (unit) add(unit);
      rowTokens[r] = base + diff;
      continue;
    }

    const callId = typeof it.call_id === "string" ? it.call_id : null;
    if (callId !== null) {
      const name = typeof it.name === "string" ? it.name : "";
      const hasObjectArgs = it.arguments !== null && typeof it.arguments === "object";
      // 调用条目：function_call（arguments 是 JSON 串）、custom_tool_call（input 是文本），
      // 以及个别实现里直接发对象型 arguments 的调用
      const isCall = typeof it.arguments === "string" || typeof it.input === "string" || hasObjectArgs;
      if (isCall) {
        calls.set(callId, { row: r, name, args: typeof it.arguments === "string" ? it.arguments : "" });
        let a = null;
        if (typeof it.arguments === "string") a = jsonArgsUnit(r, name, it, "arguments", minArgs);
        else if (typeof it.input === "string") a = stringArgsUnit(r, name, it, "input", minArgs);
        else a = objectArgsUnit(r, name, it.arguments, minArgs);
        if (a) add(a);
      } else {
        // 结果条目：function_call_output、custom_tool_call_output 等
        const out = it.output;
        const call = calls.get(callId);
        let unit = null;
        if (typeof out === "string") {
          unit = makeUnit({
            row: r,
            kind: "tool",
            role: "tool",
            tool: call ? call.name : "",
            cmd: call ? commandPreviewFromJson(call.args) : "",
            callRow: call ? call.row : -1,
            text: out,
            set: plainSetter(it, "output"),
          });
        } else {
          const blocks = textBlocksOf(out);
          if (blocks.length > 0) {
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
          }
        }
        if (unit) add(unit);
      }
    }
    rowTokens[r] = base + diff;
  }

  return { rows, units, rowTokens, fixedTokens: fixedTokens(body) };
}
