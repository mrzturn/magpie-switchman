// 消息 ref：模型在 compress 调用里用来指定范围的地址（m00042）。
//
// 规则同 bili：按进入会话的顺序编号，一经分配永不改变、永不重用；
// 结构上不允许折叠的消息（system、图片等不透明内容、固定不动的首条消息、
// compress 这类元工具的调用）拿到 "BLOCKED"——不占编号，所以它们在视图里没有标签。

export const BLOCKED_REF = "BLOCKED";

const REF_SHAPE = /^m0*(\d{1,7})$/i;

/** 序号 → ref（至少 5 位，不足补零） */
export function indexToRef(n) {
  return "m" + String(n).padStart(5, "0");
}

/** ref → 序号；不是消息 ref 返回 null */
export function refToIndex(ref) {
  if (typeof ref !== "string") return null;
  const m = ref.trim().match(REF_SHAPE);
  return m ? Number(m[1]) : null;
}

/** 块 id "b7" → 序号；不是块 id 返回 null */
export function blockRefToIndex(ref) {
  if (typeof ref !== "string") return null;
  const m = ref.trim().match(/^b(\d{1,9})$/i);
  return m ? Number(m[1]) : null;
}

/** 当前用到的最大序号（没有则 0） */
export function highestUsedIndex(state) {
  let highest = 0;
  const byRef = state.messageRefs.byRef;
  for (const ref in byRef) {
    const n = refToIndex(ref);
    if (n !== null && n > highest) highest = n;
  }
  return highest;
}

/**
 * 给新出现的消息分配 ref。messages 是本次请求的完整核心消息列表。
 * isUnfoldable(index, msg) 返回 true 的消息拿 BLOCKED。返回新分配的编号数。
 */
export function assignRefs(messages, state, isUnfoldable) {
  const byRaw = state.messageRefs.byRaw;
  const byRef = state.messageRefs.byRef;
  let next = highestUsedIndex(state) + 1;
  let added = 0;
  for (let i = 0; i < messages.length; i++) {
    const id = messages[i].id;
    if (Object.prototype.hasOwnProperty.call(byRaw, id)) continue;
    if (isUnfoldable(i, messages[i])) {
      byRaw[id] = BLOCKED_REF;
      continue;
    }
    const ref = indexToRef(next);
    next++;
    added++;
    byRaw[id] = ref;
    byRef[ref] = id;
  }
  return added;
}
