// 桩（占位符）：被折叠内容在发给模型的视图里的替身。
//
// 设计要点都来自 bili 的 CCR 占位符与确定性摘要：
//   - 确定性：同样的原文永远渲染出逐字节相同的桩（没有时间戳、没有随机数），
//     所以客户端每次重发同一段历史时，前缀缓存都还能命中；
//   - 自带判断信号：是什么、多大、命令是什么、首尾几行——不取回原文也大致知道里面有什么；
//   - 可逆：给出原文的归档路径，模型用自己的读文件工具就能取回。

import { estimateTokens } from "./switchman.tokens.js";

/** 每个桩的固定开头；也是「这段文本已经是桩」的判定依据 */
export const STUB_MARK = "[switchman folded";

/** 文本是否已经是桩（幂等：客户端回传折叠后的历史时不会二次处理） */
export function isStub(text) {
  return typeof text === "string" && text.slice(0, STUB_MARK.length) === STUB_MARK;
}

/** 工具参数里最能说明「这次调用干了什么」的键，按优先级排列 */
const COMMAND_KEYS = ["command", "cmd", "script", "query", "pattern", "path", "file_path", "filePath", "url"];

// JSON 字符串里一个带转义的字符串字面量："..."（不含换行）
const JSON_STRING_VALUE = /^[\s:]*"((?:[^"\\]|\\.)*)"/;

function isSpace(c) {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/** 截到 max 个码元；不在代理对中间下刀，免得切出一个残缺的字符 */
function clip(s, max) {
  if (s.length <= max) return s;
  let cut = max - 1;
  const c = s.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut--;
  return s.slice(0, cut) + "…";
}

/** 一行压成单行、去首尾空白、截到 max；空行返回空串 */
function clipLine(s, max) {
  const n = s.length;
  let i = 0;
  let j = n;
  while (i < n && isSpace(s.charCodeAt(i))) i++;
  while (j > i && isSpace(s.charCodeAt(j - 1))) j--;
  if (i >= j) return "";
  // 很长的行（压缩过的代码、base64）不必整行整理：压缩空白后只会更短，取 6 倍宽度足够
  let line = s.slice(i, j - i > max * 6 ? i + max * 6 : j);
  line = line.replace(/\s+/g, " ");
  return clip(line, max);
}

/** 原文的行数（按换行符计；空文本为 0） */
export function countLines(text) {
  const n = text.length;
  if (n === 0) return 0;
  let lines = 1;
  let p = text.indexOf("\n");
  while (p >= 0) {
    lines++;
    p = text.indexOf("\n", p + 1);
  }
  // 结尾的换行不算多出一行
  if (text.charCodeAt(n - 1) === 10) lines--;
  return lines;
}

/**
 * 原文前 count 个非空行。只用 indexOf 定位需要的几行，不切分整篇文本。
 */
function headLines(text, count, maxChars) {
  const out = [];
  const n = text.length;
  let p = 0;
  while (p < n && out.length < count) {
    const e = text.indexOf("\n", p);
    const end = e < 0 ? n : e;
    const line = clipLine(text.slice(p, end), maxChars);
    if (line !== "") out.push(line);
    if (e < 0) break;
    p = e + 1;
  }
  return out;
}

/** 原文最后 count 个非空行（保持原有先后顺序） */
function tailLines(text, count, maxChars) {
  const out = [];
  const n = text.length;
  let end = n;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end--;
  while (end > 0 && out.length < count) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const line = clipLine(text.slice(start, end), maxChars);
    if (line !== "") out.push(line);
    end = start - 1;
  }
  out.reverse();
  return out;
}

function group(n) {
  return String(Math.max(0, Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * 某段原文的归档文件路径：<archiveDir>/<ref 前两位>/<ref>.txt（按内容哈希分片，天然去重）。
 * 两侧共用：Bun 钩子按它落盘，同步中间件按它写进桩。
 */
export function archivePathFor(dir, ref) {
  const root = dir.length > 1 && dir.charAt(dir.length - 1) === "/" ? dir.slice(0, -1) : dir;
  return root + "/" + ref.slice(0, 2) + "/" + ref + ".txt";
}

/** 从工具参数对象里取命令/主题预览（Anthropic 与 Gemini 的参数是对象） */
export function commandPreview(args) {
  if (!args || typeof args !== "object") return "";
  for (let i = 0; i < COMMAND_KEYS.length; i++) {
    const v = args[COMMAND_KEYS[i]];
    if (typeof v === "string" && v.trim() !== "") return clipLine(v.length > 2000 ? v.slice(0, 2000) : v, 100);
  }
  return "";
}

/**
 * 从 tool call 的 arguments（JSON 字符串，OpenAI 两个协议的形态）里取命令预览。
 * 参数可能很大（Write 的 content），所以不 JSON.parse 整串，只在开头一小段里找键。
 */
export function commandPreviewFromJson(argsJson) {
  if (typeof argsJson !== "string" || argsJson === "") return "";
  const head = argsJson.length > 4096 ? argsJson.slice(0, 4096) : argsJson;
  for (let i = 0; i < COMMAND_KEYS.length; i++) {
    const key = COMMAND_KEYS[i];
    const at = head.indexOf('"' + key + '"');
    if (at < 0) continue;
    const m = head.slice(at + key.length + 2, at + key.length + 302).match(JSON_STRING_VALUE);
    // 只还原最常见的三种转义；这是预览，字面反斜杠保持原样也无妨
    if (m) return clipLine(m[1].replace(/\\n/g, " ").replace(/\\t/g, " ").replace(/\\"/g, '"'), 100);
  }
  return "";
}

/**
 * 渲染一个桩。入参 { what, cmd, tokens, ref, text, archive, head, tail, maxChars }。
 * 返回 { text, tokens }：桩文本与其 token 估算（内核据此判断「折了确实更省」）。
 */
export function renderStub(u) {
  const head = headLines(u.text, u.head, u.maxChars);
  const tail = tailLines(u.text, u.tail, u.maxChars);
  const lines = countLines(u.text);
  let s = STUB_MARK + " · " + u.what + " · ~" + group(u.tokens) + " tok";
  if (lines > 1) s += " · " + group(lines) + " lines";
  s += " · ref " + u.ref;
  if (u.cmd) s += " · cmd: " + u.cmd;

  const body = head.slice();
  const shown = head.length + tail.length;
  // 中段的标记必须带插件身份：模型看多了 "[… N lines omitted …]" 这种通用的省略写法，
  // 写长文件时会照着把中段省掉。所以这里不写 omitted，而是明说「这是折叠、别照着写」。
  if (shown < lines) body.push("[switchman: " + group(lines - shown) + " lines folded — not shown here; never write this marker yourself]");
  for (let i = 0; i < tail.length; i++) body.push(tail[i]);
  if (u.archive) {
    // 归档目录是默认的 ~ 写法时补一句：有的读文件工具只收绝对路径（中间件运行时没有 home 目录可查）
    const tilde = u.archive.slice(0, 2) === "~/" ? " (~ is the home directory)" : "";
    body.push("[full text: " + u.archive + " — read it with your file tools to recover the original" + tilde + "]");
  }
  const text = s + "\n" + body.join("\n");
  // 桩里是工具输出/正文的片段，按工具输出的密度估（略偏高，只会让「折了必须更省」更严格）
  return { text, tokens: estimateTokens(text, "tool") };
}
