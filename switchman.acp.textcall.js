// 正文形式的工具调用：模型没有发结构化的工具调用，而是把 `工具名({...})` 当成一行回复文本写了出来。
// 观察到的形态（glm-5.4 在低思考档的折叠轮）：整条回复只有一行
//     mcp__plugin_switchman_switchman__compress({"content":"m00241–m00300 …"})
// 参数是合法 JSON。对客户端它只是普通正文（渲染成一大坨文字，这一轮就结束了）；对网关它是一份已经写好的调用参数。
//
// 这里只做严格识别，不依赖内核的其它模块（视图层也要用，避免循环引用）：
// 整段正文去掉首尾空白（允许包一层代码围栏或反引号）后必须恰好是「工具名 + (JSON 对象)」，参数能解析成对象。
// 正文里提到工具名的叙述（「接下来调用 compress」）不算。
// 认出来之后怎么办见 switchman.acp.index.js 的 recoverTextToolCalls：按真实调用同样的校验补执行。

const isIdentifier = (s) => {
  if (s === "") return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || (i > 0 && c >= 48 && c <= 57);
    if (!ok) return false;
  }
  return true;
};

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** 工具名候选：去空、去重，保持调用方给的顺序 */
function namesOf(toolNames) {
  const out = [];
  const add = (n) => {
    if (typeof n === "string" && n !== "" && !out.includes(n)) out.push(n);
  };
  if (!toolNames) return out;
  if (Array.isArray(toolNames)) toolNames.forEach(add);
  else if (typeof toolNames.forEach === "function") toolNames.forEach(add);
  else if (typeof toolNames[Symbol.iterator] === "function") for (const n of toolNames) add(n);
  return out;
}

/** 把正文修剪到「调用本体」：去首尾空白；整段被代码围栏（```json … ```）或一对反引号包住时剥掉包装 */
function unwrap(text) {
  let s = String(text).trim();
  if (s.startsWith("```")) {
    const nl = s.indexOf("\n");
    if (nl > 0) {
      const body = s.slice(nl + 1).trim();
      if (body.endsWith("```")) s = body.slice(0, -3).trim();
    }
  } else if (s.length > 2 && s.startsWith("`") && s.endsWith("`")) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * 解析括号里的参数。先按 JSON；失败时只放宽一种情况——键名没加引号的单键字面量 {content:"…"}，
 * 而且只给那一个键补引号，不碰字符串内部（批量改写会在摘要正文里改字）。
 */
function parseArgs(inner) {
  if (inner === "") return null;
  try {
    const v = JSON.parse(inner);
    return isPlainObject(v) ? v : null;
  } catch (e) {
    // 不是 JSON：试单键字面量
  }
  if (inner.charAt(0) !== "{") return null;
  const colon = inner.indexOf(":");
  if (colon < 0) return null;
  const key = inner.slice(1, colon).trim();
  // 去掉对象结尾的 "}"：剩下的必须恰好是一个双引号字符串
  const value = inner.slice(colon + 1).trim().replace(/\}$/, "").trim();
  if (!isIdentifier(key) || value.length < 2 || value.charAt(0) !== '"' || value.charAt(value.length - 1) !== '"') return null;
  try {
    const v = JSON.parse('{"' + key + '":' + value + "}");
    return isPlainObject(v) ? v : null;
  } catch (e) {
    return null;
  }
}

/**
 * 这段正文是不是一次对 toolNames 之一的调用。是则返回 { name, args }，否则 null。
 * toolNames 可以是数组、Set 或任何可迭代的字符串集合。
 */
export function parseTextToolCall(text, toolNames) {
  const s = unwrap(text);
  // 最短也得是 name()：名字之后紧跟左括号、整段以右括号收尾
  if (s.length < 3 || s.charCodeAt(s.length - 1) !== 41) return null;
  const names = namesOf(toolNames);
  for (let k = 0; k < names.length; k++) {
    const name = names[k];
    if (!s.startsWith(name)) continue;
    let at = name.length;
    while (at < s.length && (s.charCodeAt(at) === 32 || s.charCodeAt(at) === 9 || s.charCodeAt(at) === 10 || s.charCodeAt(at) === 13)) at++;
    if (s.charCodeAt(at) !== 40) continue;
    const args = parseArgs(s.slice(at + 1, -1).trim());
    if (args) return { name, args };
  }
  return null;
}

/**
 * 这条核心消息是不是一次正文形式的调用：只看 assistant 的文本核心（四协议的回复正文都归一到这一种）。
 */
export function isTextToolCall(m, toolNames) {
  return !!m && m.role === "assistant" && m.contentType === "text" && typeof m.text === "string" && parseTextToolCall(m.text, toolNames) !== null;
}

/**
 * 消息列表里所有正文形式的调用。返回 [{ i, m, name, args }]，按出现顺序。
 */
export function findTextToolCalls(messages, toolNames) {
  const out = [];
  if (!Array.isArray(messages)) return out;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== "assistant" || m.contentType !== "text" || typeof m.text !== "string") continue;
    const hit = parseTextToolCall(m.text, toolNames);
    if (hit) out.push({ i, m, name: hit.name, args: hit.args });
  }
  return out;
}
