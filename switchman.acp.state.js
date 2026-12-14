// 摘要内核的状态形状与块 id 分配。状态是一份纯 JSON，谁持有它谁就是「会话」：
// 网关钩子每个请求读写它，ZCode 插件的 MCP 服务在执行 compress 时也读写它。

import { hash64 } from "./switchman.hash.js";

/**
 * 压缩状态
 *   blocks       压缩块（含已失效的）
 *   messageRefs  byRaw: 消息 id → ref；byRef: ref → 消息 id。ref 形如 m00042，固定不动的消息是 "BLOCKED"
 *   tokenSnapshot ref → 首次见到的 token 数（标签里显示的数字，保证逐字节稳定）
 *   nudge        触发决策的锚点：上次 nudge 时的 token 数、各层的上次触发点
 *   usage        上一次响应实报的 token 数（网关侧写入）
 *   meta         会话级杂项（估算值顶替实测的轮数等）
 */
export function initialAcpState() {
  return {
    v: 1,
    blocks: [],
    messageRefs: { byRaw: {}, byRef: {} },
    tokenSnapshot: {},
    nudge: {
      lastPerMessageNudgeTokens: 0,
      lastNudgeShownTokens: 0,
      lastShownByTier: {},
      // 强制挂起锁：触发折叠后在未完成建块前持续保持非空，防止模型无视提示后上下文继续飙升
      pendingTier: null,
      pendingAttempts: 0,
    },
    stats: { tokensCompressed: 0, compressionCount: 0 },
    usage: null,
    meta: {},
    nextBlockId: 1,
  };
}

/** 状态文件是否是本内核认得的形状；不是就当新会话（宁可丢状态，不可带着错状态跑） */
export function isAcpState(s) {
  return (
    !!s &&
    typeof s === "object" &&
    !Array.isArray(s) &&
    s.v === 1 &&
    Array.isArray(s.blocks) &&
    !!s.messageRefs &&
    !!s.messageRefs.byRaw &&
    !!s.messageRefs.byRef &&
    typeof s.nextBlockId === "number"
  );
}

export function allocateBlockId(state) {
  const id = "b" + state.nextBlockId;
  state.nextBlockId += 1;
  return id;
}

export function blockById(state, blockId) {
  for (let i = 0; i < state.blocks.length; i++) if (state.blocks[i].blockId === blockId) return state.blocks[i];
  return undefined;
}

export function activeBlocks(state) {
  return state.blocks.filter((b) => b.active);
}

/** 被活动块覆盖的消息 id 集合 */
export function coveredMessageIds(state) {
  const covered = new Set();
  for (const b of state.blocks) {
    if (!b.active) continue;
    for (const id of b.effectiveMessageIds) covered.add(id);
  }
  return covered;
}

/**
 * 会话 id → 安全的目录名：只留字母数字和 - _ .，且不能以点开头；其余一律换成哈希。
 * 网关与 ZCode 插件都靠它定位同一个会话目录，所以只有这一份实现。返回 null 表示没有会话 id。
 */
export function sessionKeyOf(session) {
  const s = String(session === undefined || session === null ? "" : session).trim();
  if (s === "") return null;
  return /^[A-Za-z0-9_.-]{1,120}$/.test(s) && !s.startsWith(".") ? s : "s_" + hash64(s);
}
