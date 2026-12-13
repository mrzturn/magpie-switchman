// 软保护区：结尾哪些消息不许折（对应 bili 的 computeProtectedRefs）。
//
//   规则 1  结尾至少 preserveRecentMessages 条可见消息
//   规则 2  从结尾往前累计到 preserveRecentTokens 为止
//   规则 3  最后一条用户回合的起点（用户真正说的话永远可见）
// 然后抬到原子层面：原子里只要有一条被保护，整个原子都保护——
// 折叠只在原子边界落刀，半个受保护的原子只会让范围在应用时被截断。

import { coveredMessageIds } from "./switchman.acp.state.js";
import { countMessageTokens, isSynthetic, numericRefOf } from "./switchman.acp.message.js";

/**
 * 返回 { refs: Set<ref>, atomProtected: boolean[]（按原子号）, visibleTokens }
 * visibleTokens 是规则 1/2 所依据的可见消息总量（已折进块里的不算）。
 */
export function computeProtection(messages, state, config, atomIds) {
  const covered = coveredMessageIds(state);
  const refs = new Set();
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
  // 规则 3：最后一个用户回合的起点
  if (config.preserveRecentMessages > 0) {
    for (let k = visible.length - 1; k >= 0; k--) {
      const m = messages[visible[k].i];
      if (m.role === "user" && m.contentType === "text" && !atomHasToolResult(messages, atomIds, atomIds[visible[k].i])) {
        refs.add(visible[k].ref);
        break;
      }
    }
  }

  // 抬到原子层面
  let atomCount = 0;
  for (let i = 0; i < atomIds.length; i++) if (atomIds[i] + 1 > atomCount) atomCount = atomIds[i] + 1;
  const atomProtected = new Array(atomCount).fill(false);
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
