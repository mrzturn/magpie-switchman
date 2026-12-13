// 线协议适配的公共骨架：按视图把消息列表重新拼起来（四个协议共用）。
//
// 四个协议对「消息」「块」「角色」的叫法不同，但写回时要解决的问题完全一样：
//   - 被标签或换成指针的块要改写，没动的块原样保留；不透明块（图片、签名…）从不改写；
//   - 被块盖住的消息不再发送；
//   - 摘要与 nudge 是合成的 user 内容。要求角色交替的协议（strict）把它并进相邻的 user 消息，
//     不制造出相邻的两条 user 消息；
//   - 两条 assistant 消息变成相邻（中间的 user 消息被折掉了）时，strict 协议补一条最短的 user 消息隔开；
//   - Responses 的 input 是平坦条目列表，不要求交替：合成内容只在前面正好是 user message 时才并入，
//     工具调用、工具结果各是独立条目，既不合并也不改写。
// 所以这里只写一遍流程，协议相关的读写通过一组回调交给各适配器。

/** 视图条目要写回的文本：标签 + 正文 */
const textOf = (item) => (item.tag || "") + item.text;

/**
 * @param p 协议回调：
 *   role(m)                      归一化的角色：user / assistant / system / tool
 *   strict                       true = 要求角色交替（合并相邻 user、隔开相邻 assistant）
 *   cloneBody(body)              深拷贝请求体
 *   messagesOf(out)              取出消息数组
 *   commit(out, list)            写回新的消息数组
 *   applyItem(m, slot, item)     把视图里的一条写进消息（标签、指针）；不透明块不会被送进来
 *   keepMessage(m, keptList)     构造只保留指定内容的一条消息
 *   mergeUser(prev, msg)         把 msg 的内容并进 prev（两者都是 user）
 *   synthesized(text)            承载摘要 / nudge 的 user 消息
 *   filler()                     最短的 user 消息（只在 strict 下使用）
 */
export function assemble(body, cores, slots, view, extra, p) {
  const out = p.cloneBody(body);
  const src = p.messagesOf(out);
  const bySrc = new Map();
  for (let i = 0; i < view.length; i++) if (view[i].src !== undefined) bySrc.set(view[i].src, view[i]);

  // 每条原始消息里留下来的内容（不透明块也记在这里：各协议的 keepMessage 据此把它们留在消息里）
  const kept = new Map(); // 消息下标 → [{ slot, item }]
  for (let i = 0; i < cores.length; i++) {
    const item = bySrc.get(i);
    if (!item) continue;
    const s = slots[i];
    if (!kept.has(s.msg)) kept.set(s.msg, []);
    kept.get(s.msg).push({ slot: s, item });
  }
  for (const list of kept.values()) for (const it of list) if (it.item.contentType !== "opaque") p.applyItem(src[it.slot.msg], it.slot, it.item);

  const result = [];
  let last = null; // result 里最后一条消息的 { role, synthetic, orig }；orig 是它在原请求里的下标，合成消息为 -1
  /**
   * @param msg  要放进去的消息
   * @param info { synthetic, orig }
   */
  const push = (msg, info) => {
    const prev = result[result.length - 1];
    const role = p.role(msg);
    if (prev) {
      const bothUser = last.role === "user" && role === "user";
      // strict：只要有一方是合成的，或两条原始 user 因折叠而不再原本相邻，就必须并成一条；
      //         客户端原本就相邻的两条 user 保持原样——合并它们只会白白改写请求体、打掉前缀缓存。
      // 非 strict：只有合成内容才并入前一条 user，原始条目一律各走各的。
      const merge = p.strict ? bothUser && (info.synthetic || last.synthetic || info.orig !== last.orig + 1) : bothUser && info.synthetic;
      if (merge) {
        p.mergeUser(prev, msg);
        return;
      }
      // 两条 assistant 挨在一起，而且不是客户端原本就相邻的（中间的 user 被折掉了）：补一条最短的 user 消息隔开
      if (p.strict && last.role === "assistant" && role === "assistant" && info.orig !== last.orig + 1) {
        result.push(p.filler());
        last = { role: "user", synthetic: true, orig: -1 };
      }
    }
    result.push(msg);
    last = { role, synthetic: info.synthetic, orig: info.orig };
  };

  // 有核心消息、却一条都不在视图里 = 被块盖住，不发送。
  // 压根不产生核心消息的消息（没有可识别的内容，比如 Chat 里 content 为 null 且没有 tool_calls 的 assistant）
  // 原样放行——不能因为视图里没有它就把它丢掉。
  const hasCores = new Set(slots.map((s) => s.msg));
  let cursor = -1; // 已经走过的最后一条原始消息下标
  const walkTo = (mi) => {
    while (cursor + 1 < mi) {
      cursor++;
      if (hasCores.has(cursor)) continue;
      push(src[cursor], { synthetic: false, orig: cursor });
    }
  };

  for (let i = 0; i < view.length; i++) {
    const item = view[i];
    if (item.synthetic === "summary") {
      // 摘要画在它盖住的第一条消息的位置上：排在那条消息之前、且不产生核心消息的消息仍然在它前面。
      // at 是核心消息的下标，要先换成线协议消息的下标：一条消息里有多个块时核心下标会超过消息总数，
      // 直接拿它当消息下标走，游标会走到不存在的消息上
      if (item.at !== undefined && slots[item.at]) walkTo(slots[item.at].msg);
      push(p.synthesized(item.text), { synthetic: true, orig: -1 });
      continue;
    }
    if (item.synthetic === "nudge") continue; // nudge 永远在最后
    const s = slots[item.src];
    if (cursor === s.msg) continue; // 这条消息已经在视图里了
    walkTo(s.msg);
    cursor = s.msg;
    push(p.keepMessage(src[s.msg], kept.get(s.msg)), { synthetic: false, orig: s.msg });
  }
  walkTo(src.length);
  const nudge = extra && typeof extra.nudgeText === "string" ? extra.nudgeText : "";
  if (nudge !== "") push(p.synthesized(nudge), { synthetic: true, orig: -1 });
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
