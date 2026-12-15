# Switchman（magpie-switchman）

[English](#english) · 一个 [magpie](https://github.com/yetone/magpie) 网关插件：**自动、可逆地折叠上下文**。折叠策略的内核取自 [bili](https://github.com/ranxianglei/billion-context)（billion-context）的 acp-kernel，搬到了网关这一侧，所以不挑客户端——只要请求经过 magpie，无论是哪个 Agent、哪种协议都生效。

- **四种协议**：Anthropic Messages、OpenAI Chat Completions、OpenAI Responses、Google Gemini。
- **原地折叠**：不删消息、不并消息，只把已经用不到的大段内容换成一行占位符（桩）。消息条数、块顺序、工具调用与结果的配对、缓存断点全部不变。
- **可逆**：原文由 Bun 钩子按内容哈希落盘归档，桩里写着路径，模型用自带的读文件工具就能取回。
- **缓存友好**：桩是确定性的，客户端每轮重发历史时同一单元得到逐字节相同的桩；没有东西可折的请求原字节放行。
- **不出错时零影响**：任何异常、超时都原样放行；改写途中出错会整体撤销。
- **模型自己写摘要**：客户端装了注册压缩工具的插件（如 [magpie-switchman-zcode-plugin](https://github.com/mrzturn/magpie-switchman-zcode-plugin)）时，旧对话由模型按 bili 的分层规则压成摘要块——增长 22,500 token 且可压缩量 50,000 token 触发，T1 → T2 → T3。
- **零依赖**：纯 JS，中间件部分跑在 magpie 网关进程内的 moejs 里，钩子部分跑在 Bun 宿主里。

## 它解决什么

Agent 会话的主体不是对话，而是工具输出：命令结果、读出来的文件、搜索命中。这些内容在被读到之后就用不到了，却每轮都原样重发，直到撑满上下文窗口，客户端只好做一次有损的摘要压缩——压掉的不只是旧输出，也包括当时的细节。

Switchman 在请求离开网关之前，把离开新鲜区的大段工具输出换成桩：保留首尾几行和"这是什么、多大、命令是什么"，其余换成一个指向归档文件的引用。模型平时不需要原文；需要的时候按路径读回来。

## 效果长什么样

一份 186 行、约 2,900 token 的构建输出，发给模型时是这样（132 token）：

```
[switchman folded · tool result Bash · ~2,865 tok · 186 lines · ref 1f120cc46963928c · cmd: npm run build
$ npm run build
> magpie-switchman@0.1.0 build
[… 181 lines omitted …]
dist/assets/chunk-178.js 136.9 kB │ gzip: 39.7 kB
dist/assets/chunk-179.js 137.6 kB │ gzip: 39.9 kB
✓ built in 3.42s
[full text: /home/you/.config/magpie/switchman/archive/1f/1f120cc46963928c.txt — read it with your file tools to recover the original]
```

客户端自己的会话记录不受影响：只有发给模型的视图变了。

## 安装与启停

在 magpie 0.1.6300 上开发与实测。

```sh
magpie plugin add /path/to/magpie-switchman   # 本地目录；发布到 npm 后也可以直接写包名
magpie plugin list                            # 应能看到 onRequest / onEvent 与 async gateway hook
magpie plugin off <路径>                      # 暂停
magpie plugin on <路径>                       # 恢复
magpie plugin rm <路径>                       # 卸载（归档目录不会自动删除）
```

装上即生效：默认 `mode: fold`，对全部 Agent、全部四种协议生效。想先观察再放开，见[配置](#配置)里的 `mode: log`。

配置写在 magpie 交给插件的 options 里，命令行或 magpie 设置界面的插件页都可以：

```sh
magpie plugin options /path/to/magpie-switchman '{"mode":"fold","archiveDir":"/home/you/.config/magpie/switchman/archive"}'
magpie plugin options /path/to/magpie-switchman     # 查看
```

注意这条命令是**整体替换**：没写的项回到默认值。建议把 `archiveDir` 写成绝对路径（默认值是 `~` 写法，桩里会提示 `~` 是 home 目录，但有些读文件工具只收绝对路径）。

## 工作原理

### 原地折叠

一个"单元"是一段可以独立替换的文本：一条工具结果、一条正文、或工具调用参数里最长的那个字符串（例如 Write 的 `content`）。折叠就是把单元的内容换成桩，别的一概不动。于是：

- 不会出现"有 `tool_result` 却没有配对的 `tool_use`"，也不会破坏角色交替；
- Anthropic 的 `thinking` 块、Gemini 带 `thoughtSignature` 的 part、OpenAI 的 reasoning 条目一律只计入 token、从不改写；
- 客户端标了 `cache_control` 的块不增删，缓存断点还在原位。

### 三道闸与新鲜区

一个单元折不折，只取决于**它之前的内容**（累计可见量）和它自己。三道闸从松到紧：

| 闸门 | 条件 | 折什么 |
|---|---|---|
| **huge** | 单元 ≥ `hugeToolTokens`，且已离开新鲜区 | 不看总压力，直接折（bili 的"到达即存"） |
| **budget** | 前缀可见量已超过预算，且单元 ≥ `minFoldTokens` | 工具结果 |
| **emergency** | 前两道之后可见量仍压不到 `emergencyRatio` 以下 | 从新往旧折更多种类：更小的工具结果、长的 assistant 文本、超长的用户消息、调用参数，直到降到目标线 |

新鲜区是结尾的保护区：至少 `keepRecentMessages` 条，并且一直保护到累计超过 `keepRecentTokens`。新鲜区里的工具结果，它配对的那次调用也一并留下。system、工具声明永远不折；用户消息只在 emergency 里、且超过 `userFoldTokens`（粘贴进来的一大段）时才折。

另有两条保底规则：

- **折了必须更省**：桩的 token 超过原文一半的单元不折。完整的首尾预览太贵时自动缩成一行头、一行尾。
- **输出预留**：窗口里先扣掉输出预留（`max_tokens` 与 `outputReserveRatio` 取大），输入真正能用的是剩下的部分。

以 50 万窗口、`max_tokens` 128000 的请求为例：预留 128000，可用 372000，预算 275000，紧急线 360840，目标线 297600。

### 为什么能保持前缀缓存

客户端每轮都重发完整历史。同一个单元在每一轮里，它之前的内容都一样，所以每一轮都得到同一个决定、渲染出逐字节相同的桩。结果是：

- 已经折过的不会展开（历史变长只会让更多单元离开新鲜区），新折的总发生在新鲜区边界附近，缓存损失只有那一小段；
- 没有任何折叠时中间件返回 `undefined`，magpie 把客户端的原始字节原样发出去。

### 归档与取回

magpie 先跑 Bun 钩子、再跑同步中间件。两边调用**同一个纯函数**算出同一份计划：钩子把每个将被折叠的单元原文写进 `<archiveDir>/<ref 前两位>/<ref>.txt`，中间件随后把桩写进请求体。`ref` 是原文的 64 位内容哈希，所以：

- 同一段输出出现多少次、跨多少个会话，都只存一份；重复请求只是确认"文件已经在"；
- 桩里有首尾预览、token 数、行数、命令，不取回也大致知道里面是什么。

## 摘要压缩：让模型自己写摘要

占位符只能回收"大到已经不值得看"的输出。对话的主体是大量中小消息——讨论、决策、来回的排错——它们只有模型自己能判断哪些已经用完。bili 的做法是让模型自己写摘要（`compress`），再按层蒸馏。本插件移植了同一套内核（`switchman.acp.*.js`）：

```
请求 ──▶ Bun 钩子
          认工具 → CCR 折叠 → 分配 ref → 裁掉已折进块里的历史、原位放摘要
          → 判断要不要发 nudge → 写回请求体 → 落盘（状态 / 消息库）
       ──▶ 同步中间件（兜底的 CCR）──▶ 上游模型 ──▶ 模型调用 compress
                                                      │
                              ZCode 插件（magpie-switchman-zcode-plugin）
                              按会话 id 找到同一份状态 → 加载这里发布的同一份内核 → 执行 → 写回
```

摘要要模型来写，所以这件事必须由两个项目配合：网关这边拥有状态、改写每个请求；客户端插件（ZCode 配套插件见 [magpie-switchman-zcode-plugin](https://github.com/mrzturn/magpie-switchman-zcode-plugin)）负责注册与执行工具。两边靠会话 id（网关的 `ctx.session` = 插件拿到的 `_meta.session_id` 去掉 `sess_` 前缀）和共享目录对上。

**启用条件**：请求里声明了 `compress` 工具，且至少有一个同前缀的同伴（`decompress` / `search_context` / `acp_status`）——只认一个叫 `compress` 的工具不够，别的插件完全可能有个压缩文件用的 `compress`。没装客户端插件的 Agent 一切照旧。

### 触发规则

与 bili 默认配置一致，全部是绝对 token 数、不随窗口放大：

| 触发 | 条件 |
|---|---|
| **T1**（折原文） | 自上次锚点以来累计增长 ≥ 22,500，且可压缩的原文 ≥ 50,000 token |
| **T2**（蒸馏 T1 块） | T1 块的摘要合计 ≥ 75,000 token（或块数达到阈值），且压得过 T1 的可压缩量 |
| **T3**（再浓缩 T2 块） | T2 块的摘要合计 ≥ 75,000 token，且压得过 T1、T2 |
| **压力层** | 上下文用到窗口的 75%：每轮都提醒，直到回落；95% 为紧急 |
| **升级带** | 上下文在 70%–75%：T2/T3 的摘要达到 25,000 token 就提前蒸馏 |

22,500 = `max(20,000, 0.45 × 步长 50,000)`。token 数优先取上一次响应实报的值（Bun 钩子的 `onResponse` 记下），没有才估算；第一份实测读数会把基线从估算值重新锚定。

「增长」从最近的水谷起算：所有锚点都是低水位线，只随观测到的 token 数下移、从不上移。会话的第一轮把基线钉在起点；nudge 发出、压缩成功都重设锚点。

### 分层

- 用消息 ref 指定范围（`m00150–m00220`）→ **T1 块**；范围内已有的 T1 块会被并进来。
- 用块 id 指定范围（`b3–b7`）→ 把这些块蒸馏成上一层：T1 → T2 → T3，最高 T3；范围内的原文一并吸收。

每层有自己的规则文本（T1 要求自包含、保留路径/签名/决策理由；T2 只留决策与结论；T3 是一行一个事实的索引），全部逐字取自 bili 的 acp-kernel。

### 结构与安全

- **前沿追加与缓存保护**：默认启用 `appendOnly: true` 并以 `preserveRecentSteps: 3` 保留结尾最近 3 步（一步 = 模型的一次输出：思考 + 工具调用 + 工具结果，其间的用户消息一并留下），每次 T1 折叠必须严格追加在「系统提示 + 固定前缀 + 已有固定块」之后、并覆盖其后直到保护尾起点的**全部**可压缩前沿——拒绝跳空、拒绝前插、拒绝在保护尾之前留下未压缩内容，确保已有前缀逐字节不变；保护尾本身的前缀缓存会在每次折叠时失效一次（保留最近几步的固有开销，配 `preserveRecentSteps: 0` 可关）。
- **强制追打与协议级升级**：触发压缩后进入挂起锁（`pendingTier`），首轮仅注入 `[MANDATORY COMPRESSION REQUIRED]` 指令而不改 `tool_choice` 以保本轮缓存命中；若模型未执行，次轮起立即每轮追打 `[MANDATORY COMPRESSION OVERDUE]` 并按 `forceToolChoice: "escalate"` 升级协议级强制调用 `compress`（Anthropic 开启 `thinking` 时自动跳过避免 400；其它不支持的上游遇到重试时自动熔断回退）。
- **折叠轮降思考**（默认开）：带强制压缩指令的那一轮只要求写摘要，`compressThinking` 默认 `"min"`，把请求里已有的思考参数降到当前模型支持的最低档——网关只能从请求体里已有的参数判断：effort 类档位（Anthropic 的 `output_config.effort`、Chat 的 `reasoning_effort`、Responses 的 `reasoning.effort`）降为 `low`（`none` / `minimal` 只有部分模型支持，不贸然用）；`budget_tokens` / `max_output_tokens` / Gemini 的 `thinkingBudget` 降到低档预算；Gemini 的 `thinkingLevel` 降为 `minimal`；只有开关没有档位的模型（如 GLM 式 `thinking: { type: "enabled" }`）退到关闭。`"off"` 该轮直接关闭思考（Anthropic 关闭后协议级 `tool_choice` 强锁才可用），`"keep"` 不动（`"low"` 是 `"min"` 的旧名）。只改请求体里已有的字段、不动消息内容，所以不影响前缀缓存。出异常时本会话自动熔断为 `keep`（`state.meta.thinkingUnsupported`），判法有三种：降档后上游返回 400（与 `tool_choice` 同一判法，同一条消息重试即回退）、模型把调用写成了回复正文（见下面「正文形式的 compress 调用」）、降过思考的那一轮回复里一个工具调用都没发。实测 glm-5.4 在 low 档的折叠轮有相当概率出现后两种情况，这类会话会在出过一次异常后自动退回不降。日志里折叠轮带 `[thinking: <改动的字段>]`，没降下来时记 `[thinking: n/a(<请求里的思考参数>)]`，熔断的那一轮记 `[thinking: fused(400)]` 或 `[thinking: fused(no-tool-call)]`。
- **摘要模式关闭原地 CCR**：`ccrInSummaries` 默认为 `false`（且同步中间件对含摘要工具的请求直接旁路），避免工具结果离开新鲜区时反复原地改写消息体打穿 Prompt Cache。
- **原子**：工具调用与它的结果、推理块与它后面的正文，永远一起折或一起留。范围会先向外扩到原子边界；含图片、签名或受保护首条消息的不可折原子会原位保留，前沿自动跨过它们。
- **必须更省**：原文不足 5,000 字符的范围被拒绝；摘要过短（< 50 字符）或过长（> 20,000）被拒绝，并逐条给出原因。
- **已完成的 compress 轮退出视图**：compress 调用、它的结果、以及同一段里写摘要的思考（模型往往先把整份摘要打一遍草稿再原样写进调用参数）在摘要块建立后整个不再发送——摘要已经由块渲染，留着只会在摘要块之间夹一段永不折叠的长思考。最新一次还没有对应块的调用（失败、待重试）连思考原样保留，它的回执是模型确认结果的依据；同一轮里还有别的工具调用留在视图时，思考也不动（带工具调用的消息必须带着自己的思考）。照抄旧调用的参数再调一次仍会被拒绝，并说明原因。
- **正文形式的 compress 调用自愈**：模型偶尔不发出工具调用，而是把整条 `<compress 工具完整名>({"content": …})` 写成一行回复正文——它不是真的调用，不会被执行。强制压缩指令里明确要求必须是真实的工具调用；万一仍出现，网关在下一次请求里认出这种正文并兜底：参数按与真实调用相同的校验路径补执行（范围须是当前前沿，前沿之后新长出的内容不算缺口；多坨并存时从最新一坨试起），建成块就按建块后的状态重算视图与 nudge，挂起的强制压缩随之解除；无论成败，这些正文连同同一段里写摘要的思考都从发给模型的请求里摘掉（模型不会再照着它写一遍），也不算模型的一步。每个调用只处理一次（`state.meta.textCalls`）；出现过一次就熔断本会话的降思考（`thinkingUnsupported`）。客户端界面里已经显示出来的那一段文字网关改不了。日志里记 `text-call N(applied M)`。
- **历史被重写**（客户端自己压缩过、用户回退或分叉）：旧的 ref 全部作废，会话状态从头建立。
- 请求体没动过的部分逐字节不变：字符串 `content` 仍是字符串，客户端打的 `cache_control` 原位保留。

### 发布内核给客户端插件

ZCode 安装插件时是把它**拷贝**进自己的缓存目录，没法靠相对路径找到这里的内核。所以 Bun 钩子把内核模块发布到 `<kernelDir>/<指纹>/`，由 `current.json` 指明当前版本；指纹由文件大小与修改时间算出，没变就什么都不做。客户端插件从那里加载，两边跑的永远是同一份代码。

发布的文件 = `switchman.acp.*.js` 加上它依赖的 `switchman.tokens.js` / `switchman.hash.js` / `switchman.options.js` / `switchman.stub.js`，目录里另有一份 `package.json`（`"type": "module"`），客户端直接 `import` 不会有警告。

## 每步明细

摘要模式下，每个主线请求在会话目录里追加一行 `turns.jsonl`，记下这一步上下文的完整拆分，供 ZCode 插件的「上下文 DNA」面板画图：

| 字段 | 内容 |
|---|---|
| `v` | 记录格式版本：`2` 起，已完成的 compress 轮（思考 + 调用 + 结果）不在视图里；`1` 的历史步仍按旧规则（旧调用换成短指针）还原 |
| `est` | 按阅读顺序逐条归类的估算：`system` 系统提示（含压缩提示）、`tools` 工具声明、`summary` 摘要块、`user` / `assistant` / `reasoning`、`toolCall` / `toolResult`、`folded` 已折成桩的工具结果、`meta` 压缩工具自身的调用与结果、`nudge`、`other` |
| `blocks` | 这一步视图里的摘要块清单：编号、层级、覆盖范围、原文与摘要的 token 数、取代了哪些子块 |
| `events` | 这一步记下的结构性事件：`start` / `reset`、`block`（生成摘要块）、`distill`（多块蒸成一块）、`expand`（块被展开）、`nudge`（内核提示压缩） |
| `folds` / `ccr` | 视图里的桩（归档 ref、原文 token）；`ccr` 是其中这一步**新**折的 |
| `ops` / `growth` / `thr` | 内核决策的依据：T1 可压缩原文、T2 / T3 待蒸馏、自上次提示以来的增长、三档阈值 |
| `usage` | 上游实报的提示与输出 token，响应回来后补上；没有等到响应的那一步标 `abandoned` |

同一个内核模块 `switchman.acp.census.js` 负责逐条归类：网关落盘与客户端插件画 DNA 用的是同一份代码，所以面板里「这一步的拆分」与时间线上那一步完全对得上。写入是尽力而为——磁盘不可写时请求照常，magpie 日志里有一行 `turns not written`。会话被重置时随目录一起从头记；侧路请求（同一会话历史的辅助请求）不记。

## 配置

| 选项 | 默认值 | 说明 |
|---|---|---|
| `mode` | `"fold"` | `fold` 折叠并改写；`log` 只算不改，用于上线前观察；`off` 完全旁路 |
| `contextWindow` | `0` | 所有模型统一的窗口；`0` = 按模型名查表 |
| `defaultContextWindow` | `200000` | 表里查不到的模型 |
| `modelWindows` | `{}` | 用户覆盖：`{ "关键字": 窗口, "/正则/i": 窗口 }`，按书写顺序首个命中 |
| `outputReserveRatio` | `0.25` | 输出预留的下限（窗口的比例）；请求里的 `max_tokens` 更大时按 `max_tokens` 算 |
| `tokenScale` | `1` | token 估算的整体缩放，见[日志](#日志) |
| `hugeToolTokens` | `4000` | huge 闸的门槛 |
| `minFoldTokens` | `800` | budget 闸的门槛 |
| `budgetRatio` | `0.55` | 预算 = 窗口 × 这个比例，再与"可用 × 0.85"取小 |
| `keepRecentMessages` | `3` | 新鲜区至少保护结尾这么多条 |
| `keepRecentTokens` | `20000` | 新鲜区一直保护到累计超过这么多 token |
| `emergencyRatio` | `0.9` | 紧急线的比例（再与"可用 × 0.97"取小） |
| `emergencyTargetRatio` | `0.75` | 紧急折叠的目标线（再与"可用 × 0.8"取小） |
| `emergencyMinToolTokens` | `600` | 紧急时工具结果折到多小 |
| `emergencyTextTokens` | `1200` | 紧急时 assistant 文本超过这么多才折 |
| `userFoldTokens` | `8000` | 用户消息超过这么多、且仅在 emergency 里才折（同 bili 的 `TURN_ANCHOR_MAX_TOKENS`） |
| `foldToolArgs` | `"never"` | 工具调用参数（如 Write 的 `content`）：默认不折——它是模型自己写的内容，折掉会让它记不清写过什么；`emergency` 只在紧急闸里折；`always` 与工具结果同等。折的时候桩里不保留任何正文行 |
| `foldArgsTokens` | `4000` | 调用参数的门槛 |
| `stubHeadLines` / `stubTailLines` | `2` / `3` | 桩保留的首/尾非空行数 |
| `stubLineChars` | `120` | 桩里每行的最大宽度 |
| `archive` | `true` | 是否归档原文；`false` 时桩里不给路径，只留首尾预览 |
| `archiveDir` | `"~/.config/magpie/switchman/archive"` | 归档目录，建议写绝对路径 |
| `archiveMaxAgeDays` | `30` | 归档多少天没被引用后清理；`0` = 永久保留 |
| `agents` | `[]` | 只对这些 Agent 生效（magpie 的 `ctx.agent`，不分大小写）；空 = 全部 |
| `protocols` | 四个全部 | 限定协议：`anthropic` `chat` `responses` `gemini`（也认 `openai`、`google` 等写法） |
| `log` | `"fold"` | `fold` 只在发生折叠时打日志；`always` 每个请求都打；`never` 不打 |
| `logUsage` | `true` | 回复里带 usage 时，对照"估算 vs 实际"再打一行 |
| `gatewayTimeoutMs` | `10000` | Bun 钩子的预算（magpie 限制在 100–30000） |
| `summaries` | `true` | 摘要压缩：请求声明了 `compress` 及同前缀的同伴工具时启用；`false` 完全关闭 |
| `ccrInSummaries` | `false` | 摘要模式下是否仍先做原地 CCR 工具结果折叠；默认关闭，防止新鲜区边界改写打穿 Prompt Cache |
| `acp` | `{}` | 传给摘要内核的配置覆盖，键名见 `switchman.acp.config.js`（`appendOnly`、`forceToolChoice`、`compressThinking`、`growthFloor`、`preserveRecentSteps`、`preserveRecentMessages`、`tiersEnabled`…） |
| `sessionsDir` | `""` | 会话数据目录（状态、消息库、usage）；空 = 与归档目录并列的 `sessions/` |
| `kernelDir` | `""` | 内核发布目录（客户端插件从这里加载内核）；空 = 与归档目录并列的 `kernel/` |
| `sessionMaxAgeDays` | `7` | 多少天没活动的会话数据会被清理；`0` = 永久保留 |

每一项都容错：写错类型、越界的值退回默认，配置错误不会让请求失败。

内置窗口表按顺序首个命中，同族模型各通道窗口不一致时取保守值（窗口估大了会超窗报错，估小了只是折得早一点，而折叠是可逆的）。数据核对于 2026-12；模型更新后用 `modelWindows` 覆盖。

## 日志

macOS 上在 `~/Library/Logs/magpie/app.log`，`grep switchman` 即可：

```
switchman zcode/anthropic [fold] folded 62 (huge 7, budget 7, emergency 48) · est 436k→309k tok · window 500k budget 275k emergency 378k · fresh 18/277 rows · 63ms
switchman usage: actual input 396k tok (cache read 0) · estimated after 309k, before 436k, folded 62
```

第一行是每个请求的折叠结果；第二行在回复带回 usage 时出现，拿上游实报的输入 token 数对照估算值。

token 是估算的，不是数出来的（网关里没有各家的 tokenizer）。密度系数用 365 条真实请求（ZCode → magpie → GLM-5.4，以上游实报为准）回归校准：真实会话里误差中位数约 +2%、九成在 +6% 以内，刻意略偏高——估高了只是折得早一点，估低了则可能来不及折。个别请求会偏得更多（实测见过 +14%），大量重复字符的内容会偏得更多。

别的 tokenizer（Claude、GPT）对同样的内容更省，这套系数会再高估一两成。想更贴合时看 `usage` 行：`actual input` 持续明显低于 `estimated after`，就把 `tokenScale` 调小（例如 `0.85`）。

## 协议支持

| 协议 | 端点 | 会折的 | 从不动的 |
|---|---|---|---|
| Anthropic Messages | `/v1/messages` | `tool_result` 的文本；assistant / user 文本；`tool_use.input` 里最长的字符串 | `thinking` / `redacted_thinking`、图片、`system`、`tools`、`cache_control` |
| OpenAI Chat Completions | `/v1/chat/completions` | `role: "tool"` 的 `content`；assistant / user 文本；`tool_calls[].function.arguments` 里最长的字符串 | system / developer 消息、`reasoning_content`、图片、`tools` |
| OpenAI Responses | `/v1/responses` | 结果条目（`function_call_output` 等）的 `output`；`message` 文本；调用参数里最长的字符串 | reasoning 条目、`instructions`、`tools`、服务端工具条目 |
| Google Gemini | `/v1beta/models/…:generateContent` | `functionResponse.response` 里的文本；model / user 文本；`functionCall.args` 里最长的字符串 | 带 `thoughtSignature` 的 part（文本、调用、函数响应）、`thought` 文本、`inlineData` / `fileData`、`systemInstruction`、`tools` |

camelCase 与 snake_case 的字段写法都认。协议名先信 magpie 给的 `ctx.protocol`，与请求体形态对不上时按形态兜底；都对不上的请求原样放行。

## 与 bili 的关系

Switchman 的折叠策略直接取自 bili 的 acp-kernel（`kernel/src`）：

- **确定性占位符**（bili 的 CCR）：桩写明种类、大小、ref、命令，保留首尾几行；
- **到达即存**（`ccr.minToolTokens`）：大工具结果离开保留区就折，对应 `hugeToolTokens`；
- **只缩工具结果、不动配对的调用**；**固定最近几步**（`preserveRecentSteps` 按模型输出的步数留尾，默认 3；`preserveRecentMessages` / `preserveRecentTokens` 按条数、token 留尾，默认 0）；**超长用户消息才折**（`TURN_ANCHOR_MAX_TOKENS = 8000`）；
- **紧急安全阀**：常规规则压不住时才动正文；

- **模型自写摘要与分层蒸馏**（`compress` 与 T1 / T2 / T3）：触发阈值、决策顺序、戳记规则、四段规则文本都照搬 acp-kernel；
- 协议识别口径同 `detectWireFormat`，带 `thoughtSignature` 的 part 不可改。

位置带来的不同：bili 跑在客户端侧，有跨请求的状态、能调模型、能注册工具；Switchman 跑在网关里。网关自己不执行工具，所以——

- **摘要由谁来执行**：网关负责"何时提醒、折哪段、状态跟踪、重建视图"，摘要文本由模型写、由客户端插件执行（[magpie-switchman-zcode-plugin](https://github.com/mrzturn/magpie-switchman-zcode-plugin)）。没装插件的 Agent 只有确定性占位符这一层：信息不丢，只是挪到了磁盘上。
- **取回走文件**。bili 注册了取回工具 `acp_retrieve`，把原文作为工具结果送回对话，只有超长原文才导出成文件让模型自己读；占位符这一层只有后一种方式——把路径写进桩，模型用 Agent 自带的读文件工具去读。代价是默认目录的 `~` 写法对个别只收绝对路径的工具不够友好，所以建议配成绝对路径。
- **结构安全靠"原子"**：bili 先把配对的另一半拉进范围、再做回合完整性校验；这里在折叠前就把"调用 + 结果 + 推理"并成不可分割的原子，范围只在原子边界落刀，等价但更直接。
- **没移植的部分**：规则工具（`acp_rule`）、外部摘要器、提示词包切换、缓存对账面板，以及大量按 issue 逐个打补丁的恢复阶梯——这里保留它们背后的不变量，不保留补丁本身。
- 换来的好处是**与客户端无关**：改请求这一半对所有 Agent 生效，客户端的会话记录也完全不被改写。

## 限制

- 折叠的目标是把可见量压在紧急线以下；如果会话里全是折不动的小消息，压不下去时不会碰新鲜区，这时由客户端自己的压缩兜底。
- OpenAI 已废弃的旧式函数调用（`function_call` / `role: "function"`）不折，原样放行。
- `usage` 对照行依赖回复事件里的 usage，目前只在 Anthropic 与 Responses 协议的流式回复上输出。
- 钩子归档是尽力而为：磁盘写满、目录不可写时请求照常折叠，但相应的桩取不回原文（桩里仍保留首尾预览）。magpie 日志里会有钩子的错误。没归档到的单元下次请求会再试。
- magpie 的热加载只看入口文件（`switchman.middleware.js`）的修改时间。改了其它源码后要 `magpie plugin off` 再 `on`（或 touch 入口文件）才会生效。
- 摘要压缩支持全部四种协议（Anthropic、Chat Completions、Responses、Gemini），但需要客户端装有注册 `compress` 工具的插件（现成的是 [magpie-switchman-zcode-plugin](https://github.com/mrzturn/magpie-switchman-zcode-plugin)）。其它 Agent 想用，需要按同样的工具名与约定自行注册。
- 会话 id 取自 magpie 的 `ctx.session`（退一步用 `metadata.user_id` 里的 `session_id`）。两者都没有的请求不走摘要模式。
- 摘要的质量取决于模型：它可能在该折的时候不折，也可能写出偏薄的摘要。规则文本在尽力约束，回执与 `acp_status` 让它看得到结果，但内核没法替它判断"这段是否真的用完了"。
- 每步明细里的类别拆分是**估算**（上游只报总数）；图片、文档这类不透明块按字符量不出 token。客户端面板用最近几步「实报 ÷ 估算」把拆分校准到实报的总量上，并标明哪些是实报、哪些是估算。

## 隐私

归档的是**对话原文的明文**：工具输出、assistant 消息等。文件权限 `0600`、目录 `0700`，只给本机当前用户；按内容哈希命名，30 天没有被任何请求引用后自动清理。不想要这份落盘就设 `archive: false`——折叠照常工作，只是不可取回。卸载插件后归档目录不会自动删除，需要自己删 `~/.config/magpie/switchman`。

摘要压缩另有**会话数据**（`sessions/<会话 id>/`）：状态、消息库（同样是对话原文，供取回与检索）、实测 token 数、模型与工具名，以及每步明细 `turns.jsonl`（只有 token 拆分、块编号与事件，不含正文）。权限同样是 `0600`，7 天没有活动后整个会话目录被清理（`sessionMaxAgeDays`）。不想要就设 `summaries: false`。`kernel/` 下是内核代码的副本，不含对话内容。

## 开发

```sh
npm test          # Node 18+，无依赖，236 个用例
```

| 文件 | 职责 |
|---|---|
| `switchman.middleware.js` | 同步中间件入口（moejs）：算计划、改写、打日志 |
| `switchman.hooks.js` | Bun 钩子入口：摘要压缩 → 归档；响应里记 usage |
| `switchman.plan.js` | 请求级入口：选适配器 → 扫描 → 算计划；作用范围判定 |
| `switchman.kernel.js` | 折叠内核（纯函数）：三道闸、新鲜区、写回与整体撤销 |
| `switchman.proto.*.js` | 四个协议的适配器：哪些是单元、怎么原地写回 |
| `switchman.units.js` | 单元的构造与写回器 |
| `switchman.stub.js` | 桩的渲染、命令预览、归档路径 |
| `switchman.tokens.js` | token 估算 |
| `switchman.hash.js` | 64 位内容哈希（ref 的唯一来源） |
| `switchman.archive.js` | 归档落盘与过期清理（只在 Bun 侧使用） |
| `switchman.options.js` | 默认值、容错合并、内置窗口表 |
| `switchman.gateway.js` | 摘要压缩的每请求处理：认工具 → CCR → 内核 → 写回 → 落盘 |
| `switchman.session.js` | 会话存储：状态、消息库、usage、过期清理（只在 Bun 侧使用） |
| `switchman.turns.js` | 每步明细：从视图与决策拼出一行记录、追加与回填实报（只在 Bun 侧使用） |
| `switchman.kernel-publish.js` | 把内核发布到共享目录，供客户端插件加载（只在 Bun 侧使用） |
| `switchman.acp.*.js` | 摘要内核（纯函数，22 个模块）：`config` 默认值 · `state` 状态形状 · `refs` 消息编号 · `atoms` 原子 · `message` 公共小件 · `protect` 软保护区 · `recommend` 可压缩区间 · `nudge` 触发决策与文案 · `rules` 规则文本 · `parse` 参数解析 · `apply` 应用折叠与分层 · `view` 每请求视图 · `tools` 工具定义与系统提示 · `report` 状态与检索 · `census` 逐条归类 token（每步明细与面板共用） · `wire` 线协议拼装骨架 · `anthropic` / `chat` / `responses` / `google` 四协议适配 · `protocols` 协议分派 · `index` 公开入口 |

中间件与钩子必须是同一套判定：任何影响"折哪些"的改动都只应落在 `switchman.plan.js` / `switchman.kernel.js` 里，两边自动一致。`test/archive.test.js` 里有钩子与中间件计划一致性的用例。

摘要内核的同一个不变量更要紧：**网关钩子与客户端插件必须跑同一份代码**。`switchman.acp.index.js` 是唯一的公开入口；它只依赖 `switchman.tokens.js`、`switchman.hash.js`、`switchman.options.js`、`switchman.stub.js`，这些加上 `switchman.acp.*.js` 就是发布的全部文件（`switchman.kernel-publish.js` 的白名单）。

## 实测记录

以下均在 2026-12-13 于本机 magpie 0.1.6300 上完成，上游为 GLM-5.4。

- **单元测试**：101 个用例全部通过（Node 18+）。
- **四种协议的真实请求**：各自触发 huge、budget、emergency 三道闸，上游全部返回 200，中间件耗时 16–50 ms。
- **归档与幂等**：归档文件与原文 sha256 一致；原样重发得到同一个折叠决定，不产生新文件。
- **取回闭环**：只给模型一个读文件工具、问被折叠输出的最后一行行号，它按桩里的路径发起了读取，回传内容后答对；第二轮 `cache_read_input_tokens` 为 33216，说明折后的前缀被上游缓存命中。
- **真实 Agent 会话**：ZCode 的真实请求（估算 43.6 万 token）折叠 14 个与 62 个单元后上游正常返回，耗时 43–63 ms；对留存的真实请求体离线回放，Node 与 Bun 的折叠指纹逐字节一致。

这些数据来自一次开发过程，样本有限；`tokenScale` 的建议值请以你自己日志里的 `usage` 行为准。

摘要压缩的实测（ZCode 桌面端 + magpie 0.1.6300，上游 GLM-5.4，500K 窗口，默认配置）：

- **双回合低上下文与前缀缓存**：新会话连续读 39 个源码文件后，第 8 请求在 `ctx 74.2K/500K (15%) · growth 48.8K/22.5K · T1 53.3K/50.0K` 触发首次 T1 nudge；模型免审批调用 `compress` 折叠 103 条消息生成 `b1`，上下文由 81.7K 降至 31.6K（降 61.3%），随后各轮前缀缓存命中 81%–99.5%。跨越回合边界（含 ZCode 标题生成与记忆提取 `sidecar` 辅助请求）后，下一回合首请求仍命中上一轮前缀缓存 98.6%（71.6K/72.6K），继续触发第 2 次 T1 压缩生成 `b2`、`b3`，上下文由 83.2K 降至 37.1K（降 55.4%），全程零重置。
- **长对话稳定性**：连续 118 个真实请求（累计 1,148 条消息、9 个 T1 块），零意外重置，上下文维持在 62K–143K，稳态缓存命中 88%–99.5%。
- **T1 → T2 → T3 完整链路（离线网关回放）**：500K 窗口 1,500 轮零重置（65 次 T1 + 6 次 T2，上下文稳在 67K–132K）；128K 窗口 1,200 轮零重置（53 次 T1 + 22 次 T2 + 3 次 T3，累计折掉超 1,000 万 token 原文，末尾上下文 78K）。

---

## English

Switchman is a plugin for the [magpie](https://github.com/yetone/magpie) gateway that folds context automatically and reversibly. The folding policy comes from [bili](https://github.com/ranxianglei/billion-context)'s acp-kernel, moved into the gateway so it works for any agent on the Anthropic, OpenAI Chat, OpenAI Responses and Gemini protocols. Spent tool output is replaced in place by a deterministic stub (first and last lines plus a content-hashed reference); a Bun hook archives the original on disk first, so the model can read it back with its own file tools. Message count, block order, tool-call pairing and cache breakpoints never change, stubs are byte-stable across turns, and a request with nothing to fold is passed through untouched. For model-authored tiered summarization (T1 → T2 → T3), pair it with the companion ZCode plugin [magpie-switchman-zcode-plugin](https://github.com/mrzturn/magpie-switchman-zcode-plugin). See the sections above for installation, options and limits; all option names and log lines are in English.

---

## 致谢

感谢 [bili](https://github.com/ranxianglei/billion-context) 的 acp-kernel 带来的灵感：让模型自己写摘要、T1 → T2 → T3 逐层蒸馏、确定性的占位符，这些核心思路都来自它。
