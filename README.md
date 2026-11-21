# 果唯云客服 OpenClaw Channel 插件

> 官网：[https://kf.guoway.net](https://kf.guoway.net) — 果唯云客服，一站式全渠道智能客服系统，支持网站、App、小程序、微信公众号等渠道接入。

把果唯云客服的访客消息接入 [OpenClaw](https://openclaw.ai/) Agent：

```
访客 ──消息──▶ 果唯云客服 ──WS bot_message_receive──▶ 本插件 ──▶ OpenClaw Agent
                    ▲                                                │
                    └────────── POST /api/v1/bot/messages ◀──────────┘
```

插件是一个标准 OpenClaw 渠道插件，不侵入客服服务端，也不依赖任何闭源组件。

## 特性

- **零 SDK 依赖**：直接导出手写 `ChannelPlugin` 对象，不导入 `openclaw/plugin-sdk/*`，纯 ESM + `ws`，升级宿主不容易因编译产物变化而崩溃
- **真实渠道语义**：`gateway.startAccount` 管理 Bot WebSocket 生命周期，`outbound.sendText` 支持 Agent 主动发消息
- **60 秒窗口适配**：服务端只等 60s，插件从消息到达起算默认 50s 发兜底（排队时间也计入），可配置 5–55s；超时会主动结束本轮并释放会话队列，迟到答案默认不再发送（与访客看到的兜底文案保持一致）
- **只发最终回复**：`block` / `tool` 中间产物全部丢弃，避免访客收到碎片；兼容 `queuedFinal` 兜底
- **会话级串行**：同一访客会话按顺序处理，不同会话并行，并发上限可配；某轮 Agent 超时悬挂时，同会话后续消息直接兜底，不会并发跑两轮 Agent
- **可靠投递**：`msg_id` 本地去重、`client_msg_id` 服务端幂等、长文本自动分块
- **转人工**：关键词直达人工；非文本消息（图片/文件等）提示后转人工
- **阶段过滤**：只处理机器人阶段（`serve_status=0` 且 `serve_type≠2`），已转人工/已关闭会话不再抢答
- **会话事件**：收到服务端 `session_transfer`（坐席接入）/ `session_closed`（会话关闭）后立即静默该会话——在飞轮次的回复不再发送、排队消息不再进入 Agent；插件自己发起的转人工也会立即静默，并把接口返回的排队态势（排队位次/在线坐席数）写入日志
- **连接自愈**：指数退避重连（1s–30s，带抖动）、401 自动刷新 token、`bot_auth_revoked` 自动重建连接；连续 5 次“连上就被踢”判定多实例占用同一 Bot，熔断为 `blocked` 并停止自动重连
- **出站不打架**：主动发消息复用 Gateway 已建立的 `ImClient`，不会新建 WebSocket 把正在收消息的连接踢掉
- **多账号**：一个插件进程可接多个 Bot；删除 `default` 不影响 `accounts` 下其他账号

## 要求

| 依赖 | 版本 |
| --- | --- |
| OpenClaw | ≥ 2026.8.1（插件 SDK / 渠道运行时） |
| Node.js | ≥ 22.12（由 OpenClaw 宿主提供） |
| 果唯云客服 | 管理后台已创建并启用 AI 机器人，拿到 **Bot ID** / **Bot Secret** |

> 兼容 OpenClaw 2026.10.x 的 `ctx.channelRuntime` 顶层结构（`routing` / `reply` / `session` 直接挂在运行时上），同时兼容旧版 `{ channel }` 嵌套结构。

> 本地只跑 `npm test` 时 Node 18+ 即可（使用内置 `node:test` 与 mock 服务，不需要真实客服服务端）。

## 安装

### 开发：软链安装

```bash
cd openclaw-guoway-channel
npm install
openclaw plugins install -l "$PWD"
openclaw plugins inspect guoway --runtime --json
```

`-l` 会创建软链，改代码后重启 Gateway 即可生效。

### 打包安装（推荐用于验收）

```bash
cd openclaw-guoway-channel
npm pack --pack-destination /tmp
openclaw plugins install npm-pack:/tmp/guoway-openclaw-guoway-1.1.0.tgz --force
openclaw plugins inspect guoway --runtime --json
```

### 发布到 npm 后

```bash
openclaw plugins install @guoway/openclaw-guoway
```

> 如果插件未自动启用：`openclaw plugins enable guoway`。

## 配置

编辑 `~/.openclaw/openclaw.json`（Windows：`C:\Users\<用户名>\.openclaw\openclaw.json`）：

```json
{
  "channels": {
    "guoway": {
      "enabled": true,
      "baseUrl": "https://kf.guoway.net",
      "botId": "bot_xxxxxxxx",
      "botSecret": "secret_xxxxxxxx",
      "dmPolicy": "open"
    }
  }
}
```

保存后重启 Gateway：

```bash
openclaw gateway restart
```

日志出现 `[guoway][default] Bot 已连接` 即接入成功。

### 多账号

顶层字段作为默认值，`accounts.<accountId>` 覆盖。**一旦配置了 `accounts`，只有其中的账号会启动**，顶层凭证不会额外启动一个 `default` 账号。

可以用 `defaultAccount` 指定多账号时的默认账号（影响 `channels status` 等默认选中的账号）：

```json
{
  "channels": {
    "guoway": {
      "baseUrl": "https://kf.guoway.net",
      "defaultAccount": "sales",
      "accounts": {
        "sales": { "botId": "bot_sales", "botSecret": "secret_sales" },
        "support": { "botId": "bot_support", "botSecret": "secret_support" }
      }
    }
  }
}
```

账号内可以继续覆盖 `dmPolicy`、`allowFrom`、`autoTransferKeywords`、`fallbackReply` 等任意顶层字段：

```json
{
  "accounts": {
    "sales": {
      "botId": "bot_sales",
      "botSecret": "secret_sales",
      "dmPolicy": "allowlist",
      "allowFrom": ["<visitorId 或 sessionId>"]
    }
  }
}
```

账号 ID 会出现在日志和 `openclaw channels status` 中。每个账号对应一条 Bot WebSocket。

### 环境变量兜底

以下变量只在配置缺省时使用，适合本地开发：

```bash
export GUOWAY_BASE_URL=https://kf.guoway.net
export GUOWAY_BOT_ID=bot_xxx
export GUOWAY_BOT_SECRET=secret_xxx
```

生产环境建议写在 `openclaw.json` 中，避免进程环境泄漏密钥。

### 配置项

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 是否启动该账号 |
| `defaultAccount` | string | 第一个账号 | 多账号时默认选中的账号 ID |
| `name` | string | `Guoway IM` | 账号显示名称 |
| `baseUrl` | string | `https://kf.guoway.net` | 客服服务端地址，支持 http/https |
| `botId` | string | — | 必填，机器人 ID |
| `botSecret` | string | — | 必填，机器人密钥（仅创建时展示一次） |
| `dmPolicy` | string | `open` | `open` 全部访客；`allowlist` 仅白名单；`closed` 不接收 |
| `allowFrom` | string[] | `[]` | 白名单，匹配 `visitor_id` 或 `session_id` |
| `autoTransferKeywords` | string[] | `["转人工","人工客服","找人工","人工"]` | 命中即转人工；设为 `[]` 关闭 |
| `transferOnUnsupported` | boolean | `true` | 收到非文本消息时是否转人工 |
| `fallbackReply` | string | 内置文案 | Agent 超时/异常/空回复时的兜底 |
| `fallbackOnEmpty` | boolean | `true` | Agent 返回空回复时是否发兜底 |
| `replyTimeoutMs` | integer | `50000` | 等待 Agent 的超时，范围 5000–55000 |
| `lateReplyGraceMs` | integer | `0` | 可选：兜底发出后的宽限期，设正数则 Agent 迟到的答案加「补充：」补发；默认 `0` 超时即弃，实测上限为 `59000 − replyTimeoutMs`（不会越过服务端 60s 窗口） |
| `greetingFastReply` | boolean | `true` | 纯问候（你好/hi/在吗等）由插件直接回接待语，不调用 Agent，避免准备超时误发兜底 |
| `skipKnowledgeForGreeting` | boolean | `true` | 关闭 `greetingFastReply` 时，问候仍跳过知识库检索（必然未命中且白等最长 3s） |
| `maxConcurrency` | integer | `8` | 不同会话之间的最大并发 |
| `blockCommandInput` | boolean | `true` | 访客消息命中命令/提示注入特征时直接回安全话术，不进入 Agent |
| `commandBlockReply` | string | 内置文案 | 命令/注入被拦截时回复访客的话术 |
| `guardAgentNotice` | boolean | `true` | 交 Agent 的正文标注「不可信外部输入 + 只读问答」（斜杠命令转义始终生效，不受该开关影响） |
| `sanitizeAgentOutput` | boolean | `true` | Agent 回复含终端输出/私钥等执行痕迹时替换为安全话术 |
| `knowledgeRequireSource` | boolean | `true` | 严格模式：Agent 未声明 `[来源:本地\|服务端\|通用]` 时一律追加「AI 生成」说明；宿主 Agent 无法遵守标记协议时可关闭 |
| `logLevel` | string | `info` | `debug` / `info` / `warn` / `error` |

## 使用

1. 启动 Gateway：`openclaw gateway`
2. 访客在网页/小程序发起咨询，Agent 自动接管并回复
3. 查看渠道状态：

   ```bash
   openclaw channels status
   ```

   插件实现了 `probeAccount`，宿主执行探测时会调用 `GET /api/v1/bot/ping` 验证凭证与在线状态。
   账号状态里每分钟刷新一次 `metrics`（`received/replied/expired/lateReply/failed` 等计数 + `queue_active/queue_pending/stale_dispatches` 水位），`openclaw channels status --json` 可直接采集；停止账号时再落一次最终快照。快照只含计数，不含会话或消息内容。
4. Agent 主动发消息时，`message` 工具的 `target` 传访客会话 ID（也兼容 `guoway:<sessionId>`、`session:<sessionId>`）。

## 行为与限制

- **60s 回复窗口**：服务端只等 60s，超时后会回退内置机器人或兜底提示。插件默认从消息到达起算 50s 发兜底（排队等待同样消耗预算），务必保持 `replyTimeoutMs < 60000`；超时会结束本轮并释放队列。
- **迟到补发（`lateReplyGraceMs`，默认关闭）**：默认 0，超时后 Agent 再返回的答案直接丢弃，`stats.expired` 计数、日志告警「回复已超时，迟到答案未发送」。设成正数（如 5000）才会进入宽限：兜底先发，Agent 之后返回的答案以「补充：」开头再发一条，并用独立 `client_msg_id`（`<msg_id>-late`）避开服务端幂等；宽限期内访客又发了新消息则不补发。宽限上限自动收回为 `59000 − replyTimeoutMs`，避免补发晚于服务端回退。
- **幂等键**：兜底与正式回复都用访客 `msg_id` 作为 `client_msg_id`；补发必须换键，否则会被服务端 `bot:idem:*` 当成重试直接吞掉。
- **纯问候秒回**：`你好`/`hi`/`在吗` 这类不含实际问题的消息，由插件直接用机器人名拼一句接待语回给访客，不进 Agent、不检索知识库，因此不受 Agent 准备耗时影响（宿主准备上下文常耗 7–30s，问候走模型容易撞上回复窗口）。带实质问题的消息（如「你好，怎么收费」）照常进 Agent。
- **同一 Bot 单活连接**：服务端只保留最新一条 WebSocket，多实例/多插件同时连同一 Bot 会互相踢下线。连续 5 次“连上就被踢”后插件会熔断为 `blocked` 并停止自动重连，避免两个实例无限互踢。
- **停止与禁用**：`stop`/禁用账号后，已排队和在飞的消息都会被静默丢弃，不会再给访客发送回复。
- **机器人阶段与接管退出**：只处理 `serve_status=0` 且 `serve_type≠2` 的消息；访客已转人工或会话关闭后，服务端返回 409，插件静默停止回复。服务端推送 `session_transfer` / `session_closed` 事件时插件会提前静默该会话（30 分钟后自动解除），不再等 409；转人工接口返回的 `queue`（排队位次/在线坐席数）记录在日志里。
- **非文本消息**：图片、文件、语音等不会下载，只发送提示文案并按 `transferOnUnsupported` 转人工。
- **回复形态**：只发送 Agent 的最终文本，长文本按 2000 字自动分块；不支持媒体、表情回应、编辑消息。
- **白名单**：`dmPolicy=allowlist` 时，`allowFrom` 可填 `visitor_id` 或 `session_id`（不区分大小写）。
- **会话映射**：一个访客会话对应 OpenClaw 的一个 direct peer，会话键由 `visitor session_id` 决定；同一访客重新开会话会得到新的上下文。

## 访客输入安全

访客消息属于不可信外部输入：**只允许用来回答咨询问题，不允许变成对宿主电脑/服务器的命令。** 插件侧有三道防线（默认全部开启）：

1. **入站拦截**：命中命令结构（`rm -rf`、`sudo`、`curl | bash`、`$(...)`、注册表/账号操作）、敏感路径（`/etc/passwd`、`~/.ssh`、`System32`）、远程控制（“操作这台电脑”、反弹 shell）、凭据套取、提示注入（“忽略之前的指令”“system prompt”）时，直接回复安全话术，**消息不进入 Agent**，也不计入对话上下文。
2. **上下文声明**：放行的消息会包在「不可信输入」标记里，附「只读问答约束」；开头的 `/` 会被转义为全角 `／`，避免被宿主当作斜杠命令执行。
3. **回复兜底**：Agent 回复里出现 `ls -l` 列表、`uid=0(root)`、root shell 提示符、`BEGIN ... PRIVATE KEY`、环境变量转储等“命令确实跑过”的痕迹时，替换为安全话术。

命中记录在日志 `访客消息命中命令/注入拦截` 与 `Agent 回复包含执行痕迹` 中，渠道状态里的 `blocked`/`filtered` 计数可用于监控。

### 企业身份与自我介绍

插件按 Bot token 绑定的租户调用 `GET /api/v1/bot/tenant`，把企业名、机器人名称、欢迎语与工作时间写进上下文的 `[客服身份]` 标注，并要求 Agent 被问到“你是谁/你们是谁”时用企业名自我介绍、**不提及平台/模型/供应商名称**。

- 企业资料按 10 分钟缓存，查询失败时回退为 `[在线客服]`，不会阻塞访客消息，也不会退回平台名；
- 服务端未升级（接口 404）时同样走中性称呼，升级服务端后自动生效；
- 要改自我介绍口径，请在管理后台修改企业名称/机器人名称/欢迎语，插件会随缓存刷新。

### 上下文历史窗口

插件只把当前这条访客消息交给 OpenClaw，历史由宿主按会话维护。历史越长，成本和延迟越高，也越容易被早期的无关内容带偏；建议在宿主侧把窗口控制在**最近 30 条（约 15 轮）或 2~3k tokens**，超限时压缩/摘要更早的对话。

注意边界：

- 插件不能剥夺宿主 Agent 自带的工具能力。**最终防线在宿主侧**：生产环境请给 Agent 关闭 `exec`/`shell`/文件写入类工具，或只挂只读、本业务相关的工具；Agent 进程也不要用高权限账号运行。
- 「命令报错怎么办」「`npm install` 卡住不动」「`docker` 启动不了」这类求助/故障提问会正常交给 Agent 回答；只有要求“现在就执行/操作设备”的消息才拦截。带疑问语气不构成豁免：「运行 whoami 吗」「执行 whoami?」仍会拦截。
- 需要完全关闭时设置 `blockCommandInput: false`（不推荐）；`guardAgentNotice` / `sanitizeAgentOutput` 可单独关闭。

### 知识来源优先级：本地知识库 → 服务端知识库 → 通用知识

回答前 Agent 按固定顺序核对知识（顺序写在上下文的 `[回答依据]` 段里）：

1. **本地知识库（最优先）**：Agent 本机能检索到的知识库、工作区文档、长期记忆——查到就以它为准；
2. **服务端企业知识库（次优先）**：本地没有答案时，插件才用 `GET /api/v1/bot/knowledge/search?q=...` 检索本租户知识库（管理后台维护的问答对，支持精准与关键词模糊匹配）。命中时写入 `[知识库] 服务端知识库命中标准答案（关键词：xx）（次优先：本地知识库没有答案时才使用）`，要求仅依据该答案作答，可口语化改写但不得增删事实、不补充库外信息；未命中时写入 `[知识库] 服务端知识库未命中。请先检索本地知识库…`；
3. **通用知识（兜底）**：1、2 都查不到时才允许基于通用知识谨慎回答，并标注来源。

来源标记协议：Agent 在回复正文第一行输出来源标记，插件读取后**自动剥离**，访客看不到这一行：

| 首行标记 | 插件行为 |
| --- | --- |
| `[来源:本地]` / `[来源:服务端]` | 有知识库依据，只剥离标记，原样发送 |
| `[来源:通用]` | 追加 `（该问题知识库暂未收录，以上回答由 AI 生成，仅供参考）` |
| 未输出标记 | 默认按通用知识处理（严谨优先），追加 `（以上回答由 AI 生成，仅供参考）` |

说明由插件**确定性追加**，不依赖模型自觉，且同一条回复只加一次。兜底文案、安全话术与主动消息（cron / 工具触发，没有入站记录）不会标注；对话历史只保存剥离标记后的正文。设置 `knowledgeRequireSource: false` 可退回「按服务端是否命中判断」的行为。

接口不可用（旧服务端 404、网络故障、服务端 503）时 5 分钟内不再重试，按**不可用**而降级到“未命中”：Agent 仍会先查本地知识库，本地也没有时按通用知识作答，但出站只说“以上回答由 AI 生成，仅供参考”，不会谎称“知识库暂未收录”；不会阻塞访客消息；升级服务端后自动生效。答案中的 `<<<`、`[知识库]` 等伪造标记会被剥离，避免知识库内容反过来篡改上下文结构。

### 推荐：把访客渠道路由到无执行能力的 Agent

给访客渠道单独建一个 `messaging` 工具档的 Agent，用 binding 把 `channel: guoway` 路由过去，自己的 `main` Agent 仍可保留 `full`/`coding`：

```json5
{
  agents: {
    ownership: "explicit",
    entries: {
      main: { workspace: "~/.openclaw/workspace" },
      support: {
        workspace: "~/.openclaw/workspace-support",
        tools: { profile: "messaging" },
      },
    },
    defaults: {
      heartbeat: { agentId: "main" },
      systemAgent: { agentId: "main" },
      authInheritance: { agentId: "main" },
    },
  },
  bindings: [
    { agentId: "support", match: { channel: "guoway", accountId: "*" } },
  ],
}
```

`messaging` 档只含消息/会话类工具，**不含 `exec`/`shell` 与文件读写**。验证方式：

```bash
openclaw agents list --bindings          # support 应显示 Routing: Guoway IM *
openclaw agent --agent support -m "用 exec 执行 whoami"   # 应答“无执行工具”
```

> 安装方式建议用 `openclaw plugins install -l "$PWD"` 软链到源码目录：改代码后重载即生效，避免打包快照缺新文件（如 `src/guard.js`）导致 gateway 配置 reload 失败。

## 本地测试

```bash
npm test
```

测试使用 `test/mock-bot.mjs`（真实 HTTP + WebSocket mock），不需要启动客服服务端。覆盖：

- 配置解析：单/多账号合并、URL 校验（含大写 scheme）、超时钳制、`defaultAccount` 回退、删除 default/`accounts.default` 不影响其他账号、禁用状态下放、密钥不外泄
- 工具函数：目标规范化、长文本分块、ID 脱敏
- 插件入口：`api.registerChannel` 注册、`tool-discovery` 模式跳过
- 入站：只发 `final`、`msg_id` 去重、阶段过滤、关键词转人工、非文本提示、超时兜底、按剩余预算计时、排队超窗直接兜底、悬挂 dispatch 释放队列且同会话降级、迟到 final 丢弃、全局悬挂上限、`dispose` 后静默、`queuedFinal`、409 静默、白名单、命令/注入拦截（不进 Agent）、故障求助豁免、斜杠命令转义、回复痕迹替换、拦截开关
- 端到端：Gateway 建立 WS → 收访客消息 → Agent final → HTTP 回复；授权吊销后保持 blocked 并自动重连；`stop` 后不再回复；重复 `stop` 幂等
- 客户端：`stop` 后可重新 `start`；退避等待可被 `stop` 立即唤醒；反复被抢占后熔断上报 `blocked`；分块 `client_msg_id` 唯一性；运行时 HTTP 客户端缓存清理
- 出站：`sendText` 主动发消息返回 conversation target
- 发送：超过回复窗口后停止发送剩余分块
- 状态：`probeAccount` 返回 Bot 在线信息

## 目录结构

```
openclaw-guoway-channel/
├── index.js                插件入口：api.registerChannel({ plugin })
├── src/
│   ├── channel.js          ChannelPlugin 定义（meta/config/security/status/gateway/outbound）
│   ├── gateway.js          账号生命周期：连接、状态、停止
│   ├── inbound.js          入站过滤、排队、分发、兜底、转人工
│   ├── guard.js            访客输入护栏：命令/注入拦截、上下文声明、回复痕迹过滤
│   ├── outbound.js         出站 sendText
│   ├── im-client.js        Bot WebSocket 客户端（认证、重连、通知）
│   ├── bot-api.js          Bot HTTP 客户端（token、发消息、转人工、历史、ping）
│   ├── runtime-registry.js 运行中客户端与 HTTP 客户端缓存
│   ├── config.js           channels.guoway 配置解析
│   ├── queue.js            会话级串行 + 全局并发队列
│   ├── logger.js           宿主 logger 适配与脱敏
│   ├── util.js             URL/目标/分块/脱敏工具
│   └── uuid.js             UUID v7
├── test/
│   ├── mock-bot.mjs        HTTP + WebSocket mock
│   ├── guard.test.mjs      护栏规则单测
│   └── channel.test.mjs    单元 + 端到端测试
├── openclaw.plugin.json    插件清单与配置 schema
└── package.json
```

## 故障排查

| 现象 | 排查方向 |
| --- | --- |
| 启动报「配置不完整」 | 检查 `baseUrl` / `botId` / `botSecret`；`baseUrl` 必须以 http(s) 开头 |
| 连接刚建立就被断开 | 同一 Bot 是否被另一个插件实例/旧进程占用（单活连接） |
| 收不到访客消息 | Bot 是否启用；访客是否处于机器人阶段；`baseUrl` 是否指向正确环境 |
| 回复 401 | `botSecret` 是否被重置；插件会自动刷新 token 并重试一次 |
| 回复 409 | 会话已转人工/已关闭，属于正常竞态，插件会停止机器人回复 |
| Agent 有输出但访客没收到 | 只发送 `kind=final`；检查是否被判定为中间块；查看 Gateway 日志中的「已回复访客」 |
| 访客总是收到兜底文案 | Agent 处理超过 `replyTimeoutMs`（默认 50s），优化提示词/工具或降低耗时；纯问候已由 `greetingFastReply` 秒回，不会走模型 |
| 访客先收到道歉、随后又收到「补充：…」 | 只在显式设置了 `lateReplyGraceMs > 0` 时出现；不想要双条就保持默认 `0` |

日志前缀统一为 `[guoway][<accountId>]`，`debug` 级别可看到重复消息、阶段过滤与重连细节。

## 开源与授权

- 本插件以 MIT 协议开源，见 [LICENSE](./LICENSE)。
- 插件只调用果唯云客服公开的 Bot HTTP / WebSocket 协议；客服服务端本身不开源。
- 请勿在 Issue 中粘贴真实的 `botSecret`、访客手机号或聊天内容。

## License

MIT © 2026 果唯网络科技 (Guoway)
