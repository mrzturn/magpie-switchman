// 归档：把被折叠的原文按内容哈希落盘，模型按桩里的路径用自带的读文件工具取回。
// 只在 Bun 钩子里使用（同步中间件所在的 moejs 没有文件系统）。
//
//   <archiveDir>/<ref 前两位>/<ref>.txt
//
// ref 是原文的内容哈希，所以文件名天然去重：同一段输出出现多少次都只存一份，
// 钩子每个请求都重算计划也只是在重复确认「这个文件已经有了」，不产生写放大。

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

/** 合法 ref：16 位十六进制。写文件前先校验，杜绝路径注入 */
const REF_SHAPE = /^[0-9a-f]{16}$/;
/** 过期清理的最低间隔 */
const GC_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 残留临时文件超过这个时间就会被清掉 */
const TMP_TTL_MS = 60 * 60 * 1000;

let lastGc = 0;

/** 归档根目录的绝对路径：支持以 ~ 开头 */
export function resolveArchiveDir(dir) {
  if (dir === "~") return homedir();
  if (dir.slice(0, 2) === "~/") return path.join(homedir(), dir.slice(2));
  return dir;
}

function fileFor(root, ref) {
  return path.join(root, ref.slice(0, 2), ref + ".txt");
}

/** 归档按「最后一次被引用」的时间过期：已存在的文件超过这个时长没被引用，再遇到时刷新一次修改时间 */
const TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * 把一段原文写进归档。已存在则不写（内容寻址，同一个 ref 就是同一段内容）。
 * 返回是否新写入。先写临时文件再改名：钩子中途超时也不会留下半个文件。
 */
export function archiveText(root, ref, text) {
  if (!REF_SHAPE.test(ref)) throw new Error("bad ref");
  const file = fileFor(root, ref);
  let st = null;
  try {
    st = fs.statSync(file);
  } catch (e) {
    st = null;
  }
  if (st && st.size > 0) {
    // 同一段内容被会话再次引用到（常见输出会在不同会话里反复出现）：把修改时间刷新，
    // 否则它可能因为「第一次归档得太早」被过期清理删掉，而新会话的桩还指着它。
    // 每个 ref 至多一天刷一次，稳态下这一步没有任何额外系统调用。
    if (Date.now() - st.mtimeMs > TOUCH_INTERVAL_MS) {
      try {
        const t = new Date();
        fs.utimesSync(file, t, t);
      } catch (ignored) {
        // 刷新失败只是让这个文件按原时间参与清理
      }
    }
    return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + ".tmp";
  try {
    // 归档是对话原文，只给本机当前用户读
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch (ignored) {
      // 临时文件没写出来
    }
    throw e;
  }
  return true;
}

/**
 * 过期清理：删掉超过 maxAgeDays 天没被引用的归档，以及残留的临时文件。返回删除的文件数。
 */
export function collectGarbage(root, maxAgeDays, now) {
  let removed = 0;
  const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
  const tmpCutoff = now - TMP_TTL_MS;
  let shards;
  try {
    shards = fs.readdirSync(root);
  } catch (e) {
    return 0;
  }
  for (let i = 0; i < shards.length; i++) {
    const shard = path.join(root, shards[i]);
    let names;
    try {
      if (!fs.statSync(shard).isDirectory()) continue;
      names = fs.readdirSync(shard);
    } catch (e) {
      continue;
    }
    for (let j = 0; j < names.length; j++) {
      const file = path.join(shard, names[j]);
      try {
        const st = fs.statSync(file);
        const isTmp = names[j].slice(-4) === ".tmp";
        if ((isTmp && st.mtimeMs < tmpCutoff) || (!isTmp && names[j].slice(-4) === ".txt" && st.mtimeMs < cutoff)) {
          fs.unlinkSync(file);
          removed++;
        }
      } catch (e) {
        // 单个文件处理失败不影响其余
      }
    }
  }
  return removed;
}

/** 至多每 6 小时做一次过期清理（maxAgeDays 为 0 表示永久保留） */
export function maybeCollectGarbage(root, maxAgeDays, now) {
  const t = typeof now === "number" ? now : Date.now();
  if (t - lastGc < GC_INTERVAL_MS) return 0;
  lastGc = t;
  if (!(maxAgeDays > 0)) return 0;
  return collectGarbage(root, maxAgeDays, t);
}
