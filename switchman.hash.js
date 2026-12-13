// 内容哈希：ref 的唯一来源。桩里的 ref 与归档文件名都由它得出，
// 所以它必须满足三点——纯 JS（moejs 里没有 crypto）、确定性、两边逐位一致
// （同步中间件在 moejs 里算 ref，Bun 钩子用同一函数算出同一个文件名）。

const C1 = 0xcc9e2d51;
const C2 = 0x1b873593;

/** 老引擎没有 Math.imul 时的等价实现（标准 polyfill，结果逐位相同） */
function imulFallback(a, b) {
  const aHi = (a >>> 16) & 0xffff;
  const aLo = a & 0xffff;
  const bHi = (b >>> 16) & 0xffff;
  const bLo = b & 0xffff;
  return (aLo * bLo + (((aHi * bLo + aLo * bHi) << 16) >>> 0)) | 0;
}

const imul = typeof Math.imul === "function" ? Math.imul : imulFallback;

function rotl(x, r) {
  return (x << r) | (x >>> (32 - r));
}

/** murmur3 的 32 位终混 */
function fmix32(x) {
  x ^= x >>> 16;
  x = imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return x;
}

function mix(k) {
  k = imul(k, C1);
  k = rotl(k, 15);
  return imul(k, C2);
}

function hex8(x) {
  let s = (x >>> 0).toString(16);
  while (s.length < 8) s = "0" + s;
  return s;
}

/**
 * 64 位内容哈希，返回 16 位十六进制字符串。
 * 结构是 murmur3 风格：每次取 2 个 UTF-16 码元拼成 32 位，交替混入两个状态字，
 * 末尾交叉并各自终混。十万量级的归档文件出现碰撞的概率约 5e-10。
 */
export function hash64(s) {
  const n = s.length;
  let h1 = 0x9747b28c ^ n;
  let h2 = 0x85ebca6b ^ imul(n, 0x9e3779b1);
  const blocks = n >> 1;
  for (let i = 0; i < blocks; i++) {
    const j = i << 1;
    const k = mix(s.charCodeAt(j) | (s.charCodeAt(j + 1) << 16));
    if (i & 1) {
      h2 ^= k;
      h2 = rotl(h2, 13);
      h2 = (h2 + h1) | 0;
      h2 = (imul(h2, 5) + 0x561ccd1b) | 0;
    } else {
      h1 ^= k;
      h1 = rotl(h1, 13);
      h1 = (h1 + h2) | 0;
      h1 = (imul(h1, 5) + 0x561ccd1b) | 0;
    }
  }
  // 奇数长度：最后一个码元单独混入
  if (n & 1) h2 ^= mix(s.charCodeAt(n - 1));
  h1 = (h1 + imul(h2, 0x27d4eb2f)) | 0;
  h2 = (h2 + imul(h1, 0x165667b1)) | 0;
  h1 = fmix32(h1 ^ (h2 >>> 15));
  h2 = fmix32(h2 ^ (h1 >>> 13));
  return hex8(h1) + hex8(h2);
}
