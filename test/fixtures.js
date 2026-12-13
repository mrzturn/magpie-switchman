// 测试夹具：用同一份「对话脚本」渲染成四种协议的请求体，
// 于是同一组断言可以在 anthropic / chat / responses / gemini 上各跑一遍。
import { estimateTokens } from "../switchman.tokens.js";

/** 一段像命令输出的 ASCII 文本，估算 token 数约为 want（英文约 3.4 字符一个 token） */
export function toolText(want, tag = "line") {
  const width = 78;
  const chars = Math.round((want / 0.29) * 1.04);
  const count = Math.max(1, Math.ceil(chars / width));
  const rows = [];
  for (let i = 0; i < count; i++) {
    const head = tag + " " + String(i + 1).padStart(6, "0") + " ";
    rows.push(head + "x".repeat(Math.max(1, width - head.length)));
  }
  return rows.join("\n");
}

/** 一段中文为主的文本，估算 token 数约为 want（CJK 约 1.3 字符一个 token） */
export function cjkText(want) {
  const unit = "这是一段用于测试的中文文本内容包含标点符号与数字123";
  const count = Math.max(1, Math.round((want / estimateTokens(unit, "tool")) * 1.04));
  const rows = [];
  for (let i = 0; i < count; i++) rows.push("第" + i + "行 " + unit);
  return rows.join("\n");
}

/**
 * 对话脚本 → 四种协议的请求体。
 * step 的形态：
 *   { tool: "name", input: {...}, result: "文本" }            一次工具调用及其结果
 *   { calls: [{ tool, input, result }, ...] }                 一次并行调用（多个调用、多个结果）
 *   { user: "文本" } / { assistant: "文本" }
 */
export function render(script, protocol, extra) {
  const x = extra || {};
  if (protocol === "anthropic") return renderAnthropic(script, x);
  if (protocol === "chat") return renderChat(script, x);
  if (protocol === "responses") return renderResponses(script, x);
  if (protocol === "gemini") return renderGemini(script, x);
  throw new Error("unknown protocol " + protocol);
}

export const PROTOCOLS = ["anthropic", "chat", "responses", "gemini"];

function callsOf(step) {
  if (step.tool !== undefined) return [step];
  return step.calls || [];
}

function renderAnthropic(script, x) {
  const messages = [];
  let n = 0;
  for (const step of script) {
    if (step.user !== undefined) {
      messages.push({ role: "user", content: [{ type: "text", text: step.user }] });
    } else if (step.assistant !== undefined) {
      messages.push({ role: "assistant", content: [{ type: "text", text: step.assistant }] });
    } else {
      const calls = callsOf(step);
      const blocks = [];
      for (const c of calls) {
        n++;
        c.id = "toolu_" + String(n).padStart(3, "0");
        blocks.push({ type: "tool_use", id: c.id, name: c.tool, input: c.input });
      }
      messages.push({ role: "assistant", content: blocks });
      messages.push({
        role: "user",
        content: calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, content: c.result })),
      });
    }
  }
  const out = {
    model: x.model || "claude-sonnet-4-5",
    system: [{ type: "text", text: "You are a helpful assistant." }],
    messages,
    tools: [{ name: "Bash", description: "Run a command", input_schema: { type: "object", properties: {} } }],
  };
  // maxTokens: undefined → 写一个常见的默认值；null → 请求不声明输出上限
  if (x.maxTokens !== null) out.max_tokens = x.maxTokens === undefined ? 32000 : x.maxTokens;
  return Object.assign(out, x.body);
}

function renderChat(script, x) {
  const messages = [{ role: "system", content: "You are a helpful assistant." }];
  let n = 0;
  for (const step of script) {
    if (step.user !== undefined) {
      messages.push({ role: "user", content: step.user });
    } else if (step.assistant !== undefined) {
      messages.push({ role: "assistant", content: step.assistant });
    } else {
      const calls = callsOf(step);
      const tcs = [];
      for (const c of calls) {
        n++;
        c.id = "call_" + String(n).padStart(3, "0");
        tcs.push({ id: c.id, type: "function", function: { name: c.tool, arguments: JSON.stringify(c.input) } });
      }
      messages.push({ role: "assistant", content: null, tool_calls: tcs });
      for (const c of calls) messages.push({ role: "tool", tool_call_id: c.id, content: c.result });
    }
  }
  const out = {
    model: x.model || "gpt-5",
    messages,
    tools: [{ type: "function", function: { name: "Bash", description: "Run a command", parameters: { type: "object" } } }],
  };
  if (x.maxTokens != null) out.max_completion_tokens = x.maxTokens;
  return Object.assign(out, x.body);
}

function renderResponses(script, x) {
  const input = [];
  let n = 0;
  for (const step of script) {
    if (step.user !== undefined) {
      input.push({ type: "message", role: "user", content: [{ type: "input_text", text: step.user }] });
    } else if (step.assistant !== undefined) {
      input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: step.assistant }] });
    } else {
      const calls = callsOf(step);
      for (const c of calls) {
        n++;
        c.id = "call_" + String(n).padStart(3, "0");
        input.push({ type: "function_call", call_id: c.id, name: c.tool, arguments: JSON.stringify(c.input) });
      }
      for (const c of calls) input.push({ type: "function_call_output", call_id: c.id, output: c.result });
    }
  }
  const out = {
    model: x.model || "gpt-5",
    instructions: "You are a helpful assistant.",
    input,
    tools: [{ type: "function", name: "Bash", description: "Run a command", parameters: { type: "object" } }],
  };
  if (x.maxTokens != null) out.max_output_tokens = x.maxTokens;
  return Object.assign(out, x.body);
}

function renderGemini(script, x) {
  const contents = [];
  let n = 0;
  for (const step of script) {
    if (step.user !== undefined) {
      contents.push({ role: "user", parts: [{ text: step.user }] });
    } else if (step.assistant !== undefined) {
      contents.push({ role: "model", parts: [{ text: step.assistant }] });
    } else {
      const calls = callsOf(step);
      const callParts = [];
      for (const c of calls) {
        n++;
        c.id = "call_" + String(n).padStart(3, "0");
        callParts.push({ functionCall: { id: c.id, name: c.tool, args: c.input } });
      }
      contents.push({ role: "model", parts: callParts });
      contents.push({
        role: "user",
        parts: calls.map((c) => ({ functionResponse: { id: c.id, name: c.tool, response: { output: c.result } } })),
      });
    }
  }
  const out = {
    model: x.model || "gemini-2.5-pro",
    systemInstruction: { parts: [{ text: "You are a helpful assistant." }] },
    contents,
    tools: [{ functionDeclarations: [{ name: "Bash", description: "Run a command", parameters: { type: "object" } }] }],
  };
  if (x.maxTokens != null) out.generationConfig = { maxOutputTokens: x.maxTokens };
  return Object.assign(out, x.body);
}

/** 结构签名：角色序列、每条消息里块/零件的类型序列、工具调用的 id 配对。折叠前后必须完全相同。 */
export function shape(body, protocol) {
  const out = [];
  const walkParts = (parts, label) => {
    for (const p of parts) {
      if (protocol === "anthropic") out.push(label + ":" + p.type + (p.type === "tool_use" || p.type === "tool_result" ? "#" + (p.id || p.tool_use_id) : ""));
      else if (protocol === "chat") out.push(label + ":" + (p.type || "?") + (p.id ? "#" + p.id : ""));
      else out.push(label + ":" + (p.functionCall || p.function_call ? "call" : p.functionResponse || p.function_response ? "result" : p.type || "text"));
    }
  };
  if (protocol === "anthropic") {
    for (const m of body.messages) {
      if (typeof m.content === "string") out.push(m.role + ":str");
      else walkParts(m.content, m.role);
    }
  } else if (protocol === "chat") {
    for (const m of body.messages) {
      if (typeof m.content === "string") out.push(m.role + ":str");
      else if (Array.isArray(m.content)) walkParts(m.content, m.role);
      if (m.tool_calls) walkParts(m.tool_calls, m.role + ".tool_calls");
      else if (!Array.isArray(m.content) && typeof m.content !== "string") out.push(m.role + ":" + String(m.content));
    }
  } else if (protocol === "responses") {
    for (const it of body.input) {
      if (typeof it === "string") {
        out.push("str");
        continue;
      }
      out.push(it.type + (it.call_id ? "#" + it.call_id : ""));
      if (it.type === "message" && Array.isArray(it.content)) walkParts(it.content, "msg");
    }
  } else {
    for (const c of body.contents) walkParts(c.parts, c.role);
  }
  return out;
}

/** 按顺序取出请求里所有「可折叠文本」（工具结果与正文），用于比对哪些被折了 */
export function texts(body, protocol) {
  const out = [];
  const push = (s) => {
    if (typeof s === "string") out.push(s);
  };
  if (protocol === "anthropic") {
    for (const m of body.messages) {
      if (typeof m.content === "string") push(m.content);
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b.type === "text") push(b.text);
          else if (b.type === "tool_result") {
            if (typeof b.content === "string") push(b.content);
            else if (Array.isArray(b.content)) for (const x of b.content) if (x.type === "text") push(x.text);
          }
        }
      }
    }
  } else if (protocol === "chat") {
    for (const m of body.messages) {
      if (typeof m.content === "string") push(m.content);
      else if (Array.isArray(m.content)) for (const p of m.content) push(p.text);
    }
  } else if (protocol === "responses") {
    for (const it of body.input) {
      if (!it || typeof it !== "object") continue;
      if (it.type === "message" && Array.isArray(it.content)) for (const p of it.content) push(p.text);
      else if (typeof it.output === "string") push(it.output);
      else if (Array.isArray(it.output)) for (const p of it.output) push(p.text);
    }
  } else {
    for (const c of body.contents) {
      for (const p of c.parts) {
        if (typeof p.text === "string") push(p.text);
        const fr = p.functionResponse || p.function_response;
        if (fr && fr.response && typeof fr.response === "object") for (const k in fr.response) push(fr.response[k]);
        else if (fr) push(fr.response);
      }
    }
  }
  return out;
}

/** 一份典型脚本：开头一个超大结果、中间若干中等结果、结尾一轮新鲜的工具调用 */
export function typicalScript() {
  const script = [{ user: "请帮我把这个项目跑起来。" }];
  script.push({ tool: "Read", input: { file_path: "/tmp/big.txt" }, result: toolText(9000, "big") });
  for (let i = 0; i < 6; i++) {
    script.push({ tool: "Bash", input: { command: "npm run step " + i }, result: toolText(500, "mid" + i) });
  }
  script.push({ tool: "Bash", input: { command: "npm test" }, result: toolText(9000, "fresh") });
  return script;
}
