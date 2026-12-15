// 网关侧的摘要压缩接线（每请求处理）。只被 Bun 钩子调用；不碰 magpie 的 ctx 形状以外的任何宿主细节。
//
// 一个请求的处理顺序：
//   1. 认工具：请求里声明了 compress 及其同前缀的同伴工具，才说明客户端装了配套插件，启用摘要模式
//   2. CCR 折叠：超长工具结果先换成占位符（与原有逻辑同一份计划），摘要内核看到的就是模型实际看到的内容
//   3. 摘要内核：分配 ref、裁掉已折进块里的历史、渲染摘要、决定要不要发 nudge
//   4. 写回请求体：system 末尾追加静态说明，视图末尾追加 nudge
//   5. 落盘：状态、消息库、会话元信息
//   6. 每步明细：把这一步模型实际看到的视图逐类量一遍，追加到会话目录的 turns.jsonl（旁路，失败不影响请求）
//
// 任何一步出错都由钩子兜住：请求按原样放行。

import fs from "node:fs";
import path from "node:path";
import { contextWindowFor } from "./switchman.options.js";
import { planRequest } from "./switchman.plan.js";
import { applyPlan } from "./switchman.kernel.js";
import { resolveArchiveDir, archiveText } from "./switchman.archive.js";
import { hash64 } from "./switchman.hash.js";
import * as PROTO from "./switchman.acp.protocols.js";
import { resolveSessionsDir, sessionKeyOf, loadSession, saveSession, saveUsage, compareHistory, resetSession, collectSessionGarbage, initialAcpState } from "./switchman.session.js";
import { ensureKernelPublished, resolveKernelRoot } from "./switchman.kernel-publish.js";
import { resolveAcpConfig, processTurn, renderNudgeText, buildCompressSystemPrompt, isAcpState, pickCompressToolFromMap, recoverTextToolCalls } from "./switchman.acp.index.js";
import { applyCompressThinking, thinkingShapeOf } from "./switchman.acp.thinking.js";
import { journalTurn, completeTurn, ledgerOf, systemTextOf } from "./switchman.turns.js";

/**
 * 请求声明的那组工具是不是本内核的这一套：compress 加上至少一个同前缀的同伴
 * （decompress / search_context / acp_status）。只认名字叫 compress 的工具不够——
 * 别的插件完全可能有一个压缩文件用的 compress。
 */
export function pickCompressTool(tools) {
  return pickCompressToolFromMap(tools);
}

/** 会话标识：magpie 给的 ctx.session，退一步用 metadata.user_id 里的 session_id */
export function sessionKeyOfCtx(ctx, body) {
  if (ctx && ctx.session) return sessionKeyOf(ctx.session);
  const userId = body && body.metadata && typeof body.metadata === "object" ? body.metadata.user_id : null;
  if (typeof userId === "string" && userId.slice(0, 1) === "{") {
    try {
      const parsed = JSON.parse(userId);
      if (parsed && typeof parsed.session_id === "string") return sessionKeyOf(parsed.session_id);
    } catch (e) {
      // 不是 JSON：当没有会话标识
    }
  }
  return null;
}

/** 会话目录：key 已经是白名单化的目录名，这里再校验一次结果确实落在根目录里 */
function sessionDir(root, key) {
  const dir = path.join(root, key);
  if (!/^\//.test(root) || !(dir.startsWith(root.replace(/\/$/, "") + path.sep))) return null;
  return dir;
}

function sameIds(a, b) {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 估算请求工具声明的数量与字节数，用于识别同 sessionId 下把全量工具展开的侧路辅助请求（如记忆提取） */
function toolsStatsOf(body) {
  const list = body && Array.isArray(body.tools) ? body.tools : null;
  if (!list || list.length === 0) return { count: 0, bytes: 0 };
  let count = 0;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t && Array.isArray(t.functionDeclarations)) count += t.functionDeclarations.length;
    else count++;
  }
  let bytes = 0;
  try {
    bytes = JSON.stringify(list).length;
  } catch (e) {
    bytes = 0;
  }
  return { count, bytes };
}

/**
 * 是否为借用主会话 sessionId 的侧路辅助请求（如记忆提取关闭延迟加载后把全部工具展开）：
 * 工具声明体量相对主线基线单步激增。侧路请求只读复用已有摘要视图，不发 nudge、不改写主会话、不写 usage。
 */
function isSidecarRequest(sess, toolsStats) {
  if (!sess || !sess.meta) return false;
  const baseBytes = typeof sess.meta.toolsBytes === "number" ? sess.meta.toolsBytes : 0;
  const baseCount = typeof sess.meta.toolsCount === "number" ? sess.meta.toolsCount : 0;
  if (baseBytes > 0 && toolsStats.bytes >= baseBytes * 2 && toolsStats.bytes - baseBytes >= 50000) return true;
  if (baseCount > 0 && toolsStats.count >= baseCount * 2 && toolsStats.count - baseCount >= 50) return true;
  return false;
}

function fmtK(n) {
  return n >= 100000 ? Math.round(n / 1000) + "K" : n >= 10000 ? (n / 1000).toFixed(1) + "K" : String(Math.round(n));
}

/**
 * 处理一个请求。返回 { body, info }（body 是改写后的请求体）；
 * 这个请求不走摘要模式时返回 null，调用方按原样处理。
 */
export function runSummaryRequest(args) {
  const { body, ctx, o, protocol } = args;
  const start = typeof args.now === "number" ? args.now : Date.now();
  if (o.summaries === false || !body || typeof body !== "object") return null;
  if (!PROTO.supportsProtocol(protocol)) return null;
  const tools = PROTO.acpToolsOf(protocol, body);
  const compressTool = pickCompressTool(tools);
  if (!compressTool) return null;
  const key = sessionKeyOfCtx(ctx, body);
  if (!key) return null;

  const kernel = ensureKernelPublished(args.pluginDir, resolveKernelRoot(o.kernelDir, o.archiveDir), start);
  const limit = contextWindowFor(ctx.model, o);
  const config = resolveAcpConfig(o.acp);
  const sessionsRoot = resolveSessionsDir(o.sessionsDir, o.archiveDir);

  // —— 2. CCR 折叠：摘要模式下默认关闭（o.ccrInSummaries = false），避免原地替换历史中段的单条工具结果
  // 反复击穿 Anthropic / Copilot 等断点缓存；仅显式开启 ccrInSummaries 时才先跑 CCR 再算摘要 ——
  const plan = o.ccrInSummaries ? planRequest(body, protocol, ctx.model, o) : null;
  let folded = 0;
  const ccrApplied = []; // 这个请求里生效的 CCR 折叠（归档 ref、原文 token）；其中哪些是这一步新折的，由 journalTurn 比对上一步判定
  let original = null; // CCR 改写前的核心消息：只为取稳定的消息 id
  if (plan && plan.applied.length > 0) {
    // 占位符改的是文本，而消息 id 是内容的哈希。id 必须按改写前的原文算：否则同一个单元在
    // 被打成占位符的那一轮会换 id，会话就被误判成「历史被重写」，块、ref、锚点全部清空重来
    original = PROTO.toCore(protocol, body);
    if (o.archive) {
      const root = resolveArchiveDir(o.archiveDir);
      const deadline = start + o.gatewayTimeoutMs * 0.3;
      for (let i = 0; i < plan.applied.length; i++) {
        if (ctx.signal && ctx.signal.aborted) break;
        if (Date.now() > deadline) break;
        try {
          archiveText(root, plan.applied[i].ref, plan.applied[i].unit.text);
        } catch (e) {
          // 归档失败只影响取回，不影响折叠
        }
      }
    }
    applyPlan(plan);
    folded = plan.applied.length;
    for (let i = 0; i < plan.applied.length; i++) {
      const a = plan.applied[i];
      ccrApplied.push({ ref: a.ref, orig: a.unit ? a.unit.tokens : null, what: a.unit && a.unit.tool ? "tool result " + a.unit.tool : a.unit ? a.unit.kind : null });
    }
  }

  // —— 3. 摘要内核 ——
  const { cores, slots } = PROTO.toCore(protocol, body);
  // CCR 只原地换文本、不增减块，两份核心消息一一对应：id 用改写前的那一份（文本仍是占位符，
  // token 估算才是模型实际看到的量）
  if (original && original.cores.length === cores.length) {
    for (let i = 0; i < cores.length; i++) cores[i].id = original.cores[i].id;
  }
  const ids = new Array(cores.length);
  for (let i = 0; i < cores.length; i++) ids[i] = cores[i].id;
  const toolsStats = toolsStatsOf(body);
  let sess = loadSession(sessionsRoot, key);
  let generation = sess ? "continue" : "new";
  let sidecar = false;
  if (sess) {
    const rel = compareHistory(sess.order, ids);
    if (rel === "reset") {
      // 历史不是上次历史的续写（宿主自己压缩过、用户回退或分叉）：旧的 ref 全部作废，从头再来
      resetSession(sess.dir);
      sess = null;
      generation = "reset";
    } else if (isSidecarRequest(sess, toolsStats)) {
      // 侧路辅助请求：只读复用已有摘要块，不覆盖主会话状态/历史/usage
      sidecar = true;
      generation = "sidecar";
    }
  }
  let state = sidecar ? JSON.parse(JSON.stringify(sess.state)) : sess ? sess.state : initialAcpState();
  // 每步明细要用「处理前 / 处理后」的活动块差分出这一步发生的事（新块、蒸馏、展开）
  const before = ledgerOf(state);
  const usage = sess && sess.usage && typeof sess.usage.input === "number" ? sess.usage : null;
  // 协议级 tool_choice 400 自动熔断：若上一次我们刚对完全相同的历史序列（ids）设置了强制 tool_choice，
  // 而本轮又以一模一样的 ids 重试且未建块，说明上游拒绝了强制 tool_choice（如 HTTP 400），本会话自动降级为纯强制提示
  const idsSig = hash64(ids.join("\n"));
  let metaChanged = false;
  if (!sidecar && state.meta && state.meta.pendingForcedToolChoice) {
    if (state.meta.pendingForcedToolChoice === idsSig) {
      state.meta.toolChoiceUnsupported = true;
    }
    delete state.meta.pendingForcedToolChoice;
    metaChanged = true;
  }
  // 折叠轮降思考的异常熔断：熔断后本会话不再改思考参数（即退回 keep）。判法有两条：
  // ① 改过思考参数后以一模一样的 ids 重试，说明上游不认（如 HTTP 400），与上面 toolChoice 的判法相同；
  // ② 降过思考的那一轮，模型回复里一个工具调用都没有（正文形式的 compress 调用另由下面的补执行处理）——
  //    没有按指令行动。记号 loweredFold 在降档那一轮落盘，下一轮按「这一轮新出现的 assistant 核心」判定；
  //    同 ids 重试没有新核心，不会误触 ②
  const thinkingFused = [];
  let loweredReply = null;
  if (!sidecar && state.meta && state.meta.pendingThinkingChange) {
    if (state.meta.pendingThinkingChange === idsSig) {
      state.meta.thinkingUnsupported = true;
      thinkingFused.push("fused(400)");
    }
    delete state.meta.pendingThinkingChange;
    metaChanged = true;
  }
  if (!sidecar && state.meta && state.meta.loweredFold) {
    delete state.meta.loweredFold;
    metaChanged = true;
    const known = state.messageRefs.byRaw;
    loweredReply = cores.filter((m) => m.role === "assistant" && !known[m.id]);
  }
  let result = processTurn({
    messages: cores,
    state,
    config,
    limit,
    tokenCount: usage ? usage.input + usage.output : 0,
    tokenCountSource: usage ? "usage" : "estimate",
    compressToolName: compressTool,
    injectNudge: !sidecar,
  });
  // 正文形式的 compress 调用：上一轮模型把调用写成了回复正文（降思考后偶发），摘要其实已经写好。
  // 按真实调用同一条校验路径补执行；建了块就在新状态上重跑一遍，视图与 nudge 决策才是建块之后的
  //（没建块不重跑：重跑会给挂起的 nudge 多记一次追打）。
  // 只要出现过一次就熔断本会话的降思考（thinkingUnsupported）：之后折叠轮按客户端自己的思考档位走
  let textHandled = 0;
  let textApplied = 0;
  if (!sidecar) {
    const recovered = recoverTextToolCalls({ state, messages: cores, config, compressToolName: compressTool, now: start });
    if (recovered.handled.length > 0) {
      textHandled = recovered.handled.length;
      textApplied = recovered.applied;
      state = recovered.state; // 处理过就换新状态（备忘录在里面），不改会话原来的 state 对象
      if (textApplied > 0) {
        result = processTurn({
          messages: cores,
          state,
          config,
          limit,
          tokenCount: usage ? usage.input + usage.output : 0,
          tokenCountSource: usage ? "usage" : "estimate",
          compressToolName: compressTool,
          injectNudge: true,
        });
      }
      if (!state.meta.thinkingUnsupported) state.meta.thinkingUnsupported = true;
      metaChanged = true;
    }
  }
  // 降过思考的那一轮回复里没有工具调用：同样是降档后的异常，熔断本会话的降思考
  if (loweredReply && loweredReply.length > 0 && !state.meta.thinkingUnsupported && !loweredReply.some((m) => m.contentType === "tool-call")) {
    state.meta.thinkingUnsupported = true;
    metaChanged = true;
    thinkingFused.push("fused(no-tool-call)");
  }
  const nudge = result.view.find((v) => v.synthetic === "nudge");
  const promptText = buildCompressSystemPrompt(tools);
  const nudgeText = nudge ? renderNudgeText(result.decision, { toolName: compressTool, protocol, prompts: result.decision.prompts }).text : "";
  const forceToolName = !sidecar && nudge && result.decision.forceToolChoice ? compressTool : null;
  // 折叠轮（带 nudge 的那一轮）降思考：只要求写摘要，不值得按任务档位长思考。Anthropic 要先关掉 thinking
  // 才允许协议级 tool_choice 强锁，所以这一步必须排在 thinkingBlocksForceTool 之前
  const thinkingMode = !sidecar && nudge && !state.meta.thinkingUnsupported && config.compressThinking !== "keep" ? config.compressThinking : null;
  const thinkingChanged = thinkingMode ? applyCompressThinking(protocol, body, thinkingMode) : [];
  // 想降却没降（请求里没有可改的思考参数，或本来就是低档）：把请求里的思考参数概况带进日志
  const thinkingNote = thinkingMode && thinkingChanged.length === 0 ? "n/a(" + thinkingShapeOf(protocol, body) + ")" : null;
  if (thinkingChanged.length > 0) {
    state.meta.pendingThinkingChange = idsSig;
    state.meta.loweredFold = true; // 留给下一轮判定「回复里有没有工具调用」
    metaChanged = true;
  }
  const thinkingBlocksForceTool = protocol === "anthropic" && !!(body.thinking && typeof body.thinking === "object" && body.thinking.type !== "disabled");
  const appliedForceTool = !!(forceToolName && !thinkingBlocksForceTool);
  if (appliedForceTool && !sidecar) {
    state.meta.pendingForcedToolChoice = idsSig;
    metaChanged = true;
  }
  const out = PROTO.applyViewOf(protocol, body, cores, slots, result.view, { systemText: promptText, nudgeText, forceToolName });

  // —— 5. 落盘：侧路请求不动主会话；主线有新消息、内核改了状态、补基线、或熔断标记变化时写盘 ——
  if (!sidecar) {
    const fresh = !sess || !sameIds(sess.order, ids);
    const needToolsBaseline = sess && (!sess.meta || !sess.meta.toolsBytes) && toolsStats.bytes > 0;
    if (fresh || result.changed || needToolsBaseline || metaChanged) {
      saveSession(sessionsRoot, key, {
        state,
        cores,
        meta: {
          model: ctx.model,
          limit,
          protocol,
          tools,
          compressToolName: compressTool,
          toolsCount: toolsStats.count,
          toolsBytes: toolsStats.bytes,
          config,
          kernel: kernel ? kernel.fingerprint : null,
          updatedAt: start,
        },
      });
    } else if (sessionDir(sessionsRoot, key)) {
      // 没东西可写也刷一下目录时间：活跃的会话不该被过期清理误删
      try {
        const t = new Date(start);
        fs.utimesSync(sess.dir, t, t);
      } catch (e) {
        // 刷新失败无妨
      }
    }
  }
  // —— 6. 每步明细：这一步模型实际看到的视图逐类量一遍。纯旁路——写不进去只是面板少一根柱子 ——
  if (!sidecar) {
    const bodySystem = systemTextOf(protocol, body);
    journalTurn({
      dir: sessionDir(sessionsRoot, key),
      fresh: generation !== "continue",
      at: start,
      ms: Date.now() - start,
      generation,
      model: ctx.model,
      protocol,
      limit,
      systemText: bodySystem && promptText ? bodySystem + "\n\n" + promptText : bodySystem || promptText,
      tools: body.tools,
      view: result.view,
      state,
      nudgeText,
      contextTokens: result.contextTokens,
      tokenCountSource: result.tokenCountSource,
      messages: cores.length,
      before,
      ccr: ccrApplied,
      nudge,
      decision: result.decision,
      onError: (e) => console.log("switchman [acp] turns not written — " + (e && e.message)),
    });
  }
  collectSessionGarbage(sessionsRoot, o.sessionMaxAgeDays, start);

  const d = result.decision;
  return {
    body: out,
    recordUsage: !sidecar,
    info: {
      key,
      generation,
      folded,
      contextTokens: result.contextTokens,
      tokenCountSource: result.tokenCountSource,
      limit,
      growth: Math.max(0, d.growthSinceReference),
      growthFloor: d.growthFloor,
      t1: d.breakdown.t1Eff,
      t1Threshold: d.tierThresholds[1],
      t2: d.breakdown.t2Pen,
      t3: d.breakdown.t3Pen,
      blocks: d.activeBlocks.length,
      nudge: nudge ? d.tier : null,
      nudgeReason: d.reason,
      nudgeAttempts: nudge ? d.attempts || 1 : 0,
      forcedToolChoice: appliedForceTool,
      thinking: thinkingNote ? [thinkingNote].concat(thinkingFused) : thinkingChanged.concat(thinkingFused),
      textCalls: textHandled,
      textCallApplied: textApplied,
      messages: cores.length,
      viewMessages: PROTO.messageCountOf(protocol, out),
      ms: 0,
    },
  };
}

/** 响应回来了：把实报的 token 数记给对应会话（下一次请求的触发判断以它为准） */
export function recordUsage(args) {
  const { body, ctx, o, protocol } = args;
  if (o.summaries === false || !PROTO.supportsProtocol(protocol)) return false;
  const usage = PROTO.usageOf(protocol, body);
  if (!usage) return false;
  const key = sessionKeyOfCtx(ctx, null);
  if (!key) return false;
  const dir = sessionDir(resolveSessionsDir(o.sessionsDir, o.archiveDir), key);
  if (!dir) return false;
  // 只给已经在摘要模式下的会话记（有 state.json 才算）
  const stateFile = path.join(dir, "state.json");
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch (e) {
    return false;
  }
  if (!isAcpState(state)) return false;
  saveUsage(dir, usage);
  // 顺手把实报 usage 回填到这一步的明细上（旁路：失败不影响 usage 记账）
  try {
    completeTurn(dir, usage);
  } catch (e) {
    // 明细回填失败无妨
  }
  return true;
}

/** 一行日志 */
export function formatSummaryLog(info) {
  const pct = info.limit > 0 ? Math.round((info.contextTokens / info.limit) * 100) : 0;
  const parts = [`ctx ${fmtK(info.contextTokens)}/${fmtK(info.limit)} (${pct}%, ${info.tokenCountSource})`, `growth ${fmtK(info.growth)}/${fmtK(info.growthFloor)}`, `T1 ${fmtK(info.t1)}/${fmtK(info.t1Threshold)}`];
  if (info.t2 > 0) parts.push(`T2 ${fmtK(info.t2)}`);
  if (info.t3 > 0) parts.push(`T3 ${fmtK(info.t3)}`);
  parts.push(`blocks ${info.blocks}`);
  if (info.folded > 0) parts.push(`ccr ${info.folded}`);
  parts.push(
    info.nudge
      ? `nudge T${info.nudge}${info.nudgeAttempts > 1 ? "#" + info.nudgeAttempts : ""}${info.forcedToolChoice ? " [tool_choice]" : ""}${
          info.thinking && info.thinking.length > 0 ? ` [thinking: ${info.thinking.join(",")}]` : ""
        }`
      : "nudge -",
  );
  if (info.generation !== "continue") parts.push(info.generation);
  // 正文形式的 compress 调用被补执行过（applied = 其中建块成功的个数）
  if (info.textCalls > 0) parts.push(`text-call ${info.textCalls}(applied ${info.textCallApplied})`);
  parts.push(`${info.messages}→${info.viewMessages} msgs`, `${info.ms}ms`);
  return "[acp] " + parts.join(" · ");
}
