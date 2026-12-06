# 模型还在不在：读服务的模型列表，过时的预设名

12-05 整体审查第 16 条：预设里的模型名过时了（DeepSeek 的 `deepseek-v4-flash` 已改名，OpenAI 的 `gpt-4o-mini` 2027-01-14 下线），读者要等到请求失败才知道。maple 12-05 定：密钥填好、测试通过后自动拉一次模型列表（免费）；设置的模型不在列表里，服务卡片上说「这个服务里找不到 X，可能已经下线」，给一个可选列表、推荐的排第一、点一下就换；每天后台比对一次并缓存；预设服务带一张「官方公布的下线日期」表，提前一个月提醒「这个模型 1 月 14 日下线，建议换成 X」；服务列不出模型就不报错；过时的预设默认换成同一档的现行名字；已保存的配置不悄悄改，只给提示和按钮。

这份文档记下 E4 落地的约定。E4 合进来时模型页（H1b，#324）已经换掉了原来的服务卡片，提示就放在模型页「我的模型」里每个模型下面；引导第 3 步（H2）可以用同一套东西。

## 什么时候读列表

- **测试连接通过后**马上读一次（`AiSettings.tsx` 的 `testProfile`）。
- **每天一次**：主窗口打开 2 分钟后第一次，之后每 6 小时看一眼哪些模型的结论满一天了（`useDailyModelCheck`），设备离线就跳过。后端一个服务一个服务地读，不并发。
- **一个服务读一次**：模型页上一个服务（同一个地址、同一把密钥）可以有好几个模型，读到的列表给这个服务的每个模型都下结论（`router::service_members`），所以每天那一轮一个服务只读一次。同一个地址换了一把密钥（中转站的另一个账号）算另一个服务，另读。
- 不读：关掉的模型、没填模型的、OAuth 登录的服务（它连的是另一个产品，列表接口不一样）。删掉的模型，下一轮把它那一行清掉。
- 改了服务商或地址，旧结论作废；只改了模型，先拿已读到的列表判断新名字。两种情况下一轮每天检查（6 小时内）都会重读。

请求是 `GET /models`（Anthropic 是 `/v1/models?limit=1000`，它默认一页只有 20 个，老模型会被当成没了；Ollama 是 `/api/tags`），只带密钥，不带任何书里的内容。`docs/privacy.md` 写了这一条：关掉服务就不再读。

## 四种结论

后端 `src-tauri/src/ai/model_check.rs`，每个模型一行存在本机的 `ai_model_checks` 表里（迁移 094；只在这台设备，不同步，下一次检查重建）。

| 结论 | 意思 | 模型下面 |
|---|---|---|
| `offered` | 列表里有这个模型 | 不说话（除非下线日期表有它，见下） |
| `answered` | 列表里没有，但它最近答过（Azure 部署名、列得比能用的少的中转站） | 不说话 |
| `missing` | 列表里没有，也没有证据说它还能用 | 「这个服务里找不到 X，可能已经下线」+ 列表 |
| `unlisted` | 服务没有列表可读（404、405、格式读不懂、OAuth） | 不说话 |

比对规则（`model_offered`）：去掉首尾空白、不分大小写；Gemini 兼容接口的 `models/` 前缀去掉；Ollama 没写标签的名字按 `:latest` 比；列表里带日期的快照（`claude-haiku-4-5-20251001`、`gpt-4o-mini-2024-07-18`）算作它的别名有。

「答过」的证据是服务自己的健康状态：保存时换了模型会清掉 `last_used_at` / `last_error_kind`（`update_profile`），所以证据总是关于现在这个模型的。一个模型从列表里**消失**（上次 `offered`、这次没有），或者请求回过 `model_not_found`，就算它刚答过也报 `missing`。

列表这一次没读成（密钥失效、断网、5xx、超时）什么也说明不了：保留上一次的结论，不报错，下一轮再试。这台设备上还没有密钥的服务（手机新装、密钥还没同步过来）不记日志。

## 下线日期表

`src/components/settings/model-retirements.ts`：服务商**自己公布过**的下线日期和替代模型，来源和核对日期写在文件头。只是不再推荐、或者我们猜会下线的不进表（例如 DeepSeek 说过 `deepseek-chat` / `deepseek-reasoner` 要停，但没有核实到日期）。

- 日期提醒只对**官方地址**上的预设服务生效（地址留空或等于预设地址，忽略末尾的 `/` 和 `/v1`）。中转站的同名模型可能还在、可能改名，只有它自己的列表知道；表在中转站上只用来挑推荐项（`namedReplacement`）。ChatGPT 登录（OAuth）另算，见下一节。
- 下线前 31 天开始提醒（`RETIREMENT_NOTICE_DAYS`）：「这个模型 1 月 14 日下线，建议换成 X」，按钮「换成新模型」。年份不是今年才写年份。
- 过了日期：列表在日期之后还读到它、或者请求在日期之后还成功过，就不说（服务商延期了）；否则「这个模型已在 X 下线，建议换成 Y」（红色）。列表已经没有它时走 `missing`，推荐项用表里的替代模型。
- `date: null` 是改名：旧名字现在还能用。「这个模型已改名为 X，旧名字可能会停用」，按钮「换成新名字」。目前只有 `deepseek-v4-flash` → `deepseek-flash`。
- 替代模型是服务商点名的那个，表里不定档位；哪个用途用哪个模型由模型页定。

## ChatGPT 登录

用 ChatGPT 登录（OAuth）连的是 Codex，请求发到 `chatgpt.com/backend-api/codex`，没有列表可读，而且它下架模型比 API 早、不给日期。依据 OpenAI 的 Codex 模型页（2026-12-06 核对）：ChatGPT 登录现在提供 gpt-6.2-astra、gpt-6.2-sol、gpt-6-astra、gpt-6.1-sol、gpt-6.1-terra、gpt-6-luna；`gpt-5.3-codex`、`gpt-5.2` 已经不提供，gpt-5.4 系列、gpt-5.3-codex-spark、gpt-5.5 也已先后下架。

- 换成的模型是 `gpt-6.2-sol`（`CHATGPT_SIGN_IN_DEFAULT`）：Codex 自己默认用它，也是 OpenAI 给 `gpt-5.3-codex` 点名的替代。之前用默认登录（`gpt-5.3-codex`）的，请求会报「找不到模型」。模型页（#324）新加的服务都用 API 密钥，不再新建 ChatGPT 登录；以前登录过的照常能用。
- 已保存的登录服务停在下架的模型上（`CHATGPT_SIGN_IN_GONE`）：模型下面说「ChatGPT 登录已经不提供 gpt-5.3-codex，建议换成 gpt-6.2-sol」（红色），按钮「换成新模型」。这个模型这一周内还答过就不说（这个账号还能用）。
- 同名模型用 API 密钥走的是 API，按 API 的日期：`gpt-5.3-codex` 2027-04-01 下线，进了上面的表。

## 模型下面的提示

`src/utils/modelCheck.ts` 的 `modelNoticeFor(model, check, now)` 是唯一的判断，纯函数；`ModelCheckNotice.tsx` 画出来，放在「我的模型」里这个模型那一行下面（`AiModelList` 的 `renderModelNotice`），展开收起都显示，和模型名左对齐。顺序：ChatGPT 登录已下架 → 改名 → 下线日期（31 天内或已过）→ 列表没有。一句话、一个动作，用 `SettingsNotice`（警告色，已下线用危险色）：

- 列表没有：右边是一个「换一个模型」选择框，推荐的在最前（服务商点名的替代模型，中转站也按名字认；其次预设默认模型；都要在这个服务的列表里才推荐），其余按列表；手机上选择框换到句子下一行。
- 下线 / 改名：一个按钮，换成表里的替代名字。

点了把这个模型换成新名字，和页上别的改动一样自动保存，提示「已换成 X」；读者不点就不会自己改。这个服务里已经有新名字的模型时（添加模型不会让同一个服务出现两个同名模型），选了这个模型的用途改到那一个上，这一行删掉。模型有没保存的改动时不显示提示。模型名在句子里不会从连字符处折行。

## 预设默认名（2026-12-06 核对）

| 服务 | 原来 | 现在 | 依据 |
|---|---|---|---|
| DeepSeek | `deepseek-v4-flash` | `deepseek-flash` | 2026-09-10 V4 Flash 退役，旧名转到 V4.1 Flash「为兼容保留」，没有截止日期 |
| OpenAI | `gpt-4o-mini` | `gpt-6-luna` | 官方下线通知：2027-01-14 下线，替代 GPT-6 Luna |
| Anthropic | `claude-sonnet-5` | `claude-sonnet-5-5` | 同价的下一代；Sonnet 5 还在服务 |

只是同一档换现行名字，档位（便宜 / 好一点）由 H1 定。后端 `router.rs` 的 `DEEPSEEK_DEFAULT_MODEL` 只给新装的占位服务用，同样改了。

## 给模型页和引导用的件

- 后端命令：`ai_check_model(profileId)`（马上读一次，返回这个模型的结论，同一服务的其他模型一起更新；没模型返回 `null`；列表这次没读成返回错误、保留旧结论）、`ai_model_checks()`（所有模型现在的结论）、`ai_check_models_due()`（每天那一轮，返回全部结论）。
- 前端：`utils/modelCheck.ts`（`checkModel`、`loadModelChecks`、`checkModelsDue`、`modelNoticeFor`、`recommendedModel`、`modelChoices`、`retirementDateLabel`，变化时发 `MODEL_CHECKS_CHANGED` 事件）、`hooks/useModelChecks.ts`（`useModelChecks()` 给页面读结论和重查，`useDailyModelCheck()` 只在 `App.tsx` 挂一次）、`settings/ModelCheckNotice.tsx`（提示本身）、`settings/model-retirements.ts`（下线表、`retirementOf`、`namedReplacement`）。
- 「添加模型」现在自己拉列表（`ai_list_models`）；以后用途那几行（讨论 / 查词和解释 / 后台整理）要出提示，同样用 `modelNoticeFor`。

## 测试

- Rust（`model_check.rs`）：比对规则、带日期快照、什么算 `unlisted`、列表没有但答过、每天到期、换模型后沿用旧列表、一个本地假列表服务把「没密钥 / 有 / 没了 / 503 保留旧结论 / 404 算 unlisted」走一遍真实代码，以及一次读给同一服务的每个模型下结论、另一把密钥另读、删掉的模型下一轮清掉。
- 前端（`tests/model-check.test.ts`）：官方地址规则、预设默认名不在下线表里、31 天窗口、过期后列表还在 / 答过的情况、改名、中转站只看列表、推荐顺序、日期写法、ChatGPT 登录的下架模型和这一周答过的情况、朗读模型的提醒（日期窗口、快照名、中转站和别的模型不说）。

## 朗读的自定义服务

OpenAI 的朗读模型 `tts-1`、`tts-1-hd`、`gpt-4o-mini-tts`（连同 `-2025-03-20`、`-2025-12-15` 两个快照）2027-01-06 一起下线（官方下线通知，2026-12-06 核对）。点名的替代 `gpt-realtime-2.1-mini` 是实时语音模型、不走 `/audio/speech`，所以那以后 OpenAI 在这个接口上没有模型可换。maple 12-06 卡片上推荐的做法（「提前提醒并改例子」）：

- `model-retirements.ts` 的 `SPEECH_MODEL_RETIREMENT` 记下这些名字和日期；`utils/modelCheck.ts` 的 `speechModelNotice(baseUrl, model, now)` 判断：只看 OpenAI 自己的地址（`api.openai.com`），中转站的朗读由它自己决定；提前 `RETIREMENT_NOTICE_DAYS`（31 天）开始说，过了日子一直说。
- 朗读设置（`SpeechSettings.tsx`）按保存的地址和模型说一句：「OpenAI 1 月 6 日起不再提供 tts-1，之后朗读会改用系统语音」，过期后「OpenAI 已不再提供 tts-1，朗读改用了系统语音」（自定义服务失败时本来就回落到系统语音，见 `speech/routing.ts`）。发音来源正是自定义服务时，提示放在语音页顶上，带「改回自动」（单词用词典录音、句子用 Edge 语音，都免费）；自定义服务页里也有这句，换掉原来「当前正作为发音来源使用 / 配好后…」那条。没在用就只在自定义服务页里说，不带按钮。
- 例子不再写 OpenAI 的模型名：地址占位改成 `https://api.example.com/v1`，模型去掉占位，提示改成「填这个服务的朗读模型，也可以从列表里选」。音色仍列 OpenAI 的名字，兼容服务大多认这些。
- 模型名不在连字符处断行：`settings/keep-names-whole.tsx`，模型提示和这句共用。
