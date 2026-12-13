// 会话存储（只在 Bun 钩子里使用）：每个会话一个目录，保存四样东西——
//   state.json      压缩状态（内核读写的那份 JSON）
//   messages.jsonl  核心消息的原文，按 id 追加写入（decompress / search / compress 执行时要用）
//   history.json    上一次请求的消息 id 顺序（判断历史是「续写」还是「被重写」）
//   meta.json       会话元信息（模型、窗口、工具名、配置），ZCode 插件执行工具时读它
//   usage.json      上一次响应实报的 token 数
//
// 这些文件里是对话原文，权限 0600；长期不活跃的会话目录会被整体清掉。
// 写入一律先写临时文件再改名，读到的一定是完整文件。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initialAcpState, isAcpState, sessionKeyOf } from "./switchman.acp.state.js";

/** 解析后的消息库缓存：messages.jsonl 只追加，所以只需接着上次读到的位置往下读 */
const storeCache = new Map();

function expandHome(dir) {
  const s = String(dir);
  if (s === "~") return os.homedir();
  if (s.slice(0, 2) === "~/") return path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

/** 会话数据根目录；没配时与归档目录并列 */
export function resolveSessionsDir(configured, archiveDir) {
  const base = configured && String(configured).trim() !== "" ? String(configured).trim() : path.join(path.dirname(expandHome(archiveDir)), "sessions");
  return expandHome(base);
}

function dirFor(root, key) {
  return path.join(root, key);
}

function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function writeAtomic(file, data) {
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 读出会话的消息库：{ order: [id…], byId: Map }；没有则返回 null */
function readStore(dir) {
  const file = path.join(dir, "messages.jsonl");
  const history = readJson(path.join(dir, "history.json"));
  if (!history || !Array.isArray(history.ids)) return null;
  let cached = storeCache.get(file);
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch (e) {
    return { order: history.ids, byId: new Map() };
  }
  // 文件变短说明被重写了：丢弃缓存从头读
  if (cached && cached.size > size) cached = undefined;
  const byId = cached ? cached.byId : new Map();
  const fd = fs.openSync(file, "r");
  try {
    const from = cached ? cached.size : 0;
    if (size > from) {
      const buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      let start = 0;
      const text = buf.toString("utf8");
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) !== 10) continue;
        const line = text.slice(start, i);
        start = i + 1;
        if (line === "") continue;
        try {
          const rec = JSON.parse(line);
          if (rec && rec.id) byId.set(rec.id, rec.m);
        } catch (e) {
          // 坏行跳过
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  storeCache.set(file, { size, byId });
  return { order: history.ids, byId };
}

/**
 * 读出一个会话。返回 { dir, state, messages, usage, meta }；这个会话还没见过返回 null。
 * messages 是按上次请求的顺序排好的核心消息列表。
 */
export function loadSession(root, key) {
  const dir = dirFor(root, key);
  const state = readJson(path.join(dir, "state.json"));
  if (!isAcpState(state)) return null;
  const store = readStore(dir);
  if (!store) return null;
  const messages = [];
  for (let i = 0; i < store.order.length; i++) {
    const m = store.byId.get(store.order[i]);
    if (m) messages.push(m);
  }
  return { dir, state, messages, order: store.order, usage: readJson(path.join(dir, "usage.json")), meta: readJson(path.join(dir, "meta.json")) };
}

/** 最长递增子序列长度（O(n log n)）：统计 prevIds 中有多少条按原有顺序仍出现在 ids 里 */
function lisLength(seq) {
  const tails = [];
  for (let i = 0; i < seq.length; i++) {
    const x = seq[i];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = x;
  }
  return tails.length;
}

/**
 * 比较新请求的消息 id 序列与上次落盘的序列：
 *   - "extend"：上次全部 id 按原顺序都在新列表里（纯追加、重试，或中间插入系统提醒）。
 *   - "tolerated"：首条会话根仍在，绝大部分旧 id 保序留存，只缺零星几条
 *     （例如同 sessionId 下的记忆提取辅助请求少了 1~2 条 system-reminder，或宿主临时移除零星提醒）。
 *   - "reset"：首条会话根消失，或缺失比例/条数过大（宿主自压缩、大幅回退、换话题）。
 */
export function compareHistory(prevIds, ids) {
  if (!prevIds || prevIds.length === 0) return "extend";
  if (!ids || ids.length === 0) return "reset";
  const pos = new Map();
  for (let i = 0; i < ids.length; i++) {
    if (!pos.has(ids[i])) pos.set(ids[i], i);
  }
  // 会话根（首条消息）不在新列表里 → 视为历史被重写（例如宿主自压缩替换了开头）
  if (!pos.has(prevIds[0])) return "reset";
  const seq = [];
  for (let i = 0; i < prevIds.length; i++) {
    const p = pos.get(prevIds[i]);
    if (p !== undefined) seq.push(p);
  }
  const kept = lisLength(seq);
  const lost = prevIds.length - kept;
  if (lost === 0) return "extend";
  const maxLost = Math.min(30, Math.floor(prevIds.length * 0.25));
  if (kept >= 3 && lost <= maxLost) return "tolerated";
  return "reset";
}

/** 新消息的 id 是否仍是上次历史的延续（包含纯追加、插入提醒与容忍零星缺失） */
export function extendsHistory(prevIds, ids) {
  return compareHistory(prevIds, ids) !== "reset";
}

/** 历史被重写（宿主自己做了压缩、用户回退/分叉）：整个会话目录推倒重来，ref 从头编 */
export function resetSession(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const k of storeCache.keys()) if (k.startsWith(dir + path.sep)) storeCache.delete(k);
}

/**
 * 保存会话。
 *   cores   本次请求的完整核心消息列表（新出现的会追加进消息库）
 * 只追加、从不改写已有行：历史被重写的情况由调用方先 resetSession。
 */
export function saveSession(root, key, input) {
  const { state, cores, meta } = input;
  const dir = dirFor(root, key);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = readStore(dir);
  const known = store ? store.byId : new Map();
  const ids = new Array(cores.length);
  const lines = [];
  for (let i = 0; i < cores.length; i++) {
    const m = cores[i];
    ids[i] = m.id;
    if (known.has(m.id)) continue;
    known.set(m.id, m);
    lines.push(JSON.stringify({ id: m.id, m: storable(m) }) + "\n");
  }
  const storeFile = path.join(dir, "messages.jsonl");
  if (lines.length > 0) {
    fs.appendFileSync(storeFile, lines.join(""), { mode: 0o600 });
    // 追加后缓存仍然有效：把刚写的这几条并进去，下一次读取只读文件尾
    storeCache.set(storeFile, { size: fs.statSync(storeFile).size, byId: known });
  }
  writeAtomic(path.join(dir, "history.json"), JSON.stringify({ ids, savedAt: Date.now() }));
  writeAtomic(path.join(dir, "state.json"), JSON.stringify(state));
  if (meta) {
    const text = JSON.stringify(meta);
    if (metaCache.get(dir) !== text) {
      writeAtomic(path.join(dir, "meta.json"), text);
      metaCache.set(dir, text);
    }
  }
  try {
    const now = new Date();
    fs.utimesSync(dir, now, now);
  } catch (e) {
    // 目录时间只用于过期清理，更新失败无妨
  }
}

/** 消息库里保存的字段：内核与工具执行需要的那几项 */
function storable(m) {
  return { id: m.id, role: m.role, contentType: m.contentType, text: m.text, toolName: m.toolName, toolCallId: m.toolCallId, input: m.input, opaque: m.opaque };
}

/** 记录一次响应实报的 token 数 */
export function saveUsage(dir, usage) {
  try {
    writeAtomic(path.join(dir, "usage.json"), JSON.stringify({ input: usage.input, output: usage.output, at: Date.now() }));
  } catch (e) {
    // 记不下就退回估算，不影响请求
  }
}

let lastGc = 0;
/** 元信息缓存：同一个会话的 meta.json 内容没变就不重写 */
const metaCache = new Map();

/** 清掉超过 maxAgeDays 天没活动的会话目录；每个进程至少间隔 10 分钟跑一次 */
export function collectSessionGarbage(root, maxAgeDays, now) {
  if (!(maxAgeDays > 0)) return 0;
  const t = typeof now === "number" ? now : Date.now();
  if (t - lastGc < 10 * 60 * 1000) return 0;
  lastGc = t;
  let removed = 0;
  let names;
  try {
    names = fs.readdirSync(root);
  } catch (e) {
    return 0;
  }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      if (t - fs.statSync(dir).mtimeMs > maxAgeDays * 24 * 60 * 60 * 1000) {
        resetSession(dir);
        removed++;
      }
    } catch (e) {
      // 单个目录处理失败不影响其余
    }
  }
  return removed;
}

/** 测试与诊断用：丢弃内存缓存 */
export function resetSessionCaches() {
  storeCache.clear();
  metaCache.clear();
  lastGc = 0;
}

export { initialAcpState, sessionKeyOf };
