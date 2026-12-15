// 每请求处理：把「客户端发来的完整历史 + 压缩状态」变成「发给模型的视图」（对应 bili 的 processTurn）。
//
// 处理顺序（每一步都只依赖消息列表与状态，所以同一份输入永远得到同一份输出——前缀缓存的前提）：
//   1. assign-refs   新消息领 ref；首次见到时记下它的 token 数（标签里的数字从此不变）
//   2. 保护与推荐   算出软保护区、可压缩区间
//   3. 视图          被活动块覆盖的消息从视图里拿掉，换成一条摘要消息；
//                    已完成的 compress 轮（写摘要的思考 + 调用 + 结果）整个退出，摘要块之间不留缝；
//                    模型写成回复正文的 compress 调用也退出（它不是真的调用）；
//                    给可见消息加 <acp> 标签
//   4. 决策          要不要发 nudge、发哪一层；发就盖戳并追加在视图末尾
//
// 这个模块不碰任何 I/O：状态的落盘由网关侧负责，ZCode 插件执行工具时读写同一份状态。

import { assignRefs, refToIndex, indexToRef } from "./switchman.acp.refs.js";
import { activeBlocks } from "./switchman.acp.state.js";
import { computeAtomIds } from "./switchman.acp.atoms.js";
import { computeProtection } from "./switchman.acp.protect.js";
import { buildCompressibleRanges } from "./switchman.acp.recommend.js";
import { decideNudge, stampNudgeShown, rideDownStamps, resolvePrompts, countSummaryTokens } from "./switchman.acp.nudge.js";
import { resolveGrowthTokens } from "./switchman.acp.config.js";
import { hash64 } from "./switchman.hash.js";
import { countMessageTokens, numericRefOf, isSynthetic, isUnfoldableCore } from "./switchman.acp.message.js";
import { isTextToolCall } from "./switchman.acp.textcall.js";

export const SUMMARY_HEADER = "[Compressed conversation section]";
/** decompress 一次最多回显这么多字符（约 6K token）：再大就该按更窄的范围分次取 */
export const DECOMPRESS_MAX_CHARS = 24000;

function formatK(n) {
  return n >= 10000 ? Math.round(n / 1000) + "K" : String(Math.round(n));
}

/** 摘要消息的文本 */
export function renderSummaryText(block) {
  return block.topic ? SUMMARY_HEADER + " — " + block.topic + "\n" + block.summary : SUMMARY_HEADER + "\n" + block.summary;
}

/** 首条用户消息的下标（pinFirst 时它固定不动） */
function firstUserIndex(messages) {
  for (let i = 0; i < messages.length; i++) if (messages[i] && messages[i].role === "user") return i;
  return -1;
}

/**
 * 一步到位的每请求处理。
 * input: { messages, state, config, limit, tokenCount, tokenCountSource, compressToolName, injectNudge }
 *   tokenCount/tokenCountSource 省略时用视图估算。
 * 返回 { view, decision, ranges, contextTokens, tokenCountSource, changed, breakdown }。
 * view 是核心消息列表，每条带 src（在原列表里的下标）或 synthetic（"summary" | "nudge"）。
 */
export function processTurn(input) {
  const { messages, state, config } = input;
  const metaToolNames = new Set(input.compressToolName ? [input.compressToolName] : []);
  let changed = false;

  // —— 1. refs ——
  const pinned = config.pinFirst ? firstUserIndex(messages) : -1;
  const added = assignRefs(messages, state, (i, m) => i === pinned || isUnfoldableCore(m, metaToolNames));
  if (added > 0) changed = true;
  const snapshot = state.tokenSnapshot;
  for (let i = 0; i < messages.length; i++) {
    const ref = numericRefOf(state, messages[i]);
    if (ref && snapshot[ref] === undefined) {
      snapshot[ref] = countMessageTokens(messages[i]);
      changed = true;
    }
  }

  // —— 2. 保护与推荐 ——
  const atomIds = computeAtomIds(messages);
  const protection = computeProtection(messages, state, config, atomIds, metaToolNames);
  const step = resolveGrowthTokens(input.limit, config);
  const ranges = buildCompressibleRanges(messages, state, config, { atomIds, protection, metaToolNames, mergeThresholdTokens: step });

  // —— 3. 视图（不含 nudge）——
  const built = buildView(messages, state, config, metaToolNames, protection);
  const view = built.view;

  // token 数：优先用上一次响应实报的数（网关写进 state.usage），没有才估算
  let tokenCount = typeof input.tokenCount === "number" && input.tokenCount > 0 ? Math.round(input.tokenCount) : 0;
  let tokenCountSource = tokenCount > 0 ? input.tokenCountSource || "usage" : "estimate";
  if (tokenCount <= 0) {
    tokenCount = built.breakdown.text + built.breakdown.tool + built.breakdown.summaries + built.breakdown.reasoning;
  }

  // 第一份实测读数到达时，把基线从估算值重新锚定到实测值。
  // 估算只量得到消息体，量不到系统提示和工具声明——那部分在 ZCode 这类客户端里开场就有七八万 token，
  // 不换锚的话第一份实测读数会被当成「一夜之间长了几万」，误触发 nudge。
  // 会话本来就是从实测读数起步的（基线还是 0）则不动：冷启动判断要看「基线还是 0」。
  if (tokenCountSource === "usage" && state.meta.baselineSource !== "usage") {
    if (state.nudge.lastPerMessageNudgeTokens > 0) {
      state.nudge.lastPerMessageNudgeTokens = tokenCount;
      if (state.nudge.lastNudgeShownTokens > 0 && state.nudge.lastNudgeShownTokens < tokenCount) state.nudge.lastNudgeShownTokens = tokenCount;
    }
    state.meta.baselineSource = "usage";
    changed = true;
  }

  // —— 4. 决策与 nudge ——
  // 先决策、后下移戳记：冷启动判断要看「基线还是 0」这个事实，下移会把基线钉在本轮水位上
  const decision = decideNudge({
    config,
    state,
    limit: input.limit,
    tokenCount,
    tokenCountSource,
    effectiveRanges: ranges.effective,
  });
  if (rideDownStamps(state, tokenCount)) changed = true;
  decision.breakdown.growth = Math.max(0, decision.growthSinceReference);
  // 视图各部分的 token（系统提示不在消息里，量不到，记 0）
  decision.breakdown.system = 0;
  decision.breakdown.tool = built.breakdown.tool;
  decision.breakdown.summaries = built.breakdown.summaries;
  decision.breakdown.text = built.breakdown.text + built.breakdown.reasoning;
  decision.compressibleRanges = ranges.compressible;
  decision.frontier = ranges.frontier || null;
  decision.protectedRanges = built.protectedRanges;
  decision.activeBlocks = activeBlocks(state);
  decision.prompts = resolvePrompts(config);

  // 若挂起锁对应的层已无可折目标（例如已通过外部或展开调整），及时清除挂起锁
  if (!decision.shouldInject && state.nudge.pendingTier) {
    state.nudge.pendingTier = null;
    state.nudge.pendingAttempts = 0;
    changed = true;
  }

  // 盖戳：整体锚点 + 该层的锚点 + 强制挂起锁
  if (decision.shouldInject && input.injectNudge !== false) {
    stampNudgeShown(state, tokenCount, decision.tier);
    changed = true;
    view.push({ id: "nudge_" + tokenCount + "_" + decision.tier, role: "user", contentType: "text", text: "", synthetic: "nudge", decision });
  }

  return { view, decision, ranges, contextTokens: tokenCount, tokenCountSource, changed, breakdown: built.breakdown };
}

function buildView(messages, state, config, metaToolNames, protection) {
  const live = activeBlocks(state);
  // 消息 id → 覆盖它的活动块
  const ownerOf = new Map();
  for (const b of live) for (const id of b.effectiveMessageIds) if (!ownerOf.has(id)) ownerOf.set(id, b);
  const indexOf = new Map();
  for (let i = 0; i < messages.length; i++) indexOf.set(messages[i].id, i);
  // 每个活动块：在它第一条还在请求里的消息处渲染摘要
  const renderAt = new Map();
  const unplaced = [];
  for (const b of live) {
    let at = -1;
    for (const id of b.effectiveMessageIds) {
      const i = indexOf.get(id);
      if (i !== undefined) {
        at = i;
        break;
      }
    }
    if (at < 0) unplaced.push(b);
    else renderAt.set(at, (renderAt.get(at) || []).concat(b));
  }
  // 已完成的 compress 轮整个退出视图：摘要已由块渲染，留下的调用、结果和写摘要的思考只会成为块之间的缝
  const dropped = droppedCompressTurns(messages, metaToolNames, state);

  const view = [];
  const breakdown = { system: 0, tool: 0, summaries: 0, text: 0, reasoning: 0 };
  const protectedRanges = [];
  let run = null;
  const closeRun = () => {
    if (run) protectedRanges.push(run);
    run = null;
  };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || isSynthetic(m) || dropped.has(m.id)) continue;
    const blocksHere = renderAt.get(i);
    if (blocksHere) {
      closeRun();
      for (const b of blocksHere) {
        const text = renderSummaryText(b);
        // at：摘要画在第 i 条消息的位置上，写回线协议时据此决定它落在哪些消息之间
        view.push({ id: "summary_" + b.blockId, role: "user", contentType: "text", text, synthetic: "summary", blockId: b.blockId, at: i });
        breakdown.summaries += countSummaryTokens(text);
      }
    }
    const ref = numericRefOf(state, m);
    if (ownerOf.has(m.id)) {
      closeRun(); // 被块覆盖：不进视图
      continue;
    }
    if (!ref) {
      // 没有 ref 的消息（system、图片、固定不动的首条消息、还没有对应块的 compress 调用）：原样进视图，不计入可压缩量
      view.push(withSrc(m, i));
      continue;
    }
    // 受保护的可折消息连成一段，记进保护区清单（nudge 里标成 protected）；遇到可折的消息才断开
    if (!protection.refs.has(ref)) closeRun();
    const tokens = countMessageTokens(m);
    if (m.contentType === "tool-result") breakdown.tool += tokens;
    else if (m.contentType === "reasoning") breakdown.reasoning += tokens;
    else breakdown.text += tokens;

    const out = withSrc(m, i);
    if (config.injectRefs && (m.contentType === "text" || m.contentType === "tool-result")) {
      const shown = state.tokenSnapshot[ref] !== undefined ? state.tokenSnapshot[ref] : tokens;
      const type = m.contentType === "tool-result" ? m.toolName || "tool" : m.role;
      out.tag = '<acp tokens="' + formatK(shown) + '" type="' + type + '">' + ref + "</acp>\n";
    }
    view.push(out);
    if (protection.refs.has(ref)) {
      if (!run) run = { startRef: ref, endRef: ref, startIndex: i, endIndex: i, count: 0, tokens: 0 };
      run.endRef = ref;
      run.endIndex = i;
      run.count++;
      run.tokens += tokens;
    }
  }
  closeRun();

  // 覆盖的消息一条都不在请求里（宿主自己裁掉了历史）：摘要按 ref 序号插回原位
  for (const b of unplaced) {
    const end = refToIndex(b.endRef) || 0;
    let at = view.length;
    for (let k = 0; k < view.length; k++) {
      const r = view[k].tag ? view[k].tag.match(/>(m\d+)</) : null;
      if (r && (refToIndex(r[1]) || 0) > end) {
        at = k;
        break;
      }
    }
    view.splice(at, 0, { id: "summary_" + b.blockId, role: "user", contentType: "text", text: renderSummaryText(b), synthetic: "summary", blockId: b.blockId });
  }
  return { view, breakdown, protectedRanges };
}

/**
 * 一次 compress 调用的身份：它 content 参数的哈希。
 * 请求里拿不到工具调用的 ID（那只在客户端钩子里有），但调用参数是确定的——
 * 块记住「我是哪次调用创建的」，视图才能认出哪些 compress 轮已经完成。
 */
export function callKeyOfContent(input) {
  const c = input && typeof input === "object" ? input.content : input;
  return "c_" + hash64(typeof c === "string" ? c : JSON.stringify(c === undefined ? null : c));
}

const callKeyOf = (input) => callKeyOfContent(input);

/**
 * 要退出视图的 compress 轮：返回这些核心消息的 id 集合。
 * 一次 compress 调用在两种情况下整轮退出：摘要已由块承接（块的 callKey 与它相同），或它已被更新的一次调用取代。
 * 只有还没有对应块的最新一次调用（失败或待定）留着，模型可以据此重试。
 * 正文形式的调用（模型把 `compress({...})` 写成了回复正文，见 switchman.acp.textcall.js）一律退出：
 * 它不是真的调用，留在视图里只会被下一轮照着模仿；补执行与它退不退出无关，由网关在 processTurn 之后处理。
 * 一轮 = 调用 + 它的结果 + 这一轮写摘要的思考。调用与结果一定一起退出，不会留下没有结果的调用。
 * 思考只在不妨碍别人的前提下退出：
 *   - 只退与调用同属一段连续 assistant 核心的 reasoning（Anthropic 的 thinking 块、Chat 的 reasoning_content、
 *     Gemini 未带签名的 thought、Responses 的 reasoning 条目）；
 *   - 这一段里还有别的调用留在视图（普通工具调用、待重试的 compress 调用）时思考不动——
 *     带工具调用的 assistant 轮必须带着自己的思考（Anthropic 的签名思考、Responses 的 reasoning 条目）。
 * activeIds 给定时只认这些块的 callKey（面板重建历史步时传那一步的活动块）；不给 = 全部块。
 */
export function droppedCompressTurns(messages, metaToolNames, state, activeIds) {
  const isCompressCall = (m) => m.contentType === "tool-call" && metaToolNames.has(m.toolName);
  const isTextCall = (m) => isTextToolCall(m, metaToolNames);
  const isDraft = (m) => m.role === "assistant" && (m.contentType === "reasoning" || (m.contentType === "opaque" && m.opaque === "reasoning"));
  const retiredKeys = new Set();
  for (const b of (state && Array.isArray(state.blocks) ? state.blocks : [])) {
    if (b && b.callKey && (!activeIds || activeIds.has(b.blockId))) retiredKeys.add(b.callKey);
  }
  const calls = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    if (isCompressCall(m)) calls.push({ i, m, key: callKeyOf(m.input), gone: false });
    else if (isTextCall(m)) calls.push({ i, m, key: null, gone: true, text: true });
  }
  // 最后一次真实调用：有块承接才退出；更早的调用：已被取代，一律退出（正文形式的调用在上面已经标了 gone）
  calls.forEach((c, k) => {
    if (!c.text) c.gone = k < calls.length - 1 || retiredKeys.has(c.key);
  });
  const goneIds = new Set();
  for (const c of calls) if (c.gone) goneIds.add(c.m.id);

  const dropped = new Set();
  for (const c of calls) {
    if (!c.gone) continue;
    dropped.add(c.m.id);
    if (!c.text) {
      for (let j = 0; j < messages.length; j++) {
        const r = messages[j];
        if (r && r.role !== "assistant" && r.toolCallId === c.m.toolCallId && (r.contentType === "tool-result" || r.opaque === "tool_result")) dropped.add(r.id);
      }
    }
    // 这一段 assistant 核心的范围：一条消息里的各块在 cores 里连续，Responses 的相邻条目也是
    let a = c.i;
    let b = c.i;
    while (a > 0 && messages[a - 1] && messages[a - 1].role === "assistant") a--;
    while (b + 1 < messages.length && messages[b + 1] && messages[b + 1].role === "assistant") b++;
    let shared = false;
    for (let j = a; j <= b; j++) {
      const x = messages[j];
      if (x && x.contentType === "tool-call" && !goneIds.has(x.id)) shared = true;
    }
    if (shared) continue;
    for (let j = a; j <= b; j++) if (isDraft(messages[j])) dropped.add(messages[j].id);
  }
  return dropped;
}

/** 视图里的一条消息：原样带上它在原列表里的下标 */
function withSrc(m, i) {
  const out = { id: m.id, role: m.role, contentType: m.contentType, text: m.text, src: i };
  if (m.toolName !== undefined) out.toolName = m.toolName;
  if (m.toolCallId !== undefined) out.toolCallId = m.toolCallId;
  if (m.input !== undefined) out.input = m.input;
  if (m.opaque !== undefined) out.opaque = m.opaque;
  return out;
}

/**
 * 取回被折叠的原文（decompress 工具）：只读，不改任何状态，对前缀缓存安全。
 *   { blockId }               这个块盖住的全部内容
 *   { startId, endId }        这段 ref 对应的消息原文（不论是否已被折叠）
 * 回显超过 DECOMPRESS_MAX_CHARS 时截断，并说明截到哪个 ref。
 */
export function collectContent(messages, state, options) {
  const opts = options || {};
  const items = [];
  if (opts.blockId) {
    const b = state.blocks.find((x) => x.blockId === opts.blockId);
    if (!b) return { ok: false, text: "Unknown block " + opts.blockId + ". Run acp_status to see the block ledger." };
    const byId = new Map(messages.map((m) => [m.id, m]));
    for (const id of b.effectiveMessageIds) {
      const m = byId.get(id);
      if (m) items.push({ m, ref: numericRefOf(state, m) });
    }
    if (items.length === 0) {
      return { ok: false, text: `Block ${opts.blockId} covers messages that are no longer in the current history; only its summary is available:\n\n${renderSummaryText(b)}` };
    }
  } else {
    const lo = refToIndex(opts.startId);
    const hi = refToIndex(opts.endId);
    if (lo === null) return { ok: false, text: 'decompress needs a blockId ("b3") or a message range (startId / endId).' };
    const a = Math.min(lo, hi === null ? lo : hi);
    const c = Math.max(lo, hi === null ? lo : hi);
    for (const m of messages) {
      const ref = numericRefOf(state, m);
      const n = refToIndex(ref);
      if (n !== null && n >= a && n <= c) items.push({ m, ref });
    }
    if (items.length === 0) return { ok: false, text: `No messages with refs in ${opts.startId}–${opts.endId}.` };
  }
  items.sort((x, y) => (refToIndex(x.ref) || 0) - (refToIndex(y.ref) || 0));
  const parts = [];
  let chars = 0;
  let cutAt = null;
  for (let i = 0; i < items.length; i++) {
    const { m, ref } = items[i];
    const body = m.text || (m.opaque ? "<non-text content>" : "");
    const part = `[${ref || "·"} ${m.role}${m.toolName ? " " + m.toolName : ""}]\n${body}`;
    if (chars + part.length > DECOMPRESS_MAX_CHARS) {
      cutAt = ref;
      parts.push(`[… truncated at ${ref}: ${items.length - i} more message(s). Call decompress again with startId ${ref} to continue.]`);
      break;
    }
    parts.push(part);
    chars += part.length;
  }
  return { ok: true, text: parts.join("\n\n"), count: items.length, truncated: cutAt !== null };
}
