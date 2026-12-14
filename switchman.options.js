// 配置：默认值、容错合并、模型上下文窗口表。
//
// magpie 只把 plugins.json 里给这个插件写的 options 原样交给中间件（ctx.options），
// 没写就是 {}——package.json 里的 magpie.options 只是设置界面的示例。
// 所以真正的默认值只住在这里，并且每一项都容错：配置写错时退回默认，绝不让请求失败。

export const DEFAULTS = {
  // fold：折叠并改写；log：只算不改，打一行统计，用于上线前观察；off：完全旁路
  mode: "fold",

  // —— 模型窗口 ——
  // 0 = 按模型名查表（modelWindows 优先，其次内置表，最后 defaultContextWindow）
  contextWindow: 0,
  defaultContextWindow: 200000,
  // 用户覆盖：{ "关键字": 窗口 } 或 { "/正则/i": 窗口 }，按书写顺序首个命中生效
  modelWindows: {},
  // 输出预留下限：窗口的这个比例。请求写了 max tokens 且比它大时按 max tokens 算
  outputReserveRatio: 0.25,
  // token 估算的整体缩放。内置密度按 GLM 系 tokenizer 的真实用量校准（略偏高）；
  // 对更省 token 的模型（如 Claude、GPT）可调到 0.85 左右，依据是日志里的「估算 vs 实际」
  tokenScale: 1,

  // —— 常规折叠（从旧到新，位置只取决于它之前的内容）——
  // 工具结果超过这个大小：一旦离开新鲜区就折叠，不看总压力（对应 bili 的 ccr.minToolTokens）
  hugeToolTokens: 4000,
  // 可见量超过预算后，这么大的工具结果才开始折
  minFoldTokens: 800,
  // 可见预算 = 窗口 × 这个比例（再与「窗口 − 输出预留」取小）
  budgetRatio: 0.55,
  // 新鲜区：结尾至少保护这么多条消息，并且一直保护到累计超过这么多 token
  keepRecentMessages: 3,
  keepRecentTokens: 20000,

  // —— 紧急安全阀：常规规则压不住（小结果与正文堆积）时的最后一道 ——
  emergencyRatio: 0.9,
  emergencyTargetRatio: 0.75,
  emergencyMinToolTokens: 600,
  // 紧急时才动正文：assistant 文本超过这么多才折
  emergencyTextTokens: 1200,
  // 用户消息永不折，唯一例外是粘贴进来的一大段（阈值同 bili 的 TURN_ANCHOR_MAX_TOKENS）
  userFoldTokens: 8000,

  // —— 工具调用参数（如 Write 的 content）：默认不折。它是模型自己写的内容，
  //    折掉之后模型就记不清自己写过什么；要折也只有 emergency（安全阀里）和 always（同工具结果）两种 ——
  foldToolArgs: "never",
  foldArgsTokens: 4000,

  // —— 桩（占位符）保留的首尾行数与每行字符数 ——
  stubHeadLines: 2,
  stubTailLines: 3,
  stubLineChars: 120,

  // —— 归档：Bun 钩子把原文按 ref 落盘，桩里给出路径，模型用自带的读文件工具取回 ——
  archive: true,
  archiveDir: "~/.config/magpie/switchman/archive",
  archiveMaxAgeDays: 30,

  // —— 摘要压缩（模型自己写摘要；需要客户端装有注册 compress 工具的插件，比如 magpie-switchman-zcode-plugin）——
  // 请求里声明了 compress 工具时才启用：给消息标 ref、把旧历史折成摘要块、到时机发 nudge
  summaries: true,
  // 摘要模式下是否仍对单条旧工具结果做原地 CCR 占位符折叠。
  // 默认 false：原地篡改历史中段的单条工具结果会击穿 Anthropic/Copilot 等断点缓存，导致整段前缀反复重算；
  // 摘要模式下由「前沿追加式整段摘要」统一回收上下文，两次摘要之间前缀零改动、缓存命中最大化。
  ccrInSummaries: false,
  // 传给摘要内核的配置覆盖（增长步长、保护条数等），键名见 switchman.acp.config.js
  acp: {},
  // 会话数据目录（压缩状态、消息库、usage），空 = 与归档目录并列的 sessions/
  sessionsDir: "",
  // 内核发布目录（ZCode 插件从这里加载内核），空 = 与归档目录并列的 kernel/
  kernelDir: "",
  // 多少天没活动的会话数据会被清掉
  sessionMaxAgeDays: 7,

  // —— 作用范围：agents 为空 = 全部 Agent；否则只对这些 ctx.agent 生效 ——
  agents: [],
  protocols: ["anthropic", "chat", "responses", "gemini"],

  // —— 日志：fold 只在发生折叠时打一行；always 每个请求都打；never 不打 ——
  log: "fold",
  logUsage: true,
  // Bun 钩子的预算（毫秒），由 magpie 宿主读取；默认 1000ms 对大请求体偏紧
  gatewayTimeoutMs: 10000,
};

/**
 * 内置模型窗口表：按顺序首个命中生效。同族模型各通道窗口不一致时取保守值——
 * 窗口估大了会超窗报错，估小了只是折得早一点，而折叠是可逆的。
 * 每条是 [关键字 或 /正则/, 窗口]；太短、容易被别的模型名包含的字样（o3、o4）用正则写。
 * 数据核对于 2026-12，模型更新后可用 modelWindows 覆盖。
 */
export const BUILTIN_WINDOWS = [
  // 通道特例：同一模型经某些订阅通道时窗口明显更小，必须排在通用规则前面
  ["trae-cn/glm", 116000],
  ["trae-cn/doubao_1", 116000],
  ["trae-cn/minimax", 116000],
  ["claude-haiku-5.5", 100000],
  ["big-pickle", 160000],
  ["zcode/glm-5.4", 500000],
  // 模型族通用规则
  ["glm-5.4", 500000],
  ["glm-5.2", 1000000],
  ["glm-5.3", 1000000],
  ["glm-4.5", 131072],
  ["glm-4", 200000],
  ["glm-5", 200000],
  ["deepseek-v4", 1000000],
  ["deepseek-flash", 1000000],
  ["deepseek", 128000],
  ["claude", 200000],
  ["gemini", 1000000],
  ["gpt-4.1", 1000000],
  ["gpt-4o", 128000],
  ["gpt-5", 272000],
  ["gpt-6", 272000],
  ["gpt-4", 128000],
  ["/(^|[^a-z0-9])o[34]($|[^a-z0-9])/", 200000],
  ["grok", 200000],
  ["kimi", 256000],
  ["minimax", 256000],
  ["qwen", 256000],
  ["doubao", 256000],
  ["nemotron", 262144],
  ["hy3", 192000],
  ["hy4", 983040],
  ["mimo", 262144],
  ["llama", 128000],
  ["mistral", 128000],
  ["command-r", 128000],
];

function num(v, def, lo, hi) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (typeof n !== "number" || !isFinite(n)) return def;
  return n < lo ? lo : n > hi ? hi : n;
}

function int(v, def, lo, hi) {
  return Math.round(num(v, def, lo, hi));
}

function str(v, def, allowed) {
  return typeof v === "string" && (allowed === undefined || allowed.indexOf(v) >= 0) ? v : def;
}

function bool(v, def) {
  return typeof v === "boolean" ? v : def;
}

function list(v) {
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter((x) => x !== "");
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string").map((x) => x.trim()).filter((x) => x !== "");
  return [];
}

/** magpie 认得的四个协议名 */
export const PROTOCOLS = ["anthropic", "chat", "responses", "gemini"];

/** 把用户写的协议名归一到这四个名字上（openai / google 这些常见写法也认） */
function normalizeProtocol(name) {
  const s = name.toLowerCase().replace(/[\s_-]+/g, "");
  if (s === "openai" || s === "chat" || s === "chatcompletions" || s === "completions") return "chat";
  if (s === "google" || s === "gemini" || s === "generatecontent") return "gemini";
  if (s === "responses" || s === "openairesponses") return "responses";
  if (s === "anthropic" || s === "anthropicmessages" || s === "messages") return "anthropic";
  return s;
}

/** 把 magpie 给的 options 合并到默认值上，得到一份各项都合法的配置 */
export function resolveOptions(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const windows = {};
  if (r.modelWindows && typeof r.modelWindows === "object" && !Array.isArray(r.modelWindows)) {
    for (const k in r.modelWindows) {
      // 窗口值写得不合理（不是数、小于 1000）就当没写：夹到边界反而会得出一个完全错的窗口
      const w = typeof r.modelWindows[k] === "number" ? r.modelWindows[k] : Number(r.modelWindows[k]);
      if (k !== "" && isFinite(w) && w >= 1000 && w <= 100000000) windows[k] = w;
    }
  }
  // Agent 名与协议名都按小写比较，配置里大小写写错也不影响
  const agents = list(r.agents).map((x) => x.toLowerCase());
  const protocols = list(r.protocols).map(normalizeProtocol).filter((x) => PROTOCOLS.indexOf(x) >= 0);
  return {
    mode: str(r.mode, DEFAULTS.mode, ["fold", "log", "off"]),
    contextWindow: int(r.contextWindow, DEFAULTS.contextWindow, 0, 100000000),
    defaultContextWindow: int(r.defaultContextWindow, DEFAULTS.defaultContextWindow, 1000, 100000000),
    modelWindows: windows,
    outputReserveRatio: num(r.outputReserveRatio, DEFAULTS.outputReserveRatio, 0.02, 0.8),
    tokenScale: num(r.tokenScale, DEFAULTS.tokenScale, 0.2, 5),
    hugeToolTokens: int(r.hugeToolTokens, DEFAULTS.hugeToolTokens, 200, 10000000),
    minFoldTokens: int(r.minFoldTokens, DEFAULTS.minFoldTokens, 200, 10000000),
    budgetRatio: num(r.budgetRatio, DEFAULTS.budgetRatio, 0.05, 0.95),
    keepRecentMessages: int(r.keepRecentMessages, DEFAULTS.keepRecentMessages, 1, 1000),
    keepRecentTokens: int(r.keepRecentTokens, DEFAULTS.keepRecentTokens, 0, 100000000),
    emergencyRatio: num(r.emergencyRatio, DEFAULTS.emergencyRatio, 0.1, 0.99),
    emergencyTargetRatio: num(r.emergencyTargetRatio, DEFAULTS.emergencyTargetRatio, 0.05, 0.95),
    emergencyMinToolTokens: int(r.emergencyMinToolTokens, DEFAULTS.emergencyMinToolTokens, 200, 10000000),
    emergencyTextTokens: int(r.emergencyTextTokens, DEFAULTS.emergencyTextTokens, 200, 10000000),
    userFoldTokens: int(r.userFoldTokens, DEFAULTS.userFoldTokens, 200, 10000000),
    foldToolArgs: str(r.foldToolArgs, DEFAULTS.foldToolArgs, ["emergency", "always", "never"]),
    foldArgsTokens: int(r.foldArgsTokens, DEFAULTS.foldArgsTokens, 200, 10000000),
    stubHeadLines: int(r.stubHeadLines, DEFAULTS.stubHeadLines, 0, 20),
    stubTailLines: int(r.stubTailLines, DEFAULTS.stubTailLines, 0, 20),
    stubLineChars: int(r.stubLineChars, DEFAULTS.stubLineChars, 40, 1000),
    archive: bool(r.archive, DEFAULTS.archive),
    // 空串会让归档落成相对路径，按没配处理
    archiveDir: typeof r.archiveDir === "string" && r.archiveDir.trim() !== "" ? r.archiveDir : DEFAULTS.archiveDir,
    archiveMaxAgeDays: int(r.archiveMaxAgeDays, DEFAULTS.archiveMaxAgeDays, 0, 3650),
    summaries: bool(r.summaries, DEFAULTS.summaries),
    ccrInSummaries: bool(r.ccrInSummaries, DEFAULTS.ccrInSummaries),
    // 内核配置原样透传，由 resolveAcpConfig 逐项容错；不是对象就当没配
    acp: r.acp && typeof r.acp === "object" && !Array.isArray(r.acp) ? r.acp : {},
    // 空串表示「与归档目录并列」，是合法的默认值，所以不走会回落默认值的 str()
    sessionsDir: typeof r.sessionsDir === "string" ? r.sessionsDir.trim() : DEFAULTS.sessionsDir,
    kernelDir: typeof r.kernelDir === "string" ? r.kernelDir.trim() : DEFAULTS.kernelDir,
    sessionMaxAgeDays: int(r.sessionMaxAgeDays, DEFAULTS.sessionMaxAgeDays, 0, 365),
    agents: agents.length ? agents : DEFAULTS.agents.slice(),
    protocols: protocols.length ? protocols : DEFAULTS.protocols.slice(),
    log: str(r.log, DEFAULTS.log, ["fold", "always", "never"]),
    logUsage: bool(r.logUsage, DEFAULTS.logUsage),
    gatewayTimeoutMs: int(r.gatewayTimeoutMs, DEFAULTS.gatewayTimeoutMs, 100, 30000),
  };
}

/** 一条窗口规则（关键字或 /正则/）是否命中小写模型名 */
function ruleHits(key, name) {
  if (key.length > 2 && key.charAt(0) === "/" && key.lastIndexOf("/") > 0) {
    const last = key.lastIndexOf("/");
    try {
      return new RegExp(key.slice(1, last), key.slice(last + 1)).test(name);
    } catch (e) {
      return false;
    }
  }
  return name.indexOf(key.toLowerCase()) >= 0;
}

/** 模型的上下文窗口（token）：用户覆盖 → 内置表 → 默认值 */
export function contextWindowFor(model, o) {
  if (o.contextWindow >= 1000) return o.contextWindow;
  const name = String(model === undefined || model === null ? "" : model).toLowerCase();
  for (const key in o.modelWindows) {
    if (ruleHits(key, name)) return o.modelWindows[key];
  }
  let win = 0;
  for (let i = 0; i < BUILTIN_WINDOWS.length; i++) {
    if (ruleHits(BUILTIN_WINDOWS[i][0], name)) {
      win = BUILTIN_WINDOWS[i][1];
      break;
    }
  }
  if (win === 0) win = o.defaultContextWindow;
  // 带 [1m] 后缀的长上下文变体
  if (name.indexOf("[1m]") >= 0 && win < 1000000) win = 1000000;
  return win;
}
