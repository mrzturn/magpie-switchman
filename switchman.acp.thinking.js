// 折叠轮降思考：带强制压缩指令的那一轮只需要写摘要，把请求里已有的思考参数降到低档（或关闭）。
// 原则：只改请求体里已经存在的字段，不凭空引入客户端没发的参数——例外有两个：Anthropic 的 adaptive
// 思考只有 output_config.effort 这一个旋钮，请求没带时补一个；模型只给了「开/关」而没有低档可降时
// （如 GLM 式 thinking: { type: "enabled" }），"low" 退到关闭。上游不认改后的参数时由网关熔断回退
// （switchman.gateway.js：同 ids 重试即视为 400，本会话内不再改）。

/** 低档思考的 token 预算上限（Anthropic 协议下限是 1024） */
export const LOW_THINKING_BUDGET = 2048;

// 各家 effort / thinkingLevel 由低到高的次序；不认识的档位当成高档处理（照常降）
const LEVEL_RANK = { none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };
const rankOf = (v) => (typeof v === "string" && v in LEVEL_RANK ? LEVEL_RANK[v] : 6);
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** 只在值确实变化时写回，并记下字段路径 */
function set(obj, key, value, field, changed) {
  if (obj[key] === value) return;
  obj[key] = value;
  changed.push(field);
}

/** 降档位：low 取 "low"，off 取 "none"；已经不高于目标档位的不动（不把 minimal 抬成 low） */
function lowerLevel(current, mode, field, changed, obj, key) {
  const target = mode === "off" ? "none" : "low";
  if (typeof current !== "string" || rankOf(current) <= rankOf(target)) return;
  set(obj, key, target, field, changed);
}

/** 低档预算：不超过现有值，也不超过 LOW_THINKING_BUDGET */
function lowerBudget(current, mode) {
  return mode === "off" ? 0 : Math.min(current, LOW_THINKING_BUDGET);
}

/** 各协议请求体里的思考旋钮：{ on, budget, effort, level }，缺的为 null */
function knobsOf(protocol, body) {
  const k = { on: null, budget: null, effort: null, level: null };
  if (protocol === "anthropic") {
    const t = body.thinking;
    if (isObject(t)) {
      k.on = typeof t.type === "string" ? t.type : null;
      if (t.type === "enabled" && typeof t.budget_tokens === "number") k.budget = t.budget_tokens;
      // Claude 的 effort 档位（ZCode 对 GLM 系列发的也是这一组：thinking.type = enabled + output_config.effort）
      const oc = body.output_config;
      if (isObject(oc) && typeof oc.effort === "string") k.effort = oc.effort;
    }
  } else if (protocol === "chat") {
    if (typeof body.reasoning_effort === "string") k.effort = body.reasoning_effort;
    const r = body.reasoning;
    if (isObject(r)) {
      if (typeof r.effort === "string") k.effort = r.effort;
      if (typeof r.max_tokens === "number") k.budget = r.max_tokens;
    }
    const t = body.thinking;
    if (isObject(t) && typeof t.type === "string") k.on = t.type;
  } else if (protocol === "responses") {
    const r = body.reasoning;
    if (isObject(r)) {
      if (typeof r.effort === "string") k.effort = r.effort;
      if (typeof r.max_output_tokens === "number") k.budget = r.max_output_tokens;
    }
  } else if (protocol === "google") {
    const gc = body.generationConfig;
    const tc = isObject(gc) ? gc.thinkingConfig : null;
    if (isObject(tc)) {
      if (typeof tc.thinkingBudget === "number") k.budget = tc.thinkingBudget;
      if (typeof tc.thinkingLevel === "string") k.level = tc.thinkingLevel;
    }
  }
  return k;
}

/** 请求里思考参数的概况，写进日志用（折叠轮想降却没降时，说明请求长什么样） */
export function thinkingShapeOf(protocol, body) {
  if (!isObject(body)) return "none";
  const k = knobsOf(protocol, body);
  const parts = [];
  if (k.on !== null) parts.push("thinking=" + k.on);
  if (k.budget !== null) parts.push("budget=" + k.budget);
  if (k.effort !== null) parts.push("effort=" + k.effort);
  if (k.level !== null) parts.push("level=" + k.level);
  return parts.length > 0 ? parts.join(" ") : "none";
}

/**
 * 就地改写请求体里的思考参数。
 * @param {"anthropic"|"chat"|"responses"|"google"} protocol
 * @param {object} body 请求体（会被就地修改）
 * @param {"low"|"off"} mode
 * @returns {string[]} 被改动的字段路径；空数组 = 请求里没有可改的思考参数（或该协议不支持）
 */
export function applyCompressThinking(protocol, body, mode) {
  if (!isObject(body) || (mode !== "low" && mode !== "off")) return [];
  const changed = [];
  if (protocol === "anthropic") {
    const t = body.thinking;
    if (!isObject(t) || t.type === "disabled") return changed;
    const k = knobsOf(protocol, body);
    // 只开了 thinking、既没有预算也没有档位可降：low 退到关闭（写摘要不值得长思考）
    if (mode === "off" || (k.budget === null && k.effort === null && t.type !== "adaptive")) {
      // thinking 关掉后，上游才允许协议级 tool_choice 强锁（适配器随后会补 tool_choice）
      set(body, "thinking", { type: "disabled" }, "thinking", changed);
      // 思考都关了，档位留着没有意义，还可能被上游拒绝
      if (k.effort !== null) {
        delete body.output_config.effort;
        changed.push("output_config.effort");
        if (Object.keys(body.output_config).length === 0) delete body.output_config;
      }
      return changed;
    }
    if (k.effort !== null) lowerLevel(k.effort, mode, "output_config.effort", changed, body.output_config, "effort");
    if (k.budget !== null) {
      // 预算必须小于 max_tokens：输出上限比低档预算还小的请求不动它
      const maxTokens = typeof body.max_tokens === "number" ? body.max_tokens : Infinity;
      const target = Math.max(1024, Math.min(lowerBudget(k.budget, mode), maxTokens === Infinity ? LOW_THINKING_BUDGET : maxTokens - 1));
      if (target < maxTokens) set(t, "budget_tokens", target, "thinking.budget_tokens", changed);
    }
    // adaptive 思考只有 effort 这一个旋钮，请求没带时补一个
    if (t.type === "adaptive" && k.effort === null) {
      if (!isObject(body.output_config)) body.output_config = {};
      set(body.output_config, "effort", "low", "output_config.effort", changed);
    }
  } else if (protocol === "chat") {
    const k = knobsOf(protocol, body);
    if (k.effort !== null) {
      if (typeof body.reasoning_effort === "string") lowerLevel(body.reasoning_effort, mode, "reasoning_effort", changed, body, "reasoning_effort");
      if (isObject(body.reasoning)) lowerLevel(body.reasoning.effort, mode, "reasoning.effort", changed, body.reasoning, "effort");
    }
    if (k.budget !== null) set(body.reasoning, "max_tokens", lowerBudget(k.budget, mode), "reasoning.max_tokens", changed);
    // GLM / DeepSeek 式的开关：thinking: { type: "enabled" | "disabled" }，没有档位时 low 也只能关掉
    if (k.on !== null && k.on !== "disabled" && (mode === "off" || k.effort === null)) {
      set(body, "thinking", { type: "disabled" }, "thinking", changed);
    }
  } else if (protocol === "responses") {
    const k = knobsOf(protocol, body);
    if (k.effort !== null) lowerLevel(k.effort, mode, "reasoning.effort", changed, body.reasoning, "effort");
    if (k.budget !== null) set(body.reasoning, "max_output_tokens", lowerBudget(k.budget, mode), "reasoning.max_output_tokens", changed);
  } else if (protocol === "google") {
    const tc = body.generationConfig && body.generationConfig.thinkingConfig;
    const k = knobsOf(protocol, body);
    if (k.budget !== null) set(tc, "thinkingBudget", lowerBudget(k.budget, mode), "generationConfig.thinkingConfig.thinkingBudget", changed);
    else if (k.level !== null) {
      // 没有 budget 只有档位时，off 只能降到最低档（Gemini 3 关不掉思考）
      if (mode === "low") lowerLevel(k.level, "low", "generationConfig.thinkingConfig.thinkingLevel", changed, tc, "thinkingLevel");
      else if (k.level !== "minimal") set(tc, "thinkingLevel", "minimal", "generationConfig.thinkingConfig.thinkingLevel", changed);
    }
  }
  return changed;
}
