// 网关侧的摘要压缩接线（每请求处理）。只被 Bun 钩子调用；不碰 magpie 的 ctx 形状以外的任何宿主细节。
//
// 一个请求的处理顺序：
//   1. 认工具：请求里声明了 compress 及其同前缀的同伴工具，才说明客户端装了配套插件，启用摘要模式
//   2. CCR 折叠：超长工具结果先换成占位符（与原有逻辑同一份计划），摘要内核看到的就是模型实际看到的内容
//   3. 摘要内核：分配 ref、裁掉已折进块里的历史、渲染摘要、决定要不要发 nudge
//   4. 写回请求体：system 末尾追加静态说明，视图末尾追加 nudge
//   5. 落盘：状态、消息库、会话元信息
//
// 任何一步出错都由钩子兜住：请求按原样放行。

import fs from "node:fs";
import path from "node:path";
import { contextWindowFor } from "./switchman.options.js";
import { planRequest } from "./switchman.plan.js";
import { applyPlan } from "./switchman.kernel.js";
import { resolveArchiveDir, archiveText } from "./switchman.archive.js";
import * as PROTO from "./switchman.acp.protocols.js";
import { resolveSessionsDir, sessionKeyOf, loadSession, saveSession, saveUsage, extendsHistory, resetSession, collectSessionGarbage, initialAcpState } from "./switchman.session.js";
import { ensureKernelPublished, resolveKernelRoot } from "./switchman.kernel-publish.js";
import { resolveAcpConfig, processTurn, renderNudgeText, buildCompressSystemPrompt, isAcpState } from "./switchman.acp.index.js";

function prefixOf(name) {
  const at = name.lastIndexOf("__");
  return at >= 0 ? name.slice(0, at + 2) : "";
}

/**
 * 请求声明的那组工具是不是本内核的这一套：compress 加上至少一个同前缀的同伴
 * （decompress / search_context / acp_status）。只认名字叫 compress 的工具不够——
 * 别的插件完全可能有一个压缩文件用的 compress。
 */
export function pickCompressTool(tools) {
  const c = tools && tools.compress;
  if (!c) return null;
  const p = prefixOf(c);
  const mate = [tools.decompress, tools.acp_status, tools.search_context].some((n) => n && prefixOf(n) === p);
  return mate ? c : null;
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

  // —— 2. CCR 折叠：先把超长工具结果换成占位符 ——
  const plan = planRequest(body, protocol, ctx.model, o);
  let folded = 0;
  if (plan && plan.applied.length > 0) {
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
  }

  // —— 3. 摘要内核 ——
  const { cores, slots } = PROTO.toCore(protocol, body);
  const ids = new Array(cores.length);
  for (let i = 0; i < cores.length; i++) ids[i] = cores[i].id;
  let sess = loadSession(sessionsRoot, key);
  let generation = sess ? "continue" : "new";
  if (sess && !extendsHistory(sess.order, ids)) {
    // 历史不是上次历史的续写（宿主自己压缩过、用户回退或分叉）：旧的 ref 全部作废，从头再来
    resetSession(sess.dir);
    sess = null;
    generation = "reset";
  }
  const state = sess ? sess.state : initialAcpState();
  const usage = sess && sess.usage && typeof sess.usage.input === "number" ? sess.usage : null;
  const result = processTurn({
    messages: cores,
    state,
    config,
    limit,
    tokenCount: usage ? usage.input + usage.output : 0,
    tokenCountSource: usage ? "usage" : "estimate",
    compressToolName: compressTool,
  });
  const nudge = result.view.find((v) => v.synthetic === "nudge");
  const out = PROTO.applyViewOf(protocol, body, cores, slots, result.view, {
    systemText: buildCompressSystemPrompt(tools),
    nudgeText: nudge ? renderNudgeText(result.decision, { toolName: compressTool, protocol, prompts: result.decision.prompts }).text : "",
  });

  // —— 5. 落盘：有新消息、内核改了状态、或是新会话才写 ——
  const fresh = !sess || !sameIds(sess.order, ids);
  if (fresh || result.changed) {
    saveSession(sessionsRoot, key, {
      state,
      cores,
      meta: {
        model: ctx.model,
        limit,
        protocol,
        tools,
        compressToolName: compressTool,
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
  collectSessionGarbage(sessionsRoot, o.sessionMaxAgeDays, start);

  const d = result.decision;
  return {
    body: out,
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
  parts.push(info.nudge ? `nudge T${info.nudge}` : "nudge -");
  if (info.generation !== "continue") parts.push(info.generation);
  parts.push(`${info.messages}→${info.viewMessages} msgs`, `${info.ms}ms`);
  return "[acp] " + parts.join(" · ");
}
