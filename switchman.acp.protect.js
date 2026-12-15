// 软保护区：结尾哪些消息不许折（严格限制为末尾连续后缀，绝不在历史中段制造保护孤岛）。
//
//   规则 1  结尾至少 preserveRecentMessages 条可见消息
//   规则 2  从结尾往前累计到 preserveRecentTokens 为止
//   规则 3  结尾最近 preserveRecentSteps 步（默认 3）：一步 = 模型一次输出所在的原子（思考 + 工具调用 + 工具结果），
//           从第 N 步的起点到消息末尾全部保护，夹在其中的用户消息与 system-reminder 也一并留下
// 三条规则都为 0 时不留保护尾巴，一次折叠覆盖固定前缀 + 已有折叠块之后的全部可折内容。
// 然后抬到原子层面：原子里只要有一条被保护，整个原子都保护——折叠只在原子边界落刀。

import { coveredMessageIds } from "./switchman.acp.state.js";
import { countMessageTokens, isSynthetic, numericRefOf } from "./switchman.acp.message.js";
import { isTextToolCall } from "./switchman.acp.textcall.js";

/**
 * 返回 { refs: Set<ref>, atomProtected: boolean[]（按原子号） }
 * 仅从结尾往前形成连续保护后缀，绝不保护几十轮前的旧用户消息去切开前沿连续区间。
 * metaToolNames（可选）：给了就把模型写成回复正文的工具调用当成不存在——它不是模型的一步，既不保护也不算步数，
 * 否则它一出现就把保护尾整体挪一步，补执行时摘要的范围就对不上前沿了。
 */
export function computeProtection(messages, state, config, atomIds, metaToolNames) {
  let atomCount = 0;
  for (let i = 0; i < atomIds.length; i++) if (atomIds[i] + 1 > atomCount) atomCount = atomIds[i] + 1;
  const atomProtected = new Array(atomCount).fill(false);
  const refs = new Set();
  if (!(config.preserveRecentSteps > 0) && !(config.preserveRecentMessages > 0) && !(config.preserveRecentTokens > 0)) {
    return { refs, atomProtected };
  }

  const covered = coveredMessageIds(state);
  const visible = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || isSynthetic(m) || covered.has(m.id)) continue;
    const ref = numericRefOf(state, m);
    if (!ref) continue;
    if (isTextToolCall(m, metaToolNames)) continue;
    visible.push({ i, ref, tokens: countMessageTokens(m) });
  }

  // 规则 3：结尾最近 N 步（从第 N 步起到末尾全部保护）
  if (config.preserveRecentSteps > 0) {
    const from = recentStepsFrom(messages, atomIds, visible, config.preserveRecentSteps);
    for (let k = from; k < visible.length; k++) refs.add(visible[k].ref);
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

/**
 * 从结尾往前数 N 步，返回这一步在 visible 里的起始下标；不足 N 步时返回 0（已有的步全部保护）。
 * 一步 = 含可见 assistant 消息的原子：四协议适配器都把模型输出归一成 role "assistant"，
 * 工具结果虽是 role "user"，但靠 toolCallId 并进同一原子。compress 元调用与首条固定消息是 BLOCKED
 * （没有数字 ref，进不了 visible），天然不计为步。只看可见消息，所以已被摘要块盖住的步也不数。
 */
export function recentStepsFrom(messages, atomIds, visible, steps) {
  const isStep = new Set();
  for (let k = 0; k < visible.length; k++) {
    if (messages[visible[k].i].role === "assistant") isStep.add(atomIds[visible[k].i]);
  }
  let seen = 0;
  for (let k = visible.length - 1; k >= 0; k--) {
    const atom = atomIds[visible[k].i];
    if (k + 1 < visible.length && atomIds[visible[k + 1].i] === atom) continue; // 同一步只数一次
    if (!isStep.has(atom)) continue;
    if (++seen < steps) continue;
    let first = k; // 回退到这一步在 visible 里的第一条
    while (first > 0 && atomIds[visible[first - 1].i] === atom) first--;
    return first;
  }
  return 0;
}

/** 原子里是否有工具结果（有则是工具往返的一部分，不是用户回合的起点） */
export function atomHasToolResult(messages, atomIds, atom) {
  for (let i = 0; i < messages.length; i++) {
    if (atomIds[i] !== atom) continue;
    if (messages[i] && messages[i].contentType === "tool-result") return true;
  }
  return false;
}
