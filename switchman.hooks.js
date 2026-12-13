// magpie 异步网关钩子（跑在 Bun 宿主里）。
//
// onRequest 做两件事：
//   1. 摘要压缩（客户端装了注册 compress 工具的插件时）：改写请求体并返回——
//      system 末尾加一段静态说明，旧历史换成摘要，末尾追加 nudge。逻辑在 switchman.gateway.js。
//   2. 归档（CCR 折叠的原文落盘）：不改请求体，返回 undefined，magpie 走「未改动」的快路径。
//      折叠本身由同步中间件完成；两边调用同一个 planRequest，所以归档的恰好是要被替换的那几段。
//      摘要模式下这一步已经并进第 1 件里（先折叠再算摘要，内核看到的才是模型看到的内容）。
//
// onResponse 把实报的 token 数记给会话：摘要内核的触发判断以实测值为准，没有才退回估算。
//
// 约定：任何失败、超时都不影响请求，magpie 按原样放行。

import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOptions } from "./switchman.options.js";
import { planRequest, scopeFor } from "./switchman.plan.js";
import { resolveArchiveDir, archiveText, maybeCollectGarbage } from "./switchman.archive.js";
import { runSummaryRequest, recordUsage, formatSummaryLog } from "./switchman.gateway.js";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

function log(msg) {
  console.log("switchman " + msg);
}

export async function onRequest(body, ctx) {
  try {
    if (!body || typeof body !== "object" || !ctx || (ctx.signal && ctx.signal.aborted)) return;
    const o = resolveOptions(ctx.options);
    const protocol = scopeFor(o, ctx.protocol, ctx.agent);
    if (protocol === null || o.mode !== "fold") return;
    const start = Date.now();
    const label = ctx.agent + "/" + protocol;

    // —— 摘要压缩 ——
    const summary = runSummaryRequest({ body, ctx, o, protocol, now: start, pluginDir: PLUGIN_DIR });
    if (summary) {
      summary.info.ms = Date.now() - start;
      if (o.log === "always" || (o.log === "fold" && (summary.info.nudge || summary.info.folded || summary.info.blocks))) {
        log(label + " " + formatSummaryLog(summary.info));
      }
      // 不改请求体也得让 magpie 知道我们处理过了：返回同一个对象即可
      return summary.body;
    }

    // —— 归档（CCR）：给宿主的超时留三成余量，到点就停，没归档到的单元下次请求还会再试 ——
    const plan = planRequest(body, protocol, ctx.model, o);
    if (!plan || plan.applied.length === 0 || !o.archive) return;
    const root = resolveArchiveDir(o.archiveDir);
    const deadline = start + o.gatewayTimeoutMs * 0.7;
    let written = 0;
    for (let i = 0; i < plan.applied.length; i++) {
      if ((ctx.signal && ctx.signal.aborted) || Date.now() > deadline) break;
      if (archiveText(root, plan.applied[i].ref, plan.applied[i].unit.text)) written++;
    }
    maybeCollectGarbage(root, o.archiveMaxAgeDays);
    if (typeof ctx.report === "function") ctx.report(written > 0 ? "ready" : "empty", written);
  } catch (e) {
    // 归档失败不影响请求
  }
}

export async function onResponse(body, ctx) {
  try {
    if (!body || typeof body !== "object" || !ctx) return;
    const o = resolveOptions(ctx.options);
    const protocol = scopeFor(o, ctx.protocol, ctx.agent);
    if (protocol === null || o.mode !== "fold") return;
    recordUsage({ body, ctx, o, protocol });
  } catch (e) {
    // 记不下 usage 就退回估算，不影响响应
  }
}
