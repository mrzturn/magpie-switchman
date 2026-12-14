// 解析 compress 调用的参数（对应 bili 的 parse-compress-input）。
//
// 推荐的形态：content 是一个普通字符串，一段一个块，每段以一行「范围头」开始：
//     m00150–m00220 可选主题
//     摘要 markdown…
//     b3–b7 可选主题
//     摘要…
// 兼容的旧形态：content 是 JSON 字符串/数组，元素为 { startId, endId, summary, topic? }；
// 或整个参数对象就是 { startId, endId, summary }。

const REF = "m\\d{1,7}";
const BLOCK = "b\\d{1,9}";
// 行首的范围头：m–m、b–b、单个 m、单个 b，后面可跟主题文字（同一行）
const HEADER = new RegExp(`^\\s*(${REF}|${BLOCK})(?:\\s*[–\\-—~…]\\s*(${REF}|${BLOCK}))?\\s*(.*)$`, "i");

/** 视图里替换旧 compress 调用摘要的短指针（见 view.js 的 rewriteCompressCall） */
export const RETIRED_MARK = "[switchman: retired compress call]";

/** 一段「摘要」是不是只是那个短指针（指针后面至多再带一两句说明）；正文里提到指针的不算 */
export function isRetiredPointer(summary) {
  const t = typeof summary === "string" ? summary.trim() : "";
  return t.startsWith(RETIRED_MARK) && t.length <= RETIRED_MARK.length + 240;
}

function normId(id) {
  if (typeof id !== "string") return null;
  const s = id.trim().toLowerCase();
  if (new RegExp(`^${REF}$`).test(s)) return "m" + s.slice(1).replace(/^0+/, "").padStart(5, "0");
  if (new RegExp(`^${BLOCK}$`).test(s)) return "b" + s.slice(1).replace(/^0+/, "");
  return null;
}

/** 从一行里认出范围头；不是范围头返回 null */
export function parseHeader(line) {
  // 主题里也可能出现 mNNNNN，所以只认行首、且分隔符两侧都是 ref 的写法
  const m = line.match(HEADER);
  if (!m) return null;
  const a = normId(m[1]);
  if (!a) return null;
  if (m[2] !== undefined && m[2] !== "") {
    const b = normId(m[2]);
    // 两侧必须同类（消息 ref 配消息 ref，块 id 配块 id）
    if (!b || b.charAt(0) !== a.charAt(0)) return null;
    return { startId: a, endId: b, topic: m[3].trim() };
  }
  return { startId: a, endId: a, topic: m[3].trim() };
}

/**
 * 把 content 字符串按行切成若干段。返回 [{ startId, endRef?, topic, summary }]。
 * 主题可以写在范围头同一行，也可以是摘要之前的第一个 markdown 标题行（# …）。
 */
function parseLineForm(text) {
  const lines = text.split("\n");
  const entries = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const head = parseHeader(line);
    if (head) {
      if (cur) entries.push(cur);
      cur = { startId: head.startId, endId: head.endId, topic: head.topic, summaryLines: [] };
      continue;
    }
    if (cur) cur.summaryLines.push(line);
  }
  if (cur) entries.push(cur);
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    // 摘要：去掉首尾空行；第一个标题行若没在范围头里写主题，就当主题
    const body = e.summaryLines;
    while (body.length > 0 && body[0].trim() === "") body.shift();
    while (body.length > 0 && body[body.length - 1].trim() === "") body.pop();
    let topic = e.topic;
    if (!topic && body.length > 0) {
      const h = body[0].match(/^#{1,6}\s+(.+)$/);
      if (h) {
        topic = h[1].trim();
        body.shift();
        while (body.length > 0 && body[0].trim() === "") body.shift();
      }
    }
    out.push({ startId: e.startId, endId: e.endId, topic: topic || "", summary: body.join("\n").trim() });
  }
  return out;
}

/** 兼容形态：对象 / 对象数组（或它们的 JSON 字符串） */
function fromObjects(value) {
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const startId = normId(o.startId !== undefined ? o.startId : o.start);
    const endId = normId(o.endId !== undefined ? o.endId : o.end);
    if (!startId || !endId || typeof o.summary !== "string") return null;
    out.push({ startId, endId, topic: typeof o.topic === "string" ? o.topic.trim() : "", summary: o.summary.trim() });
  }
  return out.length > 0 ? out : null;
}

/**
 * 解析 compress 的 arguments。返回 { ok, ranges, error }。
 * ranges 每项 { startId, endId, topic, summary }。
 */
export function parseCompressArgs(args) {
  const a = args && typeof args === "object" ? args : {};
  const content = a.content !== undefined ? a.content : a;
  if (typeof content === "string") {
    const trimmed = content.trim();
    // JSON 字符串数组 / 字符串对象：先试结构化解析，失败再按行解析
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const ranges = fromObjects(JSON.parse(trimmed));
        if (ranges) return { ok: true, ranges };
      } catch (e) {
        // 不是合法 JSON：按行形态处理
      }
    }
    const ranges = parseLineForm(content).filter((r) => r.summary !== "" || r.topic !== "");
    // 模型照抄了视图里的短指针（那段对话早已压缩过）：直接说清楚，别让它拿着同一段文本反复重试
    if (ranges.every((r) => isRetiredPointer(r.summary)) && (ranges.length > 0 || trimmed.startsWith(RETIRED_MARK))) {
      return {
        ok: false,
        ranges: [],
        error:
          "That is a retired compress call (its summary already lives in a block), not a new compression. " +
          "Run acp_status, pick a current compressible range and write a fresh summary under its header line.",
      };
    }
    if (ranges.length === 0) {
      return {
        ok: false,
        ranges: [],
        error:
          'No ranges found. Use one block per range in `content`: a header line like "m00150–m00220 optional topic" followed by the summary. Use only refs of visible messages.',
      };
    }
    return { ok: true, ranges };
  }
  if (Array.isArray(content) || (content && typeof content === "object")) {
    const ranges = fromObjects(content);
    if (ranges) return { ok: true, ranges };
  }
  return { ok: false, ranges: [], error: "Invalid arguments: `content` must be a string." };
}
