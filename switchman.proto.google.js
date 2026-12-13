// Google Gemini 协议（generateContent / streamGenerateContent）：扫描可折叠单元并原地写回。
//
// Gemini 对回传内容的校验比别的协议都严：thoughtSignature、functionCall 的 id 与参数
// 必须逐字节原样回去，角色必须交替。所以这里的规则是：
//   - contents 条数与 parts 的个数、顺序不变（不破坏角色交替）；
//   - 带 thought 标记的文本、带 thoughtSignature 的 part（文本、调用、函数响应都算）、
//     inlineData / fileData 一概不动，只计入 token；
//   - functionResponse 只动 response 里的文本：有字符串字段就只换值（保留字段名，兼容各种
//     只认 content / output 键的中间层），没有字符串字段才整体换成 { output: 桩 }；
//   - functionCall.args 只折其中最长的字符串叶子。
// 同时兼容 camelCase（functionCall）与 snake_case（function_call）两种字段写法。

import { estimateValue } from "./switchman.tokens.js";
import { commandPreview } from "./switchman.stub.js";
import { makeUnit, objectArgsUnit } from "./switchman.units.js";

export function matchesGoogle(body) {
  return Array.isArray(body.contents);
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

/** systemInstruction 与 tools：正文之外的固定前缀 */
function fixedTokens(body) {
  const sys = body.systemInstruction !== undefined ? body.systemInstruction : body.system_instruction;
  return estimateValue(sys, "text") + estimateValue(body.tools, "text") + 8;
}

/** functionResponse.response 里的可折文本：返回不带 row/role 的单元，没有可折文本时返回 null */
function responseUnit(resp, fr) {
  if (resp !== null && typeof resp === "object" && !Array.isArray(resp)) {
    const keys = [];
    for (const k in resp) if (typeof resp[k] === "string") keys.push(k);
    if (keys.length === 0) {
      // 纯结构化结果（嵌套对象/数组）：整体文本化，写回时换成 output 字段
      return makeUnit({
        kind: "tool",
        text: JSON.stringify(resp),
        set: (stub) => {
          fr.response = { output: stub };
          return () => {
            fr.response = resp;
          };
        },
      });
    }
    const old = [];
    for (let i = 0; i < keys.length; i++) old.push(resp[keys[i]]);
    return makeUnit({
      kind: "tool",
      // 单字段直接引用原字符串；多个字符串字段按字段顺序拼成一个单元
      text: keys.length === 1 ? old[0] : old.join("\n\n"),
      set: (stub) => {
        resp[keys[0]] = stub;
        for (let i = 1; i < keys.length; i++) resp[keys[i]] = "";
        return () => {
          for (let i = 0; i < keys.length; i++) resp[keys[i]] = old[i];
        };
      },
    });
  }
  // response 是字符串：只能整体替换
  if (typeof resp !== "string") return null;
  return makeUnit({
    kind: "tool",
    text: resp,
    set: (stub) => {
      fr.response = stub;
      return () => {
        fr.response = resp;
      };
    },
  });
}

export function scanGoogle(body, o) {
  const contents = body.contents;
  const rows = contents.length;
  const units = [];
  const rowTokens = new Array(rows);
  const byId = new Map(); // functionCall.id → 调用
  const byName = new Map(); // 函数名 → 最近一次同名调用（没有 id 时按名字配对，与 bili 同口径）
  const minArgs = o.foldToolArgs === "never" ? Infinity : o.foldArgsTokens;

  for (let r = 0; r < rows; r++) {
    const c = contents[r];
    // 整条 content 先按普通文本口径估，函数响应建单元后再用差值修正成它自己的密度
    const base = estimateValue(c, "text");
    if (!c || typeof c !== "object" || !Array.isArray(c.parts)) {
      rowTokens[r] = base;
      continue;
    }
    let diff = 0;
    const role = c.role === "model" ? "assistant" : "user";
    const parts = c.parts;

    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      if (!part || typeof part !== "object") continue;
      // Gemini 3 会校验它发出的 thoughtSignature：带签名的 part（文本、调用参数、函数响应）改动一个字节都会被拒
      const signed = part.thoughtSignature !== undefined || part.thought_signature !== undefined;

      if (typeof part.text === "string" && part.thought !== true && !signed) {
        const u = makeUnit({ row: r, kind: "text", role, text: part.text, set: plainSetter(part, "text") });
        if (u) units.push(u);
        continue;
      }

      const fc = part.functionCall !== undefined ? part.functionCall : part.function_call;
      if (fc && typeof fc === "object") {
        const name = typeof fc.name === "string" ? fc.name : "";
        const call = { row: r, name, args: fc.args };
        if (typeof fc.id === "string") byId.set(fc.id, call);
        if (name !== "") byName.set(name, call);
        const a = signed ? null : objectArgsUnit(r, name, fc.args, minArgs);
        if (a) units.push(a);
        continue;
      }

      const fr = part.functionResponse !== undefined ? part.functionResponse : part.function_response;
      if (fr && typeof fr === "object") {
        // Gemini 3 的函数响应同样带 thoughtSignature：带签名的 part 一个字节都不能动
        if (signed) continue;
        const name = typeof fr.name === "string" ? fr.name : "";
        const call =
          (typeof fr.id === "string" ? byId.get(fr.id) : undefined) || (name !== "" ? byName.get(name) : undefined);
        const u = responseUnit(fr.response, fr);
        if (!u) continue;
        u.row = r;
        u.role = "tool";
        u.tool = call ? call.name : name;
        u.cmd = call ? commandPreview(call.args) : "";
        u.callRow = call ? call.row : -1;
        units.push(u);
        diff += u.tokens - u.asText;
      }
    }
    rowTokens[r] = base + diff;
  }

  return { rows, units, rowTokens, fixedTokens: fixedTokens(body) };
}
