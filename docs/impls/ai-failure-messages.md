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
| `still_busy` | {{service}}一直说太忙，可能是账号的额度或消费上限到了。 | 去看看（打开同一个充值页；不一定是余额，所以不说去充值；由 R1 产出这一类） |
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
- 服务名和「模型」页列出这个服务用的名字一样（`ai-names.ts` 的 `serviceNameFrom`，`serviceNameOf` 调它）：读者自己起的名字；没有就用预设名；自定义服务用的是旧版那种泛称（「自定义兼容 API」）或没名字时用地址的主机；连地址都没有才用模型名。

## 去充值去哪

`rechargeUrlFor`：读者在服务详情里填了充值页 → 用它（见下面 E2b）；预设服务、地址是它自己的官方地址 → 预设里的 `rechargePage`；自定义或中转站 → 地址的首页（只留协议和主机，中转站的控制台一般在那里）；本机或局域网（`localhost`、`*.local`、私有网段、Ollama 类预设）→ 不给充值。「模型」页服务行的「去充值」也走这里（以前那里用的是用量页 `usagePage`）。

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

## 换了服务时（E2）

排在前面的服务没答出来、换到后面的服务答出来时，路由发 `ai-route-fallback`（`router.rs` 的 `emit_route_fallback`），带上两边的地址（`from_site`、`to_site`，只有协议和主机）、离开前一个的原因（`reason`，就是上面的类别）和这次请求流在哪个事件上（`event_name`；查词卡这类经内部通道转发的请求，给的是前端认得的那个名字）。

- 要读者动手的原因（`needs_the_reader`：余额、一直太忙、密钥失效 / 没有 / 没认出、权限、地区、模型找不到）：回答下面一行小字「中转站 A 的余额用完了，这次由 DeepSeek · DeepSeek Flash 回答。」，配一个按钮，和失败时那个服务的按钮一样（去充值 / 去看看 / 去设置 / 换模型）。按（服务, 原因）只说一次；这个服务下次答出来就清掉，再出事再说。
- 名字：出问题的是服务（余额、密钥、地区都是整个服务的事），照「模型」页的叫法；答出来的是某一个模型，写成「服务名 · 模型名」（`modelFullName`），和 #324 起其他地方叫一个模型的方式一样，同一服务换了模型也分得清。
- 临时原因（限流、服务器出错、超时、网络、中途断了）：不说，冷却过了自动回到原来的服务。
- 从免费的换到收费的：同一行「{{from}}暂时用不了，这次改用了收费的{{to}}。」，原来单独的提示条去掉。现在没有预设是免费的，这一支暂时用不上。
- 应用自己在后台发的请求（`origin` 为 `auto`）不发这个事件，后台怎么说见下面 E2b。
- 前端：`src/utils/aiSwitch.ts`（`routeSwitchLine` 出句子和按钮；`claimRouteSwitch` / `deliverRouteSwitch`：屏幕上正在显示这次回答的地方按事件名认领）、`src/components/AiSwitchNote.tsx`（那一行）、`src/hooks/useRouteSwitch.ts`。讨论、解释、翻译、查词卡认领；讨论在回答结束后再认领 30 秒，因为事件在回答结束后才到；重新打开一条还在写的回答（`attachLiveAnswer`）时也认领。没人认领的，或者认领的回答已经不在屏幕上（换了讨论、面板关了，认领方返回 `false`），用原来的提示条（`AiRouteFallbackNotice`）。
- 样子都是现有的：讨论里同「已按你的阅读进度回答」那一行，查词卡里放在「发送了…」那条细条下面、同一种细条，提示条是 `ui/Toast`。这一行只在这次打开的会话里，不存进讨论记录。

## 全都用不了时自动再试（E2）

`src/utils/aiAutoRetry.ts`，画在 `AiFailureNotice` 里：

- 会自己过去的原因（限流、服务器出错、超时）：等最早的那个服务冷却结束（`retryAt`，最少 2 秒；超过 10 分钟不自动等）再把整条路由试一次。那个服务的句子改成「DeepSeek 正忙，1 分钟后自动再试。」，重试按钮还在，可以不等。
- 设备断网：「网断了，连上网就自动再试。」，联网那一刻再试。在线却连不上（地址、代理）不自动试。
- 同一个失败（同样的服务、同样的原因）10 分钟里最多自动试 3 次，之后回到原来的句子，等读者按。
- 要读者动手的原因不按时间试。点「去充值」离开应用、再回到应用时自动再试一次（`src/hooks/useRetryOnReturn.ts`；焦点进书的 iframe 不算离开；30 分钟内有效）。还失败就留着卡片，句子换成这一次的原因。读者按的重试和自动再试都不管冷却，每个服务都按读者排的顺序再问一遍。
- 只对眼前这次请求：讨论里只给最后一条回答、并且不在回答中；`retryAt` 比现在早 5 秒以上的失败（早先留下的）不自动试。
- 讨论里重试一条失败的回答又失败时，显示新的失败（以前会放回旧的那条，原因和时间都过时了）；重试一条好的回答失败时，仍放回原来的回答。

## 设置里挂状态、后台停下（E2b）

### 「模型」页的服务行

- 请求遇到、又属于整个服务的原因（`ai-service-view.ts` 的 `recordedProblem`）挂在服务那一行：余额不足、一直说太忙、你所在的地区用不了、密钥不对（失效或没认出）。后面跟发现的时间「23:10 发现」（`last_used_at`，就是那次失败；不是今天的带日期）。这句在名字下面单独占一行、和整行一样宽（各种宽度都是），按钮在右边（手机上在它下面），哪种语言都不会被按钮挤掉。模型找不到、密钥没有这个模型的权限是单个模型的事，不挂在服务上。
- 余额不足配「去充值」，一直太忙配「去看看」（同一个页面，`rechargeLabelKey`），所有这几种都配「重新检测」：拿一个遇到问题的模型测一次连接（`modelToRecheck`），测通了这一行就消失。
- 从这一行或服务详情点「去充值」，回到应用时自动重新检测一次（`useRetryOnReturn`，同失败卡片）。
- 消失的条件就是下一次答上来：任何请求、连接测试或后台的那次重试答上来，模型回到 `active`。

### 同一服务一起恢复

余额、密钥、地区是整个服务的事（`router.rs` 的 `rests_the_whole_service`：quota、still_busy、credential_invalid、auth、region）。同一服务（同提供方、同地址、同一把密钥，和 `service_members` 一样）里一个模型答上来，其他模型因为这些原因的休息也一起结束，连同它们那份密钥的记录（`recover_service`）。否则充了值、讨论用的模型答上来了，后台用的同服务另一个模型还要再等一个小时。

### 后台停下

- 应用自己发的请求（`origin` 为 `auto`）遇到正在为「要读者动手的原因」（`needs_the_reader`）休息的模型，不再发出去，直接以那个原因失败（`held_for_the_reader`），各个后台任务照原来的规则停下这一批（`stops_batch`）。读者自己发的请求不受影响：冷却对有人在等的请求不是锁。
- 休息到期（余额默认一小时）后台会再试一次，还不行就再停一小时；也就是不会反复失败。
- 「自动分析」页最上面写原因（`BackgroundStatusNotice`，`utils/backgroundHold.ts`）：「后台整理停下了：中转站 A 的余额用完了。处理好后会自动接着做。」，句子就是失败卡片那一句，按钮也一样（去充值 / 去看看 / 去设置 / 换模型）。从这里去充值，回来自动重新检测一次。读的是后台模型自己的状态，休息到期了但还没答上来也照样写着。
- 接着做：答上来以后，各个后台任务在各自下一次该跑的时候照常跑（打开一章、问到这本书、每天那一轮、攒够的那一批）。

### 放慢中（R3）

- 服务说太忙（限流，`rate_limit`）时，后台请求在节流器里等一等再发（`ai/rate_limit.rs`），不算失败，也不停批。路由每等一次就记下这个模型（`rate_limit::note_slowed`，只在内存里）。
- 「自动分析」页同一位置写「中转站 A 说太忙了，后台整理已自动放慢，还在继续。」，不带按钮，中性色（`SettingsNotice tone="neutral"`）。读的是 `ai_slowed_at`：最后一次等待后 3 分钟内算放慢中，之后自己消失。页面开着时每 20 秒重读一次（停下和放慢都是）。
- 停下优先：后台模型在为要读者动手的原因休息时只写停下那一句。一直说太忙（`still_busy`，一次只发一个还连着被拒五次，或后台等满十分钟）属于停下，句子是「一直说太忙，可能是账号的额度或消费上限到了」，按钮同失败卡片「去看看」。
- ChatGPT 登录的服务不给「去充值」（套餐不在 OpenAI 的 API 账单页充），停下时按钮改成去设置。

### 去充值的页面可以改

服务详情「更多设置」里有「充值页」，留空用默认的（上面「去充值去哪」的规则）。按服务地址存在这台设备的设置里（`ai_recharge_page:<协议和主机>`，`rechargePageKey`），不同步。失败卡片、换服务那一行、服务行和自动分析页的「去充值」都先用它（`rechargeUrlFor` 的 `pages`）。没写协议的补 `https://`，别的协议不收。本机和局域网的服务、ChatGPT 登录没有这一项。
