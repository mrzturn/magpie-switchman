// 原子：折叠不可分割的最小单元。
//
// 一次折叠如果把工具调用和它的结果拆开、或把推理块和它后面的正文/调用拆开，
// 重建出来的请求会被上游拒掉。bili 用「先把配对的另一半拉进范围，再做回合完整性
// 校验」两步来防这件事；这里换成更直接的表述——
//   先把核心消息并成原子（同一条/相邻同角色的消息一组，工具调用与其结果并成一组），
//   推荐的范围、应用的折叠都只在原子边界上落刀。配对完整性由构造保证。

/**
 * 计算每条消息所属的原子号。返回 number[]：原子号从 0 起，按首次出现顺序递增，
// 同一原子号的消息在数组里一定连续。
 */
export function computeAtomIds(messages) {
  const n = messages.length;
  const parent = new Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    a = find(a);
    b = find(b);
    if (a === b) return;
    // 根始终取较小的下标，保证并出来的组仍是一段连续区间
    if (a < b) parent[b] = a;
    else parent[a] = b;
  };
  const callIndex = new Map();
  for (let i = 0; i < n; i++) {
    const m = messages[i];
    if (!m) continue;
    // 工具调用与其结果成对（按 toolCallId 精确配对，不看距离）：四个协议里调用都排在结果前面，
    // 所以同一个 id 第一次出现的是调用，之后出现的都是它的结果。
    // 不透明的结果（Anthropic 带图片的 tool_result、Responses 带图的 output、Gemini 带签名的 functionCall）
    // 也带着 toolCallId——它们同样要和调用绑在一起，否则调用可能被单独折掉，留下一个没有结果的调用。
    if (m.toolCallId) {
      const c = callIndex.get(m.toolCallId);
      if (c === undefined) callIndex.set(m.toolCallId, i);
      else union(c, i);
    }
    // 相邻且同角色的消息属于同一条线协议消息（或同一轮的连续输出）：正文、系统提醒、推理块与调用
    if (i > 0) {
      const p = messages[i - 1];
      if (p && p.role === m.role && m.contentType !== "tool-result") union(i - 1, i);
    }
  }
  const ids = new Array(n);
  const label = new Map();
  let next = 0;
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!label.has(r)) label.set(r, next++);
    ids[i] = label.get(r);
  }
  return ids;
}

/** 每条消息所在原子的首尾下标：{ start, end } 都按下标消息索引 */
export function atomBounds(atomIds) {
  const n = atomIds.length;
  const start = new Array(n);
  const end = new Array(n);
  // 先按原子号记下每个原子的首尾（与消息下标分开存，两套下标不能混用一个数组）
  const atomStart = [];
  const atomEnd = [];
  for (let i = 0; i < n; i++) {
    const a = atomIds[i];
    if (atomStart[a] === undefined) atomStart[a] = i;
    atomEnd[a] = i;
  }
  for (let i = 0; i < n; i++) {
    const a = atomIds[i];
    start[i] = atomStart[a];
    end[i] = atomEnd[a];
  }
  return { start, end };
}

/**
 * 把 [startIndex, endIndex] 向外扩到原子边界。
 * 返回 { startIndex, endIndex }；空范围（start > end）原样返回。
 */
export function snapToAtoms(startIndex, endIndex, bounds) {
  if (startIndex > endIndex) return { startIndex, endIndex };
  return { startIndex: bounds.start[startIndex], endIndex: bounds.end[endIndex] };
}
