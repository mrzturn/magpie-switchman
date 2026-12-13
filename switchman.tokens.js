// token 估算。这是折叠时机的基础，所以口径用真实数据校准过。
//
// bili 内核的口径是「CJK 一字一 token，其余四字符一 token」。拿本机 365 条真实请求
// （ZCode → magpie → GLM-5.4，以上游返回的 inputTokens 为准）对照，它平均低估约 10%：
// Agent 会话的主体不是散文，而是工具输出、源码、JSON、思考文本，各类密度并不一样。实测密度：
//
//   类别          token / 字符   说明
//   CJK 等密集字      0.80        汉字、假名、谚文、全角标点（约 1.3 字符一个 token）
//   工具结果          0.305       命令输出、文件内容、日志
//   普通文本          0.29        system、用户消息、assistant 文本、工具参数、工具声明
//   思考文本          0.245
//   JSON 结构字符     0.10        键名、引号、冒号、逗号、数字，以及文本里的转义（\n 在线上占两个字符）
//
// 按类取系数后，在 209 条真实请求上整体误差中位数约 +2%、九成在 +6% 以内，刻意略偏高：
// 估高了只是折得早一点，而折叠是可逆的；估低了则可能来不及折。
// 别的 tokenizer（Claude、GPT）对同样的内容更省，这套系数会再高估一两成，
// 需要更贴合时用 tokenScale 整体缩放。
//
// 这段代码同时跑在两处：magpie 网关进程内的 moejs（解释执行的热路径）和 Bun 钩子。
// 长文本不逐字符扫完，只看均匀取的三个采样窗口；采样位置只由文本自身决定，
// 同一段文本每次都得到同一个估计值，这是折叠决策能保持字节稳定的前提。

/** 各类文本里一个非密集码元的 token 数 */
export const WEIGHT = { text: 0.29, tool: 0.305, thinking: 0.245 };
/** 一个密集码元（CJK 等）的 token 数 */
const DENSE_WEIGHT = 0.8;
/** 一个 JSON 结构字符（键名、标点、转义）的 token 数 */
const STRUCT_WEIGHT = 0.1;

/** 不超过这个长度（UTF-16 码元）的文本全量扫描 */
const FULL_SCAN_MAX = 1024;
/** 采样窗口的码元数 */
const WINDOW = 256;
/** base64 媒体的最小长度：短于此的不可能是图片/音频数据 */
const BASE64_MIN = 2048;

/** 码点是否按「密集」计：CJK 标点、假名、汉字各平面、谚文、全角形 */
function isDense(cp) {
  return (
    (cp >= 0x3000 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    cp >= 0x20000
  );
}

/** [start, end) 里密集字符占的码元数与需要转义的码元数（换行、制表、引号、反斜杠），累加进 out */
function scanWindow(s, start, end, out) {
  // 窗口起点若落在代理对的后半截，让过一位，避免把一个码点拆成两半
  if (start > 0) {
    const c0 = s.charCodeAt(start);
    if (c0 >= 0xdc00 && c0 <= 0xdfff) start++;
  }
  let dense = 0;
  let esc = 0;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 9 || c === 34 || c === 92) {
      esc++;
      continue;
    }
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        const cp = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
        if (isDense(cp)) dense += 2;
        i++;
        continue;
      }
    }
    if (isDense(c)) dense++;
  }
  out.dense += dense;
  out.esc += esc;
}

/**
 * 测量一段文本：out.dense 密集码元数、out.esc 需转义码元数、out.n 总码元数。
 * 长文本只在 1/8、1/2、7/8 三处各取一个窗口，按占比外推全文。
 */
export function measureText(s, out) {
  const n = s.length;
  out.n = n;
  if (n <= FULL_SCAN_MAX) {
    scanWindow(s, 0, n, out);
    return out;
  }
  const a = (n - WINDOW) >> 3;
  const b = (n - WINDOW) >> 1;
  scanWindow(s, a, a + WINDOW, out);
  scanWindow(s, b, b + WINDOW, out);
  scanWindow(s, n - WINDOW - a, n - a, out);
  const scale = n / (WINDOW * 3);
  out.dense *= scale;
  out.esc *= scale;
  return out;
}

/** 由测量结果得到某个类别下的 token 数 */
export function tokensFor(m, kind) {
  const w = WEIGHT[kind] || WEIGHT.text;
  return Math.ceil(m.dense * DENSE_WEIGHT + (m.n - m.dense) * w + m.esc * STRUCT_WEIGHT);
}

/**
 * 估算一段文本的 token 数（不含 JSON 引号）。kind 取 "text" | "tool" | "thinking"。
 * 确定性：同一文本永远同一结果。
 */
export function estimateTokens(s, kind) {
  if (typeof s !== "string" || s.length === 0) return 0;
  return tokensFor(measureText(s, { dense: 0, esc: 0, n: 0 }), kind);
}

function isBase64Char(c) {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 43 ||
    c === 47 ||
    c === 61 ||
    c === 10 ||
    c === 13
  );
}

/** 长字符串是不是 base64 媒体（图片/音频/文件内容）或 data URL */
export function looksLikeMedia(s) {
  const n = s.length;
  if (n < BASE64_MIN) return false;
  let body = 0;
  if (s.slice(0, 5) === "data:") {
    const at = s.indexOf(";base64,");
    if (at < 0 || n - at < BASE64_MIN) return false;
    body = at + 8;
  }
  for (let i = body; i < body + 256; i++) if (!isBase64Char(s.charCodeAt(i))) return false;
  for (let i = n - 256; i < n; i++) if (!isBase64Char(s.charCodeAt(i))) return false;
  return true;
}

/** 一段 base64（码元数 chars）大致占多少 token：图片按像素计费，这里按字节数粗估并夹紧 */
export function mediaTokens(chars) {
  const bytes = (chars * 3) / 4;
  const t = Math.round(bytes / 900);
  return t < 200 ? 200 : t > 1600 ? 1600 : t;
}

/** 这些键的值是签名/密文：随请求回传但不计 token */
function isOpaqueKey(k) {
  return k === "signature" || k === "encrypted_content" || k === "thoughtSignature" || k === "thought_signature";
}

/** 这些键的值是推理文本，密度比正文略低 */
function isThinkingKey(k) {
  return k === "thinking" || k === "reasoning" || k === "reasoning_content" || k === "reasoning_text";
}

/**
 * 估算任意 JSON 值的 token 数，按它在线上的样子计：字符串按类别估（base64 媒体按媒体估），
 * 键名与标点按结构字符计，数字/布尔按字面长度估。kind 是其中字符串的类别。
 * 结果是小数（结构字符的分量很小，取整留到最外层）。
 */
export function estimateValue(v, kind) {
  if (typeof v === "string") return looksLikeMedia(v) ? mediaTokens(v.length) : estimateTokens(v, kind) + 2 * STRUCT_WEIGHT;
  if (typeof v === "number") return 6 * STRUCT_WEIGHT;
  if (v === true || v === false) return 5 * STRUCT_WEIGHT;
  if (v === null || v === undefined) return 4 * STRUCT_WEIGHT;
  if (Array.isArray(v)) {
    let t = 2 * STRUCT_WEIGHT;
    for (let i = 0; i < v.length; i++) t += STRUCT_WEIGHT + estimateValue(v[i], kind);
    return t;
  }
  if (typeof v === "object") {
    let t = 2 * STRUCT_WEIGHT;
    for (const k in v) {
      if (isOpaqueKey(k)) continue;
      // 每对键值：键名、键名的引号、冒号、逗号
      t += (k.length + 5) * STRUCT_WEIGHT + estimateValue(v[k], isThinkingKey(k) ? "thinking" : kind);
    }
    return t;
  }
  return 0;
}
