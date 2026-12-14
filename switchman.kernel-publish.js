// 内核发布（只在 Bun 钩子里使用）。
//
// ZCode 插件装进 ZCode 时是被拷贝到它自己的缓存目录里的，没法靠相对路径找到 magpie 这边的内核。
// 所以由网关这边把内核模块发布到一个双方都认得的位置：
//   <kernelRoot>/<指纹>/switchman.acp.*.js …
//   <kernelRoot>/current.json   { fingerprint, dir, files }
// 指纹由各文件的大小和修改时间算出；没变就什么都不做（每次请求只多几次 stat）。
// 变了就拷进新目录再原子改名，最后切换 current.json——插件任何时刻读到的都是一个完整的版本。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hash64 } from "./switchman.hash.js";

/** 内核依赖的非 acp 模块（census 要认桩，所以把 stub 也带上） */
const DEPENDENCIES = ["switchman.tokens.js", "switchman.hash.js", "switchman.options.js", "switchman.stub.js"];
/** 文件名白名单：只发布这些形状的文件名（纯 basename，不含任何路径分隔符） */
const NAME_OK = /^[A-Za-z0-9._-]+$/;
/** 保留最近几个版本：旧版本可能还被某个运行中的插件进程用着 */
const KEEP_VERSIONS = 3;

let current = { fingerprint: null, dir: null, stamp: 0 };

function expandHome(dir) {
  const s = String(dir);
  if (s === "~") return os.homedir();
  if (s.slice(0, 2) === "~/") return path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

/** 目标必须落在 root 之内；越界直接抛错（防路径穿越） */
function under(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  if (t !== r && !t.startsWith(r + path.sep)) throw new Error("path escapes root");
  return t;
}

/** 由白名单文件名拼出的、一定落在 root 里的路径 */
function fileIn(root, name) {
  if (typeof name !== "string" || !NAME_OK.test(name)) throw new Error("bad file name");
  return under(root, path.join(root, name));
}

/** 内核根目录：没配时与会话数据并列（~/.config/magpie/switchman/kernel） */
export function resolveKernelRoot(configured, archiveDir) {
  const base = configured && String(configured).trim() !== "" ? String(configured).trim() : path.join(path.dirname(expandHome(archiveDir)), "kernel");
  return expandHome(base);
}

/** 参与发布的文件：switchman.acp.*.js 加上它们依赖的非 acp 模块 */
export function kernelFiles(pluginDir) {
  let names;
  try {
    names = fs.readdirSync(pluginDir);
  } catch (e) {
    return [];
  }
  return names.filter((n) => NAME_OK.test(n) && (/^switchman\.acp\.[a-z]+\.js$/.test(n) || DEPENDENCIES.indexOf(n) >= 0)).sort();
}

/** 由文件大小与修改时间算出的指纹；读不到返回 null */
function fingerprintOf(pluginDir, files) {
  const parts = [];
  for (const name of files) {
    let st;
    try {
      st = fs.statSync(fileIn(pluginDir, name));
    } catch (e) {
      return null;
    }
    parts.push(name + ":" + st.size + ":" + Math.round(st.mtimeMs));
  }
  return parts.length === 0 ? null : hash64(parts.join("|"));
}

/** 读 current.json 里记录的发布目录；不存在、不合法或越界都返回 null */
function publishedDir(kernelRoot, fingerprint) {
  let published;
  try {
    published = JSON.parse(fs.readFileSync(fileIn(kernelRoot, "current.json"), "utf8"));
  } catch (e) {
    return null;
  }
  if (!published || published.fingerprint !== fingerprint || typeof published.dir !== "string") return null;
  try {
    const dir = under(kernelRoot, published.dir);
    return fs.existsSync(fileIn(dir, "switchman.acp.index.js")) ? dir : null;
  } catch (e) {
    return null;
  }
}

/**
 * 确保内核已发布。返回 { fingerprint, dir }，失败返回 null（插件一侧会给出「内核未发布」的提示）。
 * 每个请求都会调用，所以快路径上只有一次时间比较和几次 stat。
 */
export function ensureKernelPublished(pluginDir, kernelRoot, now) {
  const t = typeof now === "number" ? now : Date.now();
  try {
    fs.mkdirSync(kernelRoot, { recursive: true, mode: 0o700 });
  } catch (e) {
    return null;
  }
  const files = kernelFiles(pluginDir);
  // 2 秒内、且插件目录与发布目录都没换，才不重复计算指纹：开发时连改几个文件也只会发布一次最终版本
  if (current.fingerprint && current.pluginDir === pluginDir && current.kernelRoot === kernelRoot && t - current.stamp < 2000) {
    try {
      if (fs.existsSync(fileIn(current.dir, "switchman.acp.index.js"))) return current;
    } catch (e) {
      // 落到下面重新发布
    }
  }
  const fingerprint = fingerprintOf(pluginDir, files);
  if (!fingerprint) return null;
  // 指纹变了，或者插件目录 / 发布目录换了，都要重新走一遍发布（同一版本在别的目录下可能还没发布过）
  if (fingerprint !== current.fingerprint || current.kernelRoot !== kernelRoot || current.pluginDir !== pluginDir) {
    // 别的进程（或上一次运行）可能已经发布过同一版本
    let dir = publishedDir(kernelRoot, fingerprint);
    if (!dir) {
      dir = fileIn(kernelRoot, fingerprint);
      const tmp = fileIn(kernelRoot, fingerprint + ".tmp");
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
      for (const name of files) fs.copyFileSync(fileIn(pluginDir, name), fileIn(tmp, name));
      // 声明成 ESM：目录里没有 package.json 时，Node 每次导入都会报 MODULE_TYPELESS_PACKAGE_JSON 警告
      fs.writeFileSync(fileIn(tmp, "package.json"), '{"type":"module","private":true}\n', { mode: 0o600 });
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(tmp, dir);
      const tmpJson = fileIn(kernelRoot, "current.json.tmp");
      fs.writeFileSync(tmpJson, JSON.stringify({ fingerprint, dir, files, publishedAt: t }), { mode: 0o600 });
      fs.renameSync(tmpJson, fileIn(kernelRoot, "current.json"));
    }
    current = { fingerprint, dir, pluginDir, kernelRoot, stamp: t };
    pruneVersions(kernelRoot, current.dir);
  }
  current.stamp = t;
  return current;
}

/** 只保留最近几个版本目录 */
function pruneVersions(kernelRoot, keepDir) {
  let names;
  try {
    names = fs.readdirSync(kernelRoot);
  } catch (e) {
    return;
  }
  const dirs = [];
  for (const name of names) {
    if (!/^[0-9a-f]{16}$/.test(name) || name === path.basename(keepDir)) continue;
    try {
      const p = fileIn(kernelRoot, name);
      if (fs.statSync(p).isDirectory()) dirs.push({ p, mtime: fs.statSync(p).mtimeMs });
    } catch (e) {
      // 跳过
    }
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  for (let i = KEEP_VERSIONS; i < dirs.length; i++) {
    try {
      fs.rmSync(dirs[i].p, { recursive: true, force: true });
    } catch (e) {
      // 删不掉就留着
    }
  }
}

/** 测试用：清掉内存里的发布状态 */
export function resetPublishState() {
  current = { fingerprint: null, dir: null, stamp: 0 };
}
