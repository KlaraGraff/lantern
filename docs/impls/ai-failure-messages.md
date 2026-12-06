# AI 请求失败时怎么告诉读者

12-05 整体审查第 1 条：阅读时 AI 报错说不清。maple 12-05 定：每类失败一句话说清是哪个服务、出了什么事，配一个按钮（去充值 / 去设置 / 换模型 / 重试）。这份文档记下 E1 落地的约定，后面的 E2（换服务提示、全都用不了的卡片、设置里的状态）、E4（模型名比对）和 R1（一直太忙）都接在这上面。

## 线上格式

路由走到过至少一个服务、最后没有服务答出来时，错误是：

```
AI_ROUTE_FAILED {"kind":"quota","services":[{"profileId":"…","label":"中转站 A","provider":"custom","model":"deepseek-flash","site":"https://api.relay-a.example","kind":"quota","status":403,"retryAt":null}]}
```

- `kind`：结束这次请求的那一类；`services`：按路由顺序，每个试过的服务和它自己的那一类。同一个服务换过几把密钥，只留最后一把的原因（和它的健康状态一致）。
- `site` 只有协议和主机（带端口），没有路径、查询串、用户名，所以不会把密钥带进读者可能留存的消息里。整段里没有服务商的原话：类别是 `router.rs` 自己的词，服务商的话只在 `message_hint` 里读成固定的词（`hint=model_not_found` 之类）。
- 一个服务都没走到的错误（`AI_NOT_CONFIGURED`、`AI_BACKGROUND_NOT_CONFIGURED`、`AI_PROFILE_NOT_AVAILABLE` 等）和取消保持原样。
- 写在 `src-tauri/src/ai/router.rs`（`ROUTE_FAILED`、`ServiceFailure`、`RouteFailures`）。流式回答的结束事件经 `commands/ai/stream.rs` 的 `public_stream_error_code` 原样带出。后台命令要自己的错误码时用 `route_failure_kind` 读类别，不读文字（文字里有读者起的服务名和模型名，什么都可能出现）。

## 类别和读法

`classify_error` 先认路由失败本身，再按顺序读：取消 → 密钥失效的 code → 401 → 内容审核 → 余额 code（`insufficient_quota`、new-api/one-api 的 `insufficient_user_quota`、`pre_consume_token_quota_failed` 等，新 API 中转站用 403 发）→ 地区 → 其余 403 → 402 → 模型不存在（new-api 用 503 发 `model_not_found`）→ 文字太长 → 429 → 文字里的余额说法 → 5xx → 超时 → 回答中途断了 → 协议 → 其余 4xx → 没配置 → 网络。

| 类别 | 中文句子（`ai.failure.*`） | 按钮 |
|---|---|---|
| `credential_invalid` | {{service}}的 API 密钥失效了，换一把新的。 | 去设置 |
| `key_missing` | 这台设备上还没有{{service}}的 API 密钥。 | 去设置 |
| `auth` | {{service}}没认出这把 API 密钥，看看是不是填错了。 | 去设置 |
| `permission` | {{service}}的 API 密钥没有用{{model}}的权限。 | 去设置 |
| `region` | {{service}}不在你所在的地区提供服务，换一个服务试试。 | 去设置 |
| `quota` | {{service}}的余额用完了。 | 去充值（本机模型：去设置） |
| `still_busy` | {{service}}一直说太忙，可能是账号的额度或消费上限到了。 | 去充值（由 R1 产出这一类） |
| `rate_limit` | {{service}}正忙，等一会儿再试。 | 重试 |
| `model_not_found` | {{service}}里找不到{{model}}，可能已经下线。 | 换模型 |
| `context_too_long` | 文字太长，超过了{{model}}一次能读的长度。 | 换模型 |
| `policy` | {{service}}的内容审核拦下了这次请求。 | 换模型 |
| `provider_5xx` | {{service}}那边出了问题，过一会儿再试。 | 重试 |
| `timeout` | {{service}}太久没有回应。 | 重试 |
| `network` | 连不上{{service}}，看看网络或服务地址。本机/局域网：看看模型服务是否在运行。设备没联网：网断了，连上网再试。 | 重试 |
| `interrupted` | 回答写到一半断了。 | 重试 |
| `protocol` | {{service}}回的内容读不懂，可能地址或接口类型不对。 | 去设置 |
| `request` | {{service}}没接受这次请求，看看地址和模型名对不对。 | 去设置 |

- 句子里服务名和模型名两边不留空格，由 `spaceCjkLatin` 在成句后补中英文之间的空格（名字可能是「DeepSeek」也可能是「书房 Mac」）。
- 不止一个服务时，先一句「N 个 AI 服务都用不了」，再逐个服务一句一个按钮；重试只放一个，在最后，重跑整条路由。
- 服务名先用读者自己起的名字，没有就用预设名，再没有用模型名。

## 去充值去哪

`rechargeUrlFor`：预设服务、地址是它自己的官方地址 → 预设里的 `rechargePage`；自定义或中转站 → 地址的首页（只留协议和主机，中转站的控制台一般在那里）；本机或局域网（`localhost`、`*.local`、私有网段、Ollama 类预设）→ 不给充值。E2 会在服务设置里让读者改这个地址。

## 前端

- `src/utils/aiFailure.ts`：`parseAiFailure` / `aiFailureOf` 读失败，`describeAiFailure` 出句子和按钮，`aiFailureSentence` 给只能放文字的地方（查词卡半截条、后台状态行、提示条）。
- `src/components/AiFailureNotice.tsx`：画句子和按钮。两种外观都是现有的：讨论区和弹窗里的文字链接（`link`），查词卡里的描边胶囊（`capsule`）。没有新样式。
- 在用的地方：讨论（`useAiChat`、`MessageBubble`）、解释和自定义动作（`ExplainPopover`）、翻译（`TranslationPopover`）、查词卡（`learning-card/`）、语境（`ReaderXrayPanel`、`xray-card.ts`）、人物别名、索引管理、卡片预览、自定义动作编辑、阅读回顾、读者画像的立即总结和改写。
- 去设置统一走 `src/utils/openAiSettings.ts`（主窗口打开设置的 AI 服务页，分离的阅读窗口也能用）。

## 加一类

1. `router.rs`：`AiErrorKind` 加一项，补 `as_str`、`from_str`、`retryable`，在 `classify_error` 里放对位置，健康状态（冷却多久）。
2. `aiFailure.ts`：`AiFailureKind` 和 `lineFor` 加一支。
3. `zh.json` / `en.json` 加句子，按 docs/design/copy.md 写；带设置路径的要嵌 `$t(settingsPath.…)`。
4. 测试：`router.rs` 的 `each_failure_a_service_sends_reaches_the_reader_as_its_own_kind`（按假 AI 服务的回复体逐条走真实代码）、`every_kind_reads_back_from_its_own_name`；前端 `tests/ai-failure.test.ts`。

## 不在这一步

换服务时的提示、全都用不了的卡片、设置里每个服务的状态、自动重试和充值回来自动重试、后台分析暂停（E2）；模型名比对和过时预设名（E4）；密钥粘贴即存（E3）。
