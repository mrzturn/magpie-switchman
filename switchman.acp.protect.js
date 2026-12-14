// 软保护区：结尾哪些消息不许折（严格限制为末尾连续后缀，绝不在历史中段制造保护孤岛）。
//
//   规则 1  结尾至少 preserveRecentMessages 条可见消息
//   规则 2  从结尾往前累计到 preserveRecentTokens 为止
// 两者都为 0（默认）时不留保护尾巴，保证一次折叠覆盖固定前缀 + 已有折叠块之后的全部可折内容，
// 块后不留未压缩上下文，彻底消除「块插在前、尾留在后」造成的前缀缓存失效。
// 然后抬到原子层面：原子里只要有一条被保护，整个原子都保护——折叠只在原子边界落刀。

import { coveredMessageIds } from "./switchman.acp.state.js";
import { countMessageTokens, isSynthetic, numericRefOf } from "./switchman.acp.message.js";

/**
 * 返回 { refs: Set<ref>, atomProtected: boolean[]（按原子号） }
 * 仅从结尾往前形成连续保护后缀，绝不保护几十轮前的旧用户消息去切开前沿连续区间。
 */
export function computeProtection(messages, state, config, atomIds) {
  let atomCount = 0;
  for (let i = 0; i < atomIds.length; i++) if (atomIds[i] + 1 > atomCount) atomCount = atomIds[i] + 1;
  const atomProtected = new Array(atomCount).fill(false);
  const refs = new Set();
  if (!(config.preserveRecentMessages > 0) && !(config.preserveRecentTokens > 0)) {
    return { refs, atomProtected };
  }

  const covered = coveredMessageIds(state);
  const visible = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || isSynthetic(m) || covered.has(m.id)) continue;
    const ref = numericRefOf(state, m);
    if (!ref) continue;
    visible.push({ i, ref, tokens: countMessageTokens(m) });
  }

  // 规则 1：结尾 N 条
  if (config.preserveRecentMessages > 0) {
    const from = Math.max(0, visible.length - config.preserveRecentMessages);
    for (let k = from; k < visible.length; k++) refs.add(visible[k].ref);
  }
  // 规则 2：结尾累计 N token（往前扩，直到超过为止）
  if (config.preserveRecentTokens > 0) {
    let acc = 0;
    for (let k = visible.length - 1; k >= 0 && acc < config.preserveRecentTokens; k--) {
      refs.add(visible[k].ref);
      acc += visible[k].tokens;
    }
  }

  // 抬到原子层面：原子里只要有一条被保护，整个原子都保护
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    const ref = numericRefOf(state, m);
    if (ref && refs.has(ref)) atomProtected[atomIds[i]] = true;
  }
  return { refs, atomProtected };
}

/** 原子里是否有工具结果（有则是工具往返的一部分，不是用户回合的起点） */
export function atomHasToolResult(messages, atomIds, atom) {
  for (let i = 0; i < messages.length; i++) {
    if (atomIds[i] !== atom) continue;
    if (messages[i] && messages[i].contentType === "tool-result") return true;
  }
  return false;
}
