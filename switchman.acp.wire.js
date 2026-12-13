// 线协议适配的公共骨架：按视图把消息列表重新拼起来（chat / responses / gemini 共用）。
//
// 四个协议对「消息」「块」「角色」的叫法不同，但写回时要解决的问题完全一样：
//   - 被标签或换成指针的块要改写，没动的块原样保留；
//   - 被块盖住的消息不再发送；
//   - 摘要与 nudge 是合成的 user 内容，要并入相邻的 user 消息，不制造出相邻的两条 user 消息；
//   - 两条 assistant 消息变成相邻（中间的 user 消息被折掉了）时，补一条最短的 user 消息隔开。
// 所以这里只写一遍流程，协议相关的读写通过一组回调交给各适配器。

/** 视图条目要写回的文本：标签 + 正文 */
const textOf = (item) => (item.tag || "") + item.text;

/**
 * @param p 协议回调：
 *   cloneBody(body)              深拷贝请求体
 *   messagesOf(out)              取出消息数组
 *   commit(out, list)            写回新的消息数组
 *   role(m)                      归一化的角色：user / assistant / system
 *   applyItem(m, slot, item)     把视图里的一条写进消息（标签、指针）
 *   keepMessage(m, keptList)     构造只保留指定内容的一条消息
 *   mergeUser(prev, msg)         把 msg 的内容并进 prev（两者都是 user）
 *   synthesized(text)            承载摘要 / nudge 的 user 消息
 *   filler()                     最短的 user 消息
 */
export function assemble(body, cores, slots, view, extra, p) {
  const out = p.cloneBody(body);
  const src = p.messagesOf(out);
  const bySrc = new Map();
  for (let i = 0; i < view.length; i++) if (view[i].src !== undefined) bySrc.set(view[i].src, view[i]);

  // 每条原始消息里留下来的内容
  const kept = new Map(); // 消息下标 → [{ slot, item }]
  for (let i = 0; i < cores.length; i++) {
    const item = bySrc.get(i);
    if (!item) continue;
    const s = slots[i];
    if (!kept.has(s.msg)) kept.set(s.msg, []);
    kept.get(s.msg).push({ slot: s, item });
  }
  for (const list of kept.values()) for (const it of list) p.applyItem(src[it.slot.msg], it.slot, it.item);

  const result = [];
  let lastSrc = -1;
  /**
   * @param msg      要放进去的消息
   * @param synthetic 是否是合成内容（摘要 / nudge）
   * 合成的 user 内容并入前一条 user 消息，不新增消息；两条原始的 user 消息之间则保持原样——
   * 它们本来就是客户端发来的形态，合并它们只会白白改写请求体、打掉前缀缓存。
   */
  const push = (msg, synthetic) => {
    const prev = result[result.length - 1];
    if (!prev) {
      result.push(msg);
      return;
    }
    const a = p.role(prev);
    const b = p.role(msg);
    if (synthetic && a === "user" && b === "user") {
      p.mergeUser(prev, msg);
      return;
    }
    if (a === "assistant" && b === "assistant") result.push(p.filler());
    result.push(msg);
  };
  for (let i = 0; i < view.length; i++) {
    const item = view[i];
    if (item.synthetic === "summary") {
      push(p.synthesized(item.text), true);
      continue;
    }
    if (item.synthetic === "nudge") continue; // nudge 永远在最后
    const s = slots[item.src];
    if (lastSrc === s.msg) continue; // 这条消息已经在视图里了
    lastSrc = s.msg;
    push(p.keepMessage(src[s.msg], kept.get(s.msg)), false);
  }
  if (extra && typeof extra.nudgeText === "string" && extra.nudgeText !== "") push(p.synthesized(extra.nudgeText), true);
  p.commit(out, result);
  return out;
}

/** 由内容算出稳定的消息 id：同一内容每次得到同一个 id，重复内容按出现次序加序号 */
export function makeIdFactory() {
  const seen = new Map();
  return (seed) => {
    const base = "h_" + hash64(seed);
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return n === 0 ? base : base + "_" + n;
  };
}

import { hash64 } from "./switchman.hash.js";

/** 工具调用参数：JSON 字符串 → 对象；解析不了时用 { raw } 包一层（绝不丢内容） */
export function parseCallArgs(args) {
  if (args && typeof args === "object") return args;
  if (typeof args !== "string" || args === "") return {};
  try {
    const v = JSON.parse(args);
    return v && typeof v === "object" && !Array.isArray(v) ? v : { value: v };
  } catch (e) {
    return { raw: args };
  }
}

export { textOf };
