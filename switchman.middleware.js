// magpie 同步网关中间件（跑在网关进程内的 moejs 里）。
//
// 职责只有一件：算出折叠计划，把被折单元的内容原地换成桩，返回改写后的请求体。
// 约定与自保：
//   - 没有任何折叠时返回 undefined：magpie 把客户端的原始字节原样发出去，前缀缓存零扰动；
//   - 任何异常都吞掉并放行原请求（magpie 自己也会 fail-open，这里再兜一层）；
//   - 改写途中出错会整体撤销，绝不把改了一半的请求发出去；
//   - moejs 里没有文件、网络、定时器：原文归档由 Bun 钩子（switchman.hooks.js）负责，
//     两边调用同一个纯函数算出同一份计划，所以归档的正是这里要替换的。

import { resolveOptions } from "./switchman.options.js";
import { planRequest, scopeFor } from "./switchman.plan.js";
import { applyPlan } from "./switchman.kernel.js";
import { hasSummaryTools } from "./switchman.acp.tools.js";

// 只订阅带 usage 的流事件：拿真实的输入 token 数回看估算准不准。
// 这两个事件每个请求各出现一次，声明了名单后 magpie 不会为别的事件调用本中间件。
export const events = ["message_start", "response.completed", "response.incomplete"];

// moejs 里没有 Buffer，也未必有 performance：有什么用什么，保证计时永远不抛错
const nowMs =
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? () => performance.now()
    : () => Date.now();

function k(n) {
  return n >= 100000 ? Math.round(n / 1000) + "k" : String(Math.round(n));
}

export function onRequest(body, ctx) {
  try {
    if (!body || typeof body !== "object" || !ctx) return;
    const o = resolveOptions(ctx.options);
    const protocol = scopeFor(o, ctx.protocol, ctx.agent);
    if (protocol === null) return;

    // 摘要模式下由 Bun 钩子全权接管视图与压缩：同步中间件必须旁路，
    // 绝不对已经过摘要/nudge 改写的请求体二次跑 CCR 折叠，避免新鲜区随 nudge 抖动反复打穿前缀缓存
    if (o.summaries !== false && hasSummaryTools(body, protocol)) return;

    const t0 = nowMs();
    const plan = planRequest(body, ctx.protocol, ctx.model, o);
    if (!plan) return;

    const folded = plan.applied.length;
    // 把统计留在请求状态里，onEvent 打 usage 时对照用
    if (o.logUsage && ctx.state && typeof ctx.state === "object" && (folded > 0 || o.log === "always")) {
      ctx.state.switchman = { raw: plan.raw, after: plan.after, folded };
    }
    if (o.log === "always" || (o.log === "fold" && (folded > 0 || (o.mode === "log" && plan.raw > plan.budget)))) {
      const c = plan.counts;
      console.log(
        "switchman " +
          (ctx.agent || "?") +
          "/" +
          plan.protocol +
          " [" +
          o.mode +
          "] folded " +
          folded +
          " (huge " +
          c.huge +
          ", budget " +
          c.budget +
          ", emergency " +
          c.emergency +
          ") · est " +
          k(plan.raw) +
          "→" +
          k(plan.after) +
          " tok · window " +
          k(plan.window) +
          " budget " +
          k(plan.budget) +
          " emergency " +
          k(plan.emergency) +
          " · fresh " +
          plan.freshRows +
          "/" +
          plan.rows +
          " rows · " +
          Math.round(nowMs() - t0) +
          "ms",
      );
    }

    // log 模式只观察不改写；没有可折的也原样放行
    if (o.mode !== "fold" || folded === 0) return;

    applyPlan(plan);
    return body;
  } catch (e) {
    // fail-open：出错就当这个中间件不存在
    console.warn("switchman: onRequest failed, request passes through unchanged: " + String(e));
    return;
  }
}

/** 把一次回复的 usage 归一成「实际输入 token 数」与「其中命中缓存的部分」。各家语义不同：
 *  Anthropic 的 input_tokens 不含缓存部分，要加上 cache_read / cache_creation；
 *  OpenAI 两个协议的 input_tokens / prompt_tokens 已含命中缓存的部分。 */
export function usageOf(usage) {
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
  const details = usage.input_tokens_details || usage.prompt_tokens_details;
  if (typeof usage.prompt_tokens === "number") {
    return { input: num(usage.prompt_tokens), cached: num(details && details.cached_tokens) };
  }
  if (typeof usage.cache_read_input_tokens === "number" || typeof usage.cache_creation_input_tokens === "number") {
    return {
      input: num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens),
      cached: num(usage.cache_read_input_tokens),
    };
  }
  return { input: num(usage.input_tokens), cached: num(details && details.cached_tokens) + num(usage.cached_tokens) };
}

/** 这次 usage 里有没有哪一处上报了缓存命中数；一处都没有就如实说「未上报」，不要打成 0 误导人 */
function reportsCache(usage) {
  const details = usage.input_tokens_details || usage.prompt_tokens_details;
  return (
    typeof usage.cache_read_input_tokens === "number" ||
    typeof usage.cache_creation_input_tokens === "number" ||
    typeof usage.cached_tokens === "number" ||
    !!(details && typeof details.cached_tokens === "number")
  );
}

/** 从回复事件里读出真实的输入 token 数，对照估算值打一行（只在本次请求有统计时才工作） */
export function onEvent(ev, ctx) {
  try {
    const st = ctx && ctx.state ? ctx.state.switchman : null;
    if (!st || !ev || typeof ev !== "object") return;
    const msg = ev.message;
    const resp = ev.response;
    const usage = msg && msg.usage ? msg.usage : resp && resp.usage ? resp.usage : null;
    if (!usage) return;
    const u = usageOf(usage);
    if (u.input <= 0) return;
    console.log(
      "switchman usage: actual input " +
        k(u.input) +
        " tok (cache read " +
        (reportsCache(usage) ? k(u.cached) : "not reported") +
        ") · estimated after " +
        k(st.after) +
        ", before " +
        k(st.raw) +
        ", folded " +
        st.folded,
    );
  } catch (e) {
    // 日志失败不影响任何东西
  }
}
