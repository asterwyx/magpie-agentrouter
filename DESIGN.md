# AgentRouter 插件设计

Magpie 负责保存账号、刷新模型列表、调度签到和选择路由。插件负责验证凭据、选择模型协议、发送请求和解释响应。`src/index.mjs` 的默认导出 `AgentRouterAuthPlugin` 提供以下钩子。

| Magpie 入口 | 实现 | 交付给调用方的结果 |
| --- | --- | --- |
| `config` | `declaredModels` | 仅在缺少 `agentrouter` 配置时注册默认提供商和预览模型 |
| `auth.methods[].authorize` | `authorizeAccount` | 验证成功的 `key` 与 `metadata`，或当前步骤的失败原因 |
| `provider.models` | `modelsOf` → `modelsFrom` | 按模型 ID 索引的 SDK、接口地址、限制和能力 |
| `auth.loader` | `headersOf` → `fetch` → `explainResponse` | 绑定当前账号的请求函数，单次发送模型请求 |
| `auth.usage` | `usageOf` → `tokenBalanceWithFallback` | 美元余额、账号名与分组、用量窗口或读取错误 |
| `auth.checkin` | `checkinOf` → `passwordCheckin` | 签到状态和可选的当日奖励 |
| `chat.headers` | `isAgentRouterProvider` | 为 `agentrouter` 及带 `agentrouter-` 前缀的提供商传递 `x-session-id`，兼容同名提供商 |

## 登录和凭据边界

Magpie 将两种登录方法显示为国际站和国内站按钮。两者复用 `ACCOUNT_PROMPTS`，依次询问账号、密码、模型 API Key 和系统访问令牌，后三项使用密码输入框。手填的两种令牌相同时直接拒绝。

1. `passwordLogin` 向所选站点的 `/api/user/login` 提交账号和密码。登录结果必须包含正整数用户 ID，后续余额和签到都用它确认身份。
2. 系统访问令牌留空时，先用本次会话从 `/api/user/self` 读取 `access_token`。只有读到的值不可用时才请求 `/api/user/token`，因为生成新令牌会替换已有令牌。
3. 模型 API Key 留空时，在 `/api/token/?p=0` 查找启用且未过期的 `magpie` 令牌。找不到时创建并重新查询。列表中的密钥被遮蔽时，按 ID 请求完整值。自动获取的密钥统一补齐 `sk-` 前缀。
4. 用系统访问令牌查余额以核对身份。身份已匹配但缺少有效额度时，允许继续验证模型 Key。再用模型 Key 请求所选站点的 `/v1/models`。`data: []` 代表验证成功且当前没有模型。若 401 或 403 携带 `unauthorized_client_error`，向用户报告客户端标识被拒。
5. 全部验证通过才返回账号。模型 Key 单独存入 `key`，`metadata` 保存站点、用户 ID、账号、密码、系统访问令牌及国内站所需的 `apiBase`。旧账号的同名非空顶层字段优先于 `metadata`。验证中途失败时，站点已创建的令牌可能仍存在，下次登录会重新查询。

登录 Cookie 只在当前操作中用于补齐凭据或读取签到日志。`requestJSON` 将账号请求限制在 `https://agentrouter.org` 和 `https://ps.air-outer.com` 的指定路径，禁止跟随重定向。账号接口与登录时的模型 Key 校验均按单次请求限制为 30 秒、64 KiB，并接收调用方取消信号。账号错误只返回本地文案，站点可能回显凭据的消息仅用于识别验证码等错误。

## 模型发现与调用

`modelsOf` 并行读取所选站点的 `/api/pricing`、`models.opencode.ai` 上的 models.dev 目录，以及有可用 Key 时的模型列表。三者共用 30 秒超时信号。

| 数据源 | 决定的内容 | 读取失败时 |
| --- | --- | --- |
| 账号模型列表 | 可见 ID、实时限制、能力和协议提示 | 返回空映射。只有缺少可用 Key 时才使用 `PRICING_FALLBACK` 预览 |
| 站点价格表 | 补齐实时模型缺少的 `supported_endpoint_types` | 继续使用实时数据和公共目录 |
| 公共目录 | 按完整模型 ID 忽略大小写匹配能力、限制和推理选项 | 缺少依据的字段留空 |

`buildModelCatalog` 从目录键中去掉提供商前缀，同名记录按 `PROVIDER_PRIORITY` 选择，优先级相同则保留首条。`enrichModel` 逐项合并有效的实时限制，用实时布尔值覆盖目录值，将 `effort` 中除 `default` 外的等级映射到 `variants`。`modelsFrom` 使用 `id` 或 `model_name` 建索引，显示名只用于展示。

### SDK 与接口地址

`enrichModel` 按表中顺序选择首个匹配项。价格表中的 `openai` 同时涵盖 Chat Completions 和 Responses，单靠这个标签无法选择 SDK。

| 判断条件 | SDK |
| --- | --- |
| 实时 `provider` 对象指定 `npm`，或缺少该对象且目录指定 `npm` | 使用指定值 |
| `canonical_model_id` 以 `openai/`、`anthropic/` 或 `google/` 开头 | 对应的 OpenAI、Anthropic 或 Google SDK |
| 缺少规范 ID 且模型 ID 以 `gpt-` 开头 | OpenAI Responses |
| 端点包含 `gemini`，即使同时支持 `openai` | Google Gemini 原生接口 |
| 端点包含 `anthropic` 且没有 `openai` | Anthropic Messages |
| 其余情况 | 目录指定的 SDK，缺省用 `@ai-sdk/openai-compatible` |

默认情况下，OpenAI 使用 `/v1`，Gemini 使用 `/v1beta`，Anthropic 使用站点根地址。旧配置中的自定义 `endpoint` 会覆盖模型 API 根地址，也会用于 Anthropic。模型请求使用 SDK 传入的目标地址，账号接口的站点校验仅适用于 `requestJSON`。

### 模型请求

Key 校验、模型列表和模型调用都使用 Magpie 的 Codex CLI 预设。`CLIENT_HEADERS` 固定 `User-Agent`、`originator`、`version` 和 `Accept`，自定义头只能补充其他字段。

`auth.loader` 返回的 `fetch` 在缺少有效 Key 时直接返回 400。发送前移除 Cookie、代理认证、`New-Api-User` 和 `X-Api-Key`，并以模型 Key 设置 Bearer 认证。请求体、工具调用、推理数据和历史引用原样交给上游。

## 响应诊断

有些中继在模型开始回答前就发出 HTTP 200。`explainResponse` 只在能确认失败时转换响应，路由和重试由 Magpie 决定。传入值缺少数字状态码或可读取的响应头映射时，不进行检查，原样返回。

| 响应 | 检查方式 | 停止检查后的处理 |
| --- | --- | --- |
| HTTP 200 JSON，或 HTTP 400、429 | `readCloneText` 最多读取副本 64 KiB、2 秒，按严格 UTF-8 解码并解析 JSON | 超限、超时、解析失败或错误无法识别时返回原响应。取消副本时异步释放，避免等待原流的消费者 |
| HTTP 200 SSE | `inspectStream` 用单个 reader 扫描开头，最多检查 64 KiB、15 秒 | 确认早期错误时取消上游并返回 JSON。其余情况依次交付缓存块、尚未完成的读取及后续数据 |
| HTTP 403、404、503 | `groupRefusalResponse` 最多读取副本 16 KiB、2 秒，按同样规则解析 JSON | 只识别站点“分组下无可用渠道 / 分组中未配置模型 / 令牌无权访问模型”的限定文案 |
| 其余响应 | 跳过检查 | 直接返回原响应 |

AgentRouter 是 New API 站点：账号分组不能调用某个模型时，站点返回 503“分组 X 下模型 Y 无可用渠道”或“当前分组 X 下对于模型 Y 无可用渠道”、404“当前请求可用的分组中未配置模型 Y”，或（令牌单独限制模型时）403“该令牌无权访问模型 Y”。这些都不是 Magpie 的“整账号失效”信号，而是该账号的该模型不可用。插件把它们改写成 404 + `code: "model_not_found"` + `model not available under group <group>: <model>`（模型 id 放句末，命中 Magpie `provider.ModelUnserved` 的 80 字符窗口），让 Magpie 只冷却该账号的该模型并尝试其他账号。改写只使用本地提取的模型和分组（各自限定字符集与长度），不回显上游原文或 request id，也不含 token、密钥、登录、额度等会被 Magpie 当成登录或额度问题的词。其它 503、404、403 原样透传。

`inspectStream` 增量解码 UTF-8，`eventScanner` 处理跨块的 CR、LF、CRLF 行尾。同一事件取最后一个 `event` 字段，多行 `data` 以换行连接。`inspectEvent` 有三种结果。

- `null` 表示只有已知的准备事件，例如仅设置助手角色的 Chat 消息，继续读取。
- `true` 表示已有输出、工具调用、拒答、未知事件或结束标记。立即交给下游，后续错误随流传递。
- `Response` 表示可确认的早期失败。例如 `response.completed` 同时满足状态已完成、输出数组为空、输入和输出 token 数均为零时返回 502。

超出字节预算的整块仍进入回放队列。超时也保留已经发出的 `reader.read()`，否则下一次读取会跳过一块数据。回放按下游需求拉取并向上游传递取消。重建响应时清除原长度、编码和内容校验头，避免将已解码的字节再次解码。

`failureResponse` 解析显式错误及其嵌套详情。递归深度超过 4 或详情无效时放行。内容拦截和跨 OpenAI 资源的历史引用错误映射为 400。认证、权限、计费等业务错误优先于暂时性错误。明确的限流、繁忙或服务失败可映射为 429、500、502、503、504。重写 429 时优先保留上游秒数、日期或毫秒提示，缺失时依次读取账号和插件的 `retryAfterSeconds`，无效值按 10 秒处理。

## 余额与备用站点

`tokenBalance` 用系统访问令牌和 `New-Api-User` 请求 `/api/user/self`。返回 ID 必须与登录一致，剩余额度 `quota`、已用额度 `used_quota` 及总和必须有限且非负。同一个响应中的 `group` 作为账号分组：只有非空字符串且不超过 64 个字符、不含控制字符时才采用，按站点返回原文保留，缺失或类型不符时按未知处理。`usageOf` 默认按 500000 额度折算 1 美元，允许用正数 `quotaPerUnit` 覆盖。真实的零余额照常显示。

`usageOf` 的 `plan` 字段显示「账号名 · 分组」；分组未知时只显示账号名，账号名也没有时留空。余额窗口的 `name` 显示「Balance · 分组」，分组未知时保持 `Balance`。这样账号名、余额、百分比和分组同时可见，且不新增账号接口请求。`plan` 的格式变化在 README 和 CHANGELOG 中说明。

只有网络失败、上游故障、验证码、响应无效或站点不受信任时，才用同一令牌访问另一可信站点一次。备用站成功、取消或同样发生站点故障时取备用站结果。若备用站拒绝令牌或身份不符，保留首站故障，因为备用站无法判断首站的凭据是否有效。

余额查询失败返回空窗口，最终原因为 `rejected` 或 `identity` 时附带 `signIn: "expired"`。`accountErrorReason` 和 `balanceErrorReason` 分别维护账号和余额文案。`timeout` 或 `service unavailable` 供 Magpie 的 `keepLast` 匹配，中文部分说明具体原因。上次成功的余额由 Magpie 保存；分组随同一次成功结果写入 `plan` 和余额窗口，因此复用上次读数时也保留上次成功的分组。

## 签到状态与奖励

签到在所选站点用密码重新登录，核对已保存的用户 ID。凭据缺失、被拒、身份不符或需要二次验证时返回 `ineligible`，遇到验证码时返回 `captcha`。登录成功后，`checked_in` 为 `true` 时返回 `claimed`，为 `false` 时返回 `done`，缺少布尔标记时返回 `failed`。登录响应中的 `group` 按与余额相同的规则校验；`claimed`、`done` 消息中有有效分组时追加「分组 …」，没有时保持原消息。分组只取自这次登录响应，不额外登录或请求。

签到状态明确且有会话时，`checkinCredit` 从 `/api/log/self?p=1&page_size=20` 中选北京时间当天最新的 `type=4` 记录，兼容秒和毫秒时间戳。仅当该条记录能解析出正数奖励时附带 `credit`。日志读取失败或金额不明时保留签到状态。

## 验证入口

| 关注点 | 对应测试或工作流 |
| --- | --- |
| 凭据隔离、自动补齐、身份校验 | `test/auth-*.test.mjs`、`test/checkin.test.mjs` |
| 模型来源、协议、提供商重名 | `test/models.test.mjs`、`test/provider-id.test.mjs` |
| 备用站和历史余额复用 | `test/usage.test.mjs`、`test/account-errors.test.mjs`。`test/fixtures/magpie-passing.mjs` 对应 Magpie 的 `internal/provider/quota_last.go` 匹配规则 |
| 字节保留、超时、背压和取消 | `test/body-inspection.test.mjs`、`test/loader-stream.test.mjs`、`test/response-*.test.mjs` |

`npm test` 使用模拟请求。`npm run test:magpie-ui` 离线核对表单文案，浏览器部分只在隔离的本机 Magpie 与模拟 AgentRouter 上运行。`npm run test:policy` 检查 PR 规则。具有写权限的 `pr-review.yml` 仅加载可信基线的审查脚本，通过 GitHub API 读取最新 PR 信息，避免排队事件乱序导致误判。PR 代码由独立的只读 CI 工作流测试。
