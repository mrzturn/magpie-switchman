// 每请求处理：把「客户端发来的完整历史 + 压缩状态」变成「发给模型的视图」（对应 bili 的 processTurn）。
//
// 处理顺序（每一步都只依赖消息列表与状态，所以同一份输入永远得到同一份输出——前缀缓存的前提）：
//   1. assign-refs   新消息领 ref；首次见到时记下它的 token 数（标签里的数字从此不变）
//   2. 保护与推荐   算出软保护区、可压缩区间
//   3. 视图          被活动块覆盖的消息从视图里拿掉，换成一条摘要消息；
//                    旧的 compress 调用换成短指针（摘要已在块里，不必重复出现）；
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
import { RETIRED_MARK, parseHeader } from "./switchman.acp.parse.js";

export const SUMMARY_HEADER = "[Compressed conversation section]";
export { RETIRED_MARK };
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
  const protection = computeProtection(messages, state, config, atomIds);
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
  // compress 调用：摘要已由块渲染，调用参数换成短指针，不在上下文里重复占一份；
  // 只有没有对应块的最新一次调用（失败或待定）原样保留，模型可以据此重试
  const isCompressCall = (m) => m.contentType === "tool-call" && metaToolNames.has(m.toolName);
  let latestAny = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (isCompressCall(m)) latestAny = callKeyOf(m.input);
  }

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
    if (!m || isSynthetic(m)) continue;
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
      // 没有 ref 的消息（system、图片、固定不动的首条消息、compress 调用）：原样进视图，不计入可压缩量
      const plain = withSrc(m, i);
      rewriteCompressCall(plain, m, state, latestAny, isCompressCall);
      view.push(plain);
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
 * 块记住「我是哪次调用创建的」，视图里的旧调用才能换成短指针。
 */
export function callKeyOfContent(input) {
  const c = input && typeof input === "object" ? input.content : input;
  return "c_" + hash64(typeof c === "string" ? c : JSON.stringify(c === undefined ? null : c));
}

const callKeyOf = (input) => callKeyOfContent(input);

/**
 * compress 调用：参数里的摘要换成短指针（摘要本身由块渲染，不必重复出现）。
 * 只有还没有对应块的最新一次调用（失败或待定）原样保留，模型可以据此重试。
 */
function rewriteCompressCall(out, m, state, latestAny, isCompressCall) {
  if (!isCompressCall(m)) return;
  const key = callKeyOf(m.input);
  const mine = state.blocks.filter((b) => b.callKey === key);
  if (mine.length === 0 && key === latestAny) return;
  const target = mine.length > 0 ? "summary kept in block " + mine.map((b) => b.blockId).join(", ") : "failed: no block was created";
  out.inputOverride = Object.assign({}, m.input, { content: retiredContentOf(m.input, target) });
}

/**
 * 旧调用换成短指针时保留它首行的范围头：模型写新调用时照着最近的例子学，
 * 所以例子必须始终示范正确格式（否则一次失败之后，后面的调用会连着抄指针、连着失败）。
 * 摘要本身换掉——它由块渲染，不必在调用参数里重复出现。
 */
function retiredContentOf(input, target) {
  const c = input && typeof input === "object" ? input.content : input;
  let head = "";
  if (typeof c === "string") {
    const nl = c.indexOf("\n");
    const line = (nl < 0 ? c : c.slice(0, nl)).trim();
    if (line.length > 0 && line.length <= 200 && parseHeader(line)) head = line + "\n";
  }
  return head + RETIRED_MARK + " — " + target + ". Use acp_status / decompress to recall.";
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
