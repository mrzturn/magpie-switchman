// 协议适配器的公共小件：可折叠单元的构造，以及「工具调用参数里最长的那个字符串」的定位。

import { measureText, tokensFor } from "./switchman.tokens.js";
import { isStub } from "./switchman.stub.js";

/** 找叶子时最多下探几层、最多访问多少个节点：防住病态的参数结构 */
const LEAF_MAX_DEPTH = 4;
const LEAF_MAX_NODES = 20000;

/**
 * 对象（或数组）里不短于 minLen 的最长字符串叶子：工具调用参数里真正占地方的往往就是它
 * （Write 的 content、某个大段 prompt）。返回 { holder, key, text }，没有则 null。
 */
export function longestStringLeaf(root, minLen) {
  if (!root || typeof root !== "object") return null;
  let best = null;
  let visited = 0;
  const walk = (node, depth) => {
    if (++visited > LEAF_MAX_NODES) return;
    for (const k in node) {
      const v = node[k];
      if (typeof v === "string") {
        if (v.length >= minLen && (!best || v.length > best.text.length)) best = { holder: node, key: k, text: v };
      } else if (v && typeof v === "object" && depth < LEAF_MAX_DEPTH) {
        walk(v, depth + 1);
      }
    }
  };
  walk(root, 0);
  return best;
}

/**
 * 组装一个可折叠单元。fields 需带 row / kind / role / text / set(stub)（set 返回撤销闭包）。
 * 文本为空或本身已经是桩时不建单元——后者保证幂等：客户端若回传折叠后的历史，不会二次处理。
 *
 * 一次测量同时得到两个估值：tokens 是按单元自身类别的（工具输出比普通文本密），
 * asText 是按普通文本口径的。协议适配器先用普通文本口径估整行，再用两者的差
 * 把工具结果修正成它自己的密度，这样「整行 − 各单元」正好是该行里不可折的部分。
 */
export function makeUnit(fields) {
  const text = fields.text;
  if (typeof text !== "string" || text === "" || isStub(text)) return null;
  const m = measureText(text, { dense: 0, esc: 0, n: 0 });
  const tool = fields.kind === "tool";
  fields.tokens = tokensFor(m, tool ? "tool" : "text");
  fields.asText = tool ? tokensFor(m, "text") : fields.tokens;
  return fields;
}

/**
 * 一组文本块（Anthropic 的 content 数组、OpenAI 的 content 零件）合成一个单元的写回器。
 * 只改第一个块的文本，其余文本块置为一个空格：块的个数、顺序和其它类型的块（图片、断点）一概不动。
 */
export function multiBlockSetter(blocks) {
  const first = blocks[0].obj;
  const texts = [];
  for (let i = 0; i < blocks.length; i++) texts.push(blocks[i].obj[blocks[i].key]);
  return (stub) => {
    first[blocks[0].key] = stub;
    for (let i = 1; i < blocks.length; i++) blocks[i].obj[blocks[i].key] = " ";
    return () => {
      for (let i = 0; i < blocks.length; i++) blocks[i].obj[blocks[i].key] = texts[i];
    };
  };
}

/** 这些块拼成的单元文本：单块直接引用原字符串，多块才拼接 */
export function joinBlocks(blocks) {
  if (blocks.length === 1) return blocks[0].obj[blocks[0].key];
  const parts = [];
  for (let i = 0; i < blocks.length; i++) parts.push(blocks[i].obj[blocks[i].key]);
  return parts.join("\n\n");
}

/** 从数组里挑出带文本字段的块，组成 multiBlockSetter 需要的形态 */
export function textBlocksOf(list) {
  const blocks = [];
  if (!Array.isArray(list)) return blocks;
  for (let i = 0; i < list.length; i++) {
    const part = list[i];
    if (part && typeof part === "object" && typeof part.text === "string") blocks.push({ obj: part, key: "text" });
  }
  return blocks;
}

/** 参数是对象（Anthropic 的 input、Gemini 的 args、Responses 的对象型 arguments）：最长的字符串叶子作为单元 */
export function objectArgsUnit(row, name, args, minChars) {
  const leaf = longestStringLeaf(args, minChars);
  if (!leaf) return null;
  const holder = leaf.holder;
  const key = leaf.key;
  const text = leaf.text;
  return makeUnit({
    row,
    kind: "args",
    role: "assistant",
    tool: name,
    text,
    set: (stub) => {
      holder[key] = stub;
      return () => {
        holder[key] = text;
      };
    },
  });
}

/**
 * OpenAI 两个协议的 tool call 参数是 JSON 字符串：解析、定位最长字符串叶子，写回时重新序列化。
 * 原串短于 minChars 的直接跳过（token 数不会超过码元数），省掉对大量小参数的解析；
 * 不是合法 JSON（流式截断等）的参数原样保留。
 */
export function jsonArgsUnit(row, name, holder, key, minChars) {
  const raw = holder[key];
  if (typeof raw !== "string" || raw.length < minChars) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  const leaf = longestStringLeaf(parsed, minChars);
  if (!leaf) return null;
  const text = leaf.text;
  return makeUnit({
    row,
    kind: "args",
    role: "assistant",
    tool: name,
    text,
    set: (stub) => {
      leaf.holder[leaf.key] = stub;
      holder[key] = JSON.stringify(parsed);
      return () => {
        leaf.holder[leaf.key] = text;
        holder[key] = raw;
      };
    },
  });
}

/** 参数本身就是一段文本（Responses 的 custom_tool_call.input） */
export function stringArgsUnit(row, name, holder, key, minChars) {
  const text = holder[key];
  if (typeof text !== "string" || text.length < minChars) return null;
  return makeUnit({
    row,
    kind: "args",
    role: "assistant",
    tool: name,
    text,
    set: (stub) => {
      holder[key] = stub;
      return () => {
        holder[key] = text;
      };
    },
  });
}
