---
name: cnb-go
description: 提供 cnb-go 项目（CNB 云原生工作区内网 AI 网关）的原理说明、CNB 工作区部署流程与 CNB 内网模型本地测试方法。当任务涉及 cnb-go、CNB 内网模型接入、使用 CNB_TOKEN 调用 api.cnb.cool、模型可用性探测、内网测试方案或相关服务部署时使用本 skill。
---

# cnb-go 项目导览与 CNB 内网模型测试

## 1. 先读：硬性约束

执行任何操作前先确认以下红线：

- **只允许访问 CNB 内网端点 `https://api.cnb.cool`**：聊天与探测固定使用 `/<org>/<repo>/-/ai/chat/completions`；仅当显式启用 WebUI 模型目录源 `hybrid`（默认）/`config` 时才允许读取同域 `/<org>/<repo>/-/ai-ide/v3/config`（非官方内部元数据接口，需匹配 CodeBuddy CLI UA；严格合规请用 `WEBUI_MODEL_SOURCE=static` 关闭）。严禁访问外网、启动代理/隧道/公共中继、使用第三方 API，禁止读取 `HTTP_PROXY`/`HTTPS_PROXY` 等代理变量。
- **只使用平台注入的 `CNB_TOKEN`**。只做存在性检查，禁止在输出、日志、代码、报告、提交中打印明文 Token；禁止使用 `ACC_PRODUCT_CONFIG_V2` 等 IDE 配置中的 token 做模型测试。
- **不逆向网页/前端接口**、不抓取前端会话、不轮换账号规避配额、不压测、不循环刷额度；不得将模型目录的 CLI UA 伪装用于聊天请求或探测之外用途。
- 测试输入使用合成短文本，不使用真实业务/个人数据。
- 构建与测试均禁止联网下载依赖；Go 依赖必须 vendor，并设置 `GOPROXY=off`。
- 正式测试的完整约束与证据要求见仓库 `docs/intranet-test-plan.md`；本 skill 的提炼版见 `references/intranet-testing.md`。

## 2. 项目原理速览

### 2.1 定位

`cnb-go` 是部署在 CNB 云工作区内的内网模型网关项目：在工作区内部调用 CNB 官方内网模型端点，再以 OpenAI / Anthropic 兼容协议对外提供服务，解决“端点仅内网可达、Token 短期有效、工作区会被回收”的问题。

### 2.2 请求链路

```text
客户端（OpenAI / Anthropic 兼容）
  -> cnb-go（运行在 CNB 工作区，监听内网/回环端口）
     -> POST https://api.cnb.cool/<org>/<repo>/-/ai/chat/completions
        Authorization: Bearer <平台注入的 CNB_TOKEN>
```

### 2.3 关键协议事实

- 端点仅 CNB 工作区/流水线内网可达；`CNB_REPO_SLUG` 提供 `<org>/<repo>`；`CNB_TOKEN` 由平台运行时注入、生命周期短。
- 上游只有 **SSE 流式**响应：请求体必须固定 `"stream": true`；客户端非流式需求由网关聚合。
- 官方 `/ai` 端点**没有模型列表接口**（`/-/ai/models` 等路径不可用）；只能通过最小聊天请求探测，或从响应 `model` 字段被动获取实际模型名。平台内部另有 `GET /<slug>/-/ai-ide/v3/config` 返回模型目录（需 Bearer `CNB_TOKEN` 与 CodeBuddy CLI UA），仅 WebUI 的 `WEBUI_MODEL_SOURCE=hybrid`/`config` 使用，见 `references/api-protocol.md` 第 7 节。
- 响应中的 `model` 可能和请求的模型 ID 不同（路由别名）。2026-12-26 实测：实时目录默认模型为 `hy4.1-flash`（`isDefault: true`，活动期 x0.00 credits）；目录模型经官方 `/ai/chat/completions` 探测返回 HTTP 200 且实际路由均回显 `hy4.1-flash`。旧目录 ID `hy4-flash`、`kimi-k3` 已不在实时目录中，但上游仍接受并回显 `hy4.1-flash`。探测前不要假定历史结果永远成立。
- 流式增量：`choices[0].delta.content`（正文）、`delta.reasoning_content`（思考过程）、`delta.tool_calls`（工具调用）、`choices[0].finish_reason`；`usage` 通常在最后一个数据块；`data: [DONE]` 结束。
- 推理内容可能计入 `max_tokens`：预算过小时会只输出 `reasoning_content`、`finish_reason=length`、正文为空。聊天测试建议 `max_tokens >= 1024`（推荐 4096）。
- 上游可能对含客户端指纹的 `system`/`assistant` 文本返回 HTTP 400 / 业务码 `11128`（"unapproved channel"）。测试请使用简短 `user` 消息；不要做规避性修改。
- 安全要求：网关/脚本统一出站客户端仅放行 `api.cnb.cool`，禁跨主机重定向，忽略代理环境变量；日志不记录 Token、默认不记录对话正文。

### 2.4 当前仓库状态

- 已完成：`docs/intranet-test-plan.md`（完整内网测试方案）、`webui/`（零依赖 Node 预览台与 OpenAI 兼容层，可按需忽略）、`.cnb.yml`（工作区启动配置）、`README.md`。
- `webui/` 已提供：简化 SSE 接口 `/api/chat`、探测 `/api/models/probe`、实时/静态模型目录、OpenAI 兼容 `GET /v1/models` 与 `POST /v1/chat/completions`（流式清洗 + 非流式聚合 + `tool_calls`/`reasoning_content`/`usage`）、内存用量统计 `GET /api/usage`、鉴权失败滑动窗口限流。
- **尚未实现**：Go 版核心网关。不要把计划中的 Go 服务当作当前已存在；后续实现按 `references/api-protocol.md` 与 `references/deployment.md` 推进，接口契约可参考 Node 预览层。
- 当前环境工具：Node、Python 3.12、curl 可用；Go 未安装（如选用的 CNB 镜像自带 Go 再离线构建）。

## 3. 快速本地接入 CNB 模型测试

### 3.1 步骤

在 CNB 工作区内执行（`CNB_TOKEN` 与 `CNB_REPO_SLUG` 已由平台注入）：

```bash
# 1) 环境检查（只显示是否存在，不打印 Token）
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py check-env

# 2) 探测模型（每模型一次最小请求：max_tokens=16，首 token 后立即中断）
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py probe \
  --models hy4.1-flash,deepseek-v4.1-flash

# 3) 最小对话测试（默认流式输出正文，元信息写 stderr）
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py chat \
  --model hy4.1-flash --prompt "只回复：OK" --max-tokens 1024

# 4) 需要机器可读结果或查看思考过程时
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py chat \
  --model hy4.1-flash --prompt "只回复：OK" --max-tokens 1024 --no-stream --show-reasoning

# 5) 探测结果 JSON
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py probe --models hy4.1-flash --json
```

脚本特性：仅用 Python 标准库；`http.client` 直连 `api.cnb.cool`（不读取代理环境变量、不跟随重定向、开启 TLS 校验）；校验模型 ID 与仓库 slug；不打印 Token；探测单次最多 8 个模型、间隔 ≥1.2s、单模型最多 16 tokens。

### 3.2 直接使用 curl（备用）

```bash
curl -sS -N --max-time 30 -X POST \
  "https://api.cnb.cool/${CNB_REPO_SLUG}/-/ai/chat/completions" \
  -H "Authorization: Bearer ${CNB_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"model":"hy4.1-flash","messages":[{"role":"user","content":"只回复：OK"}],"stream":true,"max_tokens":1024}'
```

注意：`stream` 必须为 `true`；逐行解析 `data:` 开头的 JSON，遇到 `data: [DONE]` 结束；不要把 Token 写入命令行历史或日志。

### 3.3 结果判定

| 结果 | 结论 |
|---|---|
| HTTP 200 且收到 `model` + 任意 delta/`finish_reason` | 模型可用；记录实际路由模型与首 token 耗时 |
| 200，仅 `reasoning_content`、`finish_reason=length`、正文空 | 预算不足，增大 `--max-tokens` 后重测 |
| 400 且含 `11128` / `unapproved channel` | 触发上游内容指纹风控；简化或移除 system/assistant，保持短 user 提示 |
| 401/403 | `CNB_TOKEN` 缺失/过期/无权限；确认在 CNB 工作区运行 |
| 402/429 | 额度不足或限流；停止请求并核对平台额度 |
| 5xx/超时/流中断 | 有限重试（≤2 次）；仍失败则记录并中止 |
| 连接失败/解析失败 | 检查是否在 CNB 内网工作区；不要尝试改用公网代理或外部 API |

> 边界说明：这里的“本地”指 CNB 工作区/流水线内部本地端口或本机脚本测试。离开 CNB 内网后该端点不可达，也不能通过公网代理、隧道或逆向接口替代。

## 4. 快速部署相关服务

### 4.1 当前可运行服务（WebUI 预览，可忽略）

```bash
bash webui/start.sh     # 启动，默认 127.0.0.1:8080，健康检查 /health
curl -s http://127.0.0.1:8080/health
bash webui/stop.sh      # 停止
```

- 预览地址：取 `CNB_VSCODE_PROXY_URI`，将 `{{port}}` 替换为 `WEBUI_PORT`（默认 8080），由 CNB 工作区端口代理提供。
- OpenAI 兼容 Base URL：`${PREVIEW%/}/v1`，提供 `GET /v1/models`、`POST /v1/chat/completions`（`stream` 透传清洗 / 非流式聚合）、`GET /api/usage`；未设置 `WEBUI_KEY` 时免鉴权。
- 日志/PID：`/workspace/.webui/`；`.cnb.yml` 已配置工作区启动时自动运行 `webui/start.sh`。
- 可选环境变量：`WEBUI_KEY`（访问密钥；OpenAI 接口接受 `Authorization: Bearer` 或 `x-api-key`，WebUI 用 `X-WebUI-Key`）、`WEBUI_AUTH_FAIL_MAX`、`WEBUI_AUTH_FAIL_WINDOW_MS`、`WEBUI_MODEL_SOURCE`（`hybrid` 默认 / `config` / `static` 严格合规）、`WEBUI_MODEL_CACHE_TTL_MS`、`WEBUI_MODELS`、`WEBUI_MODEL_CATALOG`、`WEBUI_MODEL`、`WEBUI_PORT`。默认模型 `hy4.1-flash`；实时目录失败时回退静态目录。
- 详细说明见 `references/deployment.md` 与仓库 `README.md`。

### 4.2 部署新服务（Go 网关 / 其他服务）的通用步骤

1. 修改 `.cnb.yml` 的 `$: vscode` 阶段（镜像 `cnbcool/default-dev-env:latest`、`keepAliveTimeout: 18h`），在 stage script 中执行启动脚本；不要在配置中写任何密钥。
2. 启动脚本：检查 `CNB_TOKEN` / `CNB_REPO_SLUG` 存在才启动；PID 文件 + 日志文件；幂等停旧实例；启动后轮询 `/health`；失败输出日志并以非 0 退出。
3. 服务监听内部端口（纯内网测试用 `127.0.0.1`；端口代理预览才用 `0.0.0.0`），不得另开公网入口/隧道。
4. 离线构建：`GOPROXY=off GOSUMDB=off GOFLAGS=-mod=vendor GOTOOLCHAIN=local`；优先零外部依赖。
5. 部署后验证：`/health` 返回 200；`/api/models` 或探测脚本可运行；最小 chat 测试成功；日志中无 Token；`ss -ltnp` 仅监听预期端口；无外网流量。
6. 模板、校验清单与回滚步骤见 `references/deployment.md`。

## 5. 额度与合规执行要点

- 探测：每模型最多 16 tokens 且首 token 后中断；最多 8 模型/次、间隔 ≥1.2s、≤12 次/分钟；仅探测目录内模型。
- 真实对话测试：最小冒烟即可（非流式 1 次、流式 1 次、推理/并发少量）；默认预算上限为月额度的 5% 且 ≤25 Credits、≤200 万 tokens、≤50 次真实请求/轮。
- 正式测试前记录平台额度基线，结束后记录差值并对账；偏差 >20% 或触发 402/429 立即停止。
- 日志只记录模型、状态、耗时、实际路由模型、tokens 统计；不记录 Token、Authorization、prompt/回复正文（调试需脱敏并销毁）。
- 任何外网连接成功、可疑外联计数异常、Token 泄露即判失败并中止测试。

## 6. 参考与脚本索引

- `scripts/cnb_client.py`：零依赖本地测试客户端（`check-env` / `probe` / `chat`）。
- `references/api-protocol.md`：端点、请求/SSE 响应格式、模型目录与实测结果、错误与 11128、最小探测协议。
- `references/deployment.md`：当前仓库状态、WebUI/未来 Go 网关部署模式、`.cnb.yml`、验证与回滚。
- `references/intranet-testing.md`：红线、额度预算、最小测试用例、无外网六层验证摘要、报告要素。
- 仓库文档：`README.md`、`docs/intranet-test-plan.md`。
- 服务端零依赖测试：`webui/openai.test.mjs`、`webui/server.test.mjs`（`node --test webui/openai.test.mjs webui/server.test.mjs`，不触发真实模型请求）。

## 7. 按任务选择动作

- “有哪些模型 / 探测模型是否可用” → 查看 WebUI `/api/models`（刷新用 `/api/models?refresh=1`），再用 `cnb_client.py probe` 或 WebUI `/api/models/probe` 验证可用性；报告请求 ID、实际模型、耗时与错误。
- “本地调用 CNB 模型做测试” → 运行 `cnb_client.py chat`；需要原始协议参考时读 `references/api-protocol.md`。
- “用 OpenAI 客户端接入预览服务” → Base URL 指向 `http://127.0.0.1:${WEBUI_PORT:-8080}/v1`（或端口代理地址加 `/v1`），设置 `WEBUI_KEY` 时带 `Authorization: Bearer`；支持 `/v1/models` 与 `/v1/chat/completions` 流式/非流式。
- “部署预览/相关服务” → 已有服务用 `webui/start.sh`；新服务按 `references/deployment.md` 与 `.cnb.yml` 模式落地。
- “实现 Go 网关 / 补测试” → 先读 `docs/intranet-test-plan.md` 与协议参考，再按计划实现接口与测试；不要声称未实现的接口已经存在。
- “检查是否越权访问外网” → 按 `references/intranet-testing.md` 第 4 节与完整测试方案执行并保留证据。

---

# 附录 A：CNB 内网模型端点协议参考

> 对应仓库文件：`.codebuddy/skills/cnb-go/references/api-protocol.md`

## 1. 端点与鉴权

- 端点：`POST https://api.cnb.cool/<org>/<repo>/-/ai/chat/completions`
  - `<org>/<repo>` 取环境变量 `CNB_REPO_SLUG`（例如 `rice-King/cnb-go`）。
  - 仅可在 CNB 云工作区/流水线内网访问；公网不可达。
- 鉴权：`Authorization: Bearer <CNB_TOKEN>`
  - `CNB_TOKEN` 由 CNB 工作区/流水线运行时注入，生命周期短，工作区回收后失效。
  - 只检查是否存在，禁止打印、落盘、写入报告或提交到仓库。
- 兼容性：该端点采用 OpenAI Chat Completions 风格，但**只返回 SSE 流**。
  - 即使客户端期望非流式，也应在请求体固定 `"stream": true`，由客户端/网关聚合。
- 禁止事项：不访问任何外网地址；不通过公网代理/隧道/中继访问；不逆向网页/前端接口（WebUI 可选的模型目录源边界见第 7 节）；不读取或使用 `ACC_PRODUCT_CONFIG_V2` 等 IDE 配置中的 token 作为模型测试凭据。

## 2. 请求体

```json
{
  "model": "hy4.1-flash",
  "messages": [
    { "role": "user", "content": "只回复：OK" }
  ],
  "stream": true,
  "max_tokens": 1024,
  "temperature": 0
}
```

关键字段：

| 字段 | 说明 |
|---|---|
| `model` | 模型 ID（目录见第 4 节）；上游会在响应 `model` 中回显实际路由模型 |
| `messages` | `system` / `user` / `assistant`；测试时尽量只用简短 `user` 消息 |
| `stream` | 必须为 `true` |
| `max_tokens` | 输出预算。上游可能将推理内容计入该预算；过小时可能只输出推理、正文为空 |
| `temperature` | 0–2；测试建议 0 |
| `reasoning_effort` | 上游可识别的思考强度字段；不传时也可能返回 `reasoning_content` |

注意：
- 官方 `/ai` 前缀没有模型列表/健康检查接口（`/-/ai/models` 等路径不可用），只能通过最小聊天请求探测；平台另有内部配置接口 `/-/ai-ide/v3/config` 可返回模型目录（见第 7 节，仅 WebUI 可选目录源使用）。
- 请求体大于约 1KB 且 `system` / `assistant` 含客户端指纹样文本时，可能触发 400/11128（见第 5 节）。

## 3. SSE 响应格式

逐行解析以 `data:` 开头的行；空行与注释行（`: ...`）忽略；`data: [DONE]` 为结束。

```text
data: {"id":"...","model":"hy4.1-flash","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"","reasoning_content":""},"finish_reason":""}]}

data: {"id":"...","model":"hy4.1-flash","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"","reasoning_content":"思考片段"},"finish_reason":""}]}

data: {"id":"...","model":"hy4.1-flash","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":{"prompt_tokens":25,"completion_tokens":55,"total_tokens":80}}

data: [DONE]
```

字段映射：

- `model`：上游实际路由模型（例如请求 `deepseek-v4.1-flash` 或 `glm-5.3-flash` 当前也可能回显 `hy4.1-flash`）。
- `choices[0].delta.content`：最终回答正文增量。
- `choices[0].delta.reasoning_content`：思考过程/推理增量（非标准扩展字段）。
- `choices[0].delta.tool_calls`：工具调用增量（数组，按 index 合并 `id`、`function.name`、`function.arguments`）。
- `choices[0].finish_reason`：`stop`、`length` 等；`length` 且 `content` 为空通常表示推理耗尽预算。
- `usage`：通常出现在最后一个数据块，含 `prompt_tokens`、`completion_tokens`、`total_tokens`，以及缓存/推理明细。

非流式聚合示例（服务端实现时使用）：拼接 `content`、`reasoning_content`，按 index 合并 `tool_calls`，保留最后一个 `finish_reason` 与非空 `usage`，`id/model/created` 取上游值。

## 4. 模型目录与路由事实

- 2026-12-26 通过平台内部配置接口 `GET /<slug>/-/ai-ide/v3/config` 读到的实时目录（7 个）：

| 模型 ID | 名称 | 关键元数据 |
|---|---|---|
| `hy4std` | Hy4 | 别名 `hy4free`；960K 输入 / 64K 输出；x0.29 credits |
| `hy4.1-flash` | Hy4.1 flash | `isDefault: true`；960K 输入 / 64K 输出；活动期 x0.00 credits、限时免费（2026-12-01～2027-01-31） |
| `hy4.1-flash-paid` | Hy4.1 flash | 同规格；x0.03 credits |
| `deepseek-v4.1-flash` | DeepSeek-V4.1-Flash | 1M 输入 / 128K 输出；支持图片/工具/思考；x0.11 credits |
| `glm-5.3-flash` | GLM-5.3-Flash | 1M 输入 / 131K 输出；x0.08 credits |
| `glm-5.3-flashx` | GLM-5.3-FlashX | 1M 输入 / 131K 输出；x0.19 credits |
| `mimo-v2.6-pro` | Xiaomi MiMo-V2.6-Pro | 1M 输入 / 128K 输出；x0.13 credits |

- 静态回退目录与 `cnb_client.py` 默认列表已同步为以上 7 个模型；`WEBUI_MODEL` 未设置时优先使用实时目录的 `isDefault` 模型（`hy4.1-flash`）。
- 旧目录 ID `hy4-flash`、`kimi-k3` 已不在实时目录中，但官方 `/ai/chat/completions` 仍接受它们并回显实际模型 `hy4.1-flash`。
- 2026-12-26 实测探测：经官方 `/ai/chat/completions` 请求实时目录模型（如 `hy4.1-flash`、`glm-5.3-flash`、`glm-5.3-flashx`、`mimo-v2.6-pro`）均返回 HTTP 200，实际路由均回显 `hy4.1-flash`。
- 因此界面/文档需要区分“请求的模型 ID”和“上游实际路由模型”；探测结果中 `actual_model` 代表后者。
- 模型列表会随平台和配置变化，测试前先探测，不要把历史结果当作永久事实。

## 5. 常见错误与处理

| 现象 | 含义 | 处理 |
|---|---|---|
| HTTP 400，业务码 `11128` / `unapproved channel` / `Illegal API invocation` | 上游客户端指纹风控（主要扫描 `system`/`assistant` 文本，模糊匹配，大请求更易触发） | 简化或移除 `system`/`assistant` 内容，用短 `user` 提示重试；不要进行规避/绕过性改造 |
| HTTP 401/403 | `CNB_TOKEN` 缺失、过期或权限不足 | 确认在 CNB 工作区/流水线内运行并重新获取平台注入 token |
| HTTP 402 | 额度不足或配额受限 | 停止真实调用，核对 CNB 控制台额度 |
| HTTP 429 | 请求过频或额度受限 | 指数退避、降低请求量，停止重复重试 |
| HTTP 5xx / 超时 / 流中断 | 上游暂时故障或网络问题 | 有限重试（≤2 次）；仍失败则记录并中止 |
| 200 但 `finish_reason=length` 且 `content` 为空 | 推理内容耗尽 `max_tokens` | 增大 `max_tokens`（聊天建议 ≥1024，复杂任务 4096） |
| 200 无任何 `data:` 块 | 非预期响应或流被截断 | 记录状态码与有限响应摘要，不要无限重试 |

错误文本输出前需脱敏：去掉 `Bearer ...`、截断长度、不输出堆栈与内部地址细节。

## 6. 最小探测协议

1. 对每个模型发送：`messages=[{"role":"user","content":"ping"}]`，`stream=true`，`max_tokens=16`，`temperature=0`。
2. 读取到 `model` 字段且出现任意 `delta.content` / `delta.reasoning_content` / `finish_reason` 后立即判定成功并关闭连接（首 token 后中断，降低额度消耗）。
3. 记录：`ok`、HTTP 状态、耗时（ms）、实际模型、错误信息。
4. 安全限流：单次最多 8 个模型、模型间隔 ≥1.2s、每分钟最多 12 次、每个模型最多 16 tokens；仅探测目录内模型。
5. 探测会消耗少量额度；正式测试需记录额度前后差值（见 `intranet-testing.md`）。

## 7. 模型目录内部配置接口（WebUI 可选，非官方）

- 路由：`GET https://api.cnb.cool/<org>/<repo>/-/ai-ide/v3/config`
- 鉴权与请求头：`Authorization: Bearer <CNB_TOKEN>`；`Accept: application/json`；`User-Agent` 必须精确为 `CLI/2.164.0 CodeBuddy/2.164.0`（其他 UA/空 UA 返回 502 `MODEL_CONFIG_UNAVAILABLE`）。
- 响应：`{"code":0,"msg":"OK","requestId":"...","data":{...}}`，其中：
  - `data.models[]`：模型目录（字段含 `id/name/descriptionZh/descriptionEn/aliases/vendor/credits/isDefault/supportsImages/supportsToolCall/supportsReasoning/onlyReasoning/reasoning/maxInputTokens/maxOutputTokens/maxAllowedSize/contextWindow/relatedModels/labels` 等）；
  - `data.modelPromotions[]`：限时活动/折扣（`modelIds`、`badge.label`、`hover.textZh`、`schedule`、`matchers`、`priority`）；
  - `data.agents[]`：CodeBuddy CLI 等 agent 的模型白名单与工具配置。
- 其他路径：`/-/ai/models`、`/-/ai/v1/models`、`/-/ai/config` 为 404；`/-/ai-ide/v2/config` 为 502；`/-/ai-ide/v4/config`、`/-/ai-ide/v2/models`、`/-/ai-ide/v3/models` 为 403；`/-/ai-ide/v2/chat/completions` 允许 POST（`cnb-bridge-go` 使用），`/-/ai-ide/v3/chat/completions` 为 403。
- WebUI 集成方式：
  - `WEBUI_MODEL_SOURCE=hybrid`（默认）：启动及 TTL（默认 5 分钟，`WEBUI_MODEL_CACHE_TTL_MS`）过期后请求该接口；成功则用实时目录，失败保留上次快照或回退静态目录；
  - `WEBUI_MODEL_SOURCE=config`：仅用实时目录，无历史快照且拉取失败时 `/api/models` 返回 502；
  - `WEBUI_MODEL_SOURCE=static`：完全不访问该接口，仅用静态目录（严格合规模式）。
  - 仅映射目录/元数据，不读取 `agents[].instructions`/`tools`；不加载外链 `iconUrl`；聊天流量始终走官方 `/-/ai/chat/completions`。
- 合规提示：该接口是 CodeBuddy IDE/CLI 使用的内部接口，未见于 `docs.cnb.cool`，并依赖匹配官方 CLI UA；若项目要求“仅调用官方文档化接口”，请保持 `WEBUI_MODEL_SOURCE=static`，不要将其用于聊天或绕过配额。

---

# 附录 B：CNB 工作区部署参考

> 对应仓库文件：`.codebuddy/skills/cnb-go/references/deployment.md`

## 1. 仓库当前状态

| 目录/文件 | 说明 |
|---|---|
| `docs/intranet-test-plan.md` | 完整内网测试方案（目标、范围、额度、隔离、用例、回滚、审计、报告） |
| `webui/` | 当前唯一可运行服务：零依赖 Node.js 预览台（`server.mjs` + `public/` + 启停脚本） |
| `.cnb.yml` | 工作区启动配置：`$: vscode` 阶段执行 `webui/start.sh` |
| `README.md` | 项目与 WebUI 使用说明 |
| 核心 Go 网关 | **尚未实现**；实现时以本 skill 与 `docs/intranet-test-plan.md` 为契约，勿假定已存在 Go 接口 |

> 用户允许忽略 WebUI 部分；本节把 WebUI 启停作为“当前可部署服务”的最小示例，并把网关部署模式单独列出。

## 2. 环境前提

- 运行位置：CNB 云工作区或 CNB 流水线（内网），不在公网机器上部署真实调用。
- 平台自动注入变量（只读取，不明文打印）：
  - `CNB_TOKEN`：调用 `api.cnb.cool` 内网模型的 Bearer 凭据（短期有效）
  - `CNB_REPO_SLUG`：`org/repo`，用于拼接端点路径
  - `CNB_VSCODE_PROXY_URI`：工作区端口代理模板，形如 `https://<subdomain>-{{port}}.cnb.run/`
- 禁止把任何 token 写入 `.cnb.yml`、脚本、代码、日志、README 或提交历史；不要使用 `ACC_PRODUCT_CONFIG_V2` 中的 token 做模型调用。
- 工具链检查：先确认可用运行时（当前环境有 Node 24、Python 3.12，未安装 Go）。若需 Go 构建，确认所选镜像自带 Go；**禁止联网下载工具链/依赖**。依赖必须提前 vendor 并离线构建：
  ```bash
  GOPROXY=off GOSUMDB=off GOFLAGS=-mod=vendor GOTOOLCHAIN=local go build ./...
  ```

## 3. 部署现有 WebUI 预览服务（可选）

```bash
cd /workspace
bash webui/start.sh     # 启动并在 127.0.0.1:8080 做健康检查
curl -s http://127.0.0.1:8080/health
bash webui/stop.sh      # 停止
```

- 启动脚本行为：校验 `CNB_TOKEN`/`CNB_REPO_SLUG` 存在 → 按 PID 文件幂等停止旧进程 → `nohup node webui/server.mjs` → 轮询 `/health` → 输出预览地址（`$CNB_VSCODE_PROXY_URI` 中 `{{port}}` 替换为 `WEBUI_PORT`，默认 8080）。
- 运行文件：PID/日志位于 `/workspace/.webui/`（已在 `.gitignore` 忽略）。
- 预览访问：浏览器访问输出地址，例如 `https://<subdomain>-8080.cnb.run/`（由 CNB 工作区端口代理提供；不得再自建公网隧道/中继）。
- 可用环境变量：
  - `WEBUI_PORT`（默认 8080）、`WEBUI_HOST`（默认 `0.0.0.0`，端口代理需要）
  - `WEBUI_KEY`（可选访问密钥；设置后 WebUI 用 `X-WebUI-Key`，OpenAI 接口接受 `Authorization: Bearer` / `x-api-key`）
  - `WEBUI_AUTH_FAIL_MAX`（默认 10）、`WEBUI_AUTH_FAIL_WINDOW_MS`（默认 60000）
  - `WEBUI_MODEL_SOURCE`（`hybrid` 默认 / `config` / `static` 严格合规）、`WEBUI_MODEL_CACHE_TTL_MS`（默认 300000）
  - `WEBUI_MODELS` / `WEBUI_MODEL_CATALOG` / `WEBUI_MODEL` / `WEBUI_DEFAULT_MAX_TOKENS`
- 安全边界：`webui/server.mjs` 仅访问 `https://api.cnb.cool`：聊天固定 `/<repo>/-/ai/chat/completions`；`hybrid`/`config` 目录源会读取同域 `/<repo>/-/ai-ide/v3/config`（需 CodeBuddy CLI UA，非官方内部接口），`static` 模式不访问；不引用外链资源，Token 仅在服务端注入，日志不记录 Token 与对话正文。

## 4. CNB 工作区自动启动配置

`.cnb.yml` 模板（与当前仓库一致）：

```yaml
$:
  vscode:
    - docker:
        image: cnbcool/default-dev-env:latest
      runner:
        cpus: 2
      services:
        - name: vscode
          options:
            keepAliveTimeout: 18h
        - docker
      stages:
        - name: start-webui
          script: |
            set -euo pipefail
            bash "$(pwd)/webui/start.sh"
```

要点：
- 工作区启动阶段自动执行启动脚本；`CNB_TOKEN` 与仓库 slug 由平台注入，配置文件里不出现任何密钥。
- 长连接/心跳可防止工作区因空闲被提前回收（`keepAliveTimeout`）。
- 若流水线/工作区使用其他默认分支，确认 `$: vscode` 所在分支为默认分支。

## 5. 未来 Go 网关部署模式

按以下约束实现与部署（端点/协议见 `api-protocol.md`）：

1. **进程与端口**
   - 仅监听回环（纯内网测试：`127.0.0.1:<port>`）或 CNB 端口代理需要的内部端口；禁止额外公网监听/隧道。
   - 提供 `/healthz`（或 `/health`）返回 `{status:"ok"}`；启动时 fail-fast 校验端口、Token、仓库 slug。
2. **启动脚本模式**（可参考 `webui/start.sh`）
   - 前置检查环境变量存在才启动；PID 文件 + 日志文件；重复执行幂等停止旧实例；等待健康检查成功再退出 0；失败时输出最近日志并退出非 0。
   - 优雅处理 `SIGTERM/SIGINT`；设置合理请求/流超时，客户端断开时取消上游请求（停止消耗额度）。
3. **出站约束**
   - 统一出站客户端：仅允许 `https://api.cnb.cool`；禁重定向跨主机；显式忽略 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY`；解析后校验主机/内网 IP；禁止任何其他域名/IP 出站。
   - 推荐实现/测试点：允许列表单测、公网 IP/Metadata 地址负向探测、环境代理陷阱、抓包/防火墙计数（详见 `docs/intranet-test-plan.md` 与 `intranet-testing.md`）。
4. **鉴权与请求限制**
   - 网关客户端鉴权使用随机 Key（Secrets 注入），常量时间比较，失败限速。
   - 请求体大小上限、JSON 校验、消息数量/长度限制；`messages` 仅接受预期角色；错误信息脱敏（不返回上游内部细节/堆栈/Token）。
5. **协议面（待实现时）**
   - `/v1/chat/completions`：流式透传或非流式聚合（上游固定 `stream:true`）。
   - `/v1/messages`（Anthropic，可选）：Messages ↔ OpenAI 转换、流式事件机。
   - `/v1/models`：当前 Node 预览层已实现（OpenAI list + 模型元数据/别名）；严格静态模式不访问 `v3/config`，`hybrid`/`config` 模式通过 `/-/ai-ide/v3/config` 读取实时目录（可选、非官方接口）；`GET /api/models` 提供更丰富的元数据与探测状态，`?refresh=1` 强制刷新。
   - `/v1/chat/completions`：当前 Node 预览层已实现（强制上游流式；`stream:true` 清洗透传，非流式聚合 `content`/`reasoning_content`/`tool_calls`/`usage`，鉴权失败滑动窗口限流）；`GET /api/usage` 提供内存用量统计。Go 版实现仍待完成。
   - `/api/chat`：WebUI 使用的简化 SSE 接口（当前 Node 预览层已实现）。
6. **日志与审计**
   - 单行结构化 JSON：请求 ID、路径、状态、耗时、模型、tokens、上游主机；默认不记录 prompt/回复正文与 Authorization。
   - 日志/报告仅记录探测结果与统计（模型、状态、耗时、实际路由模型），用于额度对账与“无外网访问”证据。

## 6. 部署后验证清单

```bash
# 1) 环境变量存在性（不打印值）
[ -n "${CNB_TOKEN:-}" ] && echo "CNB_TOKEN present" || echo "CNB_TOKEN missing"
echo "repo=$CNB_REPO_SLUG"

# 2) 服务健康与端口
curl -sf http://127.0.0.1:${PORT:-8080}/health

# 3) 模型目录 / 探测（当前 WebUI 服务）
curl -s http://127.0.0.1:${PORT:-8080}/api/models | head -c 500
curl -s http://127.0.0.1:${PORT:-8080}/v1/models | head -c 300
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py probe --models hy4.1-flash

# 4) 最小对话测试
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py chat --model hy4.1-flash --prompt "只回复：OK" --max-tokens 1024

# 5) 日志脱敏检查（应无输出）
grep -n "$CNB_TOKEN" /workspace/.webui/webui.log 2>/dev/null || true
```

## 7. 回滚与清理

- 停止进程：优先 `webui/stop.sh` 或按 PID 文件 `kill`（超时再 `SIGKILL`）；确认端口释放（`ss -ltnp`）。
- 清理临时目录、日志与 `.env`；轮换/删除任何测试用静态密钥；确认 `CNB_TOKEN` 为平台临时凭据（工作区结束即失效）。
- 撤销测试分支改动使用 `git revert`，禁止对 `main` 强推；若探测/测试超预算或发现外联异常，立即停止并保留证据后复核。
- 恢复初始网络策略（移除临时防火墙/namespace 规则）。

---

# 附录 C：内网模型测试与合规参考

> 对应仓库文件：`.codebuddy/skills/cnb-go/references/intranet-testing.md`

完整方案见仓库 `docs/intranet-test-plan.md`；本文件提炼 AI 执行本地模型测试时的最小必要约束。

## 1. 红线

1. 聊天与探测仅访问 CNB 内网端点 `https://api.cnb.cool/<org>/<repo>/-/ai/chat/completions`；WebUI 的 `WEBUI_MODEL_SOURCE=hybrid`（默认）/`config` 额外允许读取同域 `/<org>/<repo>/-/ai-ide/v3/config`（非官方内部模型目录接口，需 CodeBuddy CLI UA；严格合规用 `static` 关闭）。严禁任何外网访问、代理、隧道、公共中继、第三方 API。
2. 仅使用平台注入的 `CNB_TOKEN`；禁止打印/落盘/提交 Token；禁止使用 IDE 配置里的 token 替代。
3. 不逆向网页/前端接口、不抓取前端会话、不轮换多账号/多组织规避配额、不压测、不循环刷额度。
4. 测试数据全部为合成短文本；不使用真实业务/个人数据。
5. 构建与测试期同样禁止外网：Go 依赖必须 vendor 并 `GOPROXY=off`；不下载外部脚本/工具链。

## 2. 额度预算（默认值，可评审调整）

| 项目 | 上限 |
|---|---|
| 单次完整真实测试 | ≤ 月可用额度的 5%，且 ≤ 25 Credits |
| 总 Token | ≤ 2,000,000 tokens |
| 真实端点请求数 | ≤ 50 次/轮 |
| 模型探测 | 每模型 16 tokens、首 token 后中断；单次 ≤8 模型；间隔 ≥1.2s；≤12 次/分钟 |
| 单请求 `max_tokens` | 聊天建议 1024（推荐 4096），硬上限 32768 |
| 并发 | 首轮 1，通过后最高 4；禁止压测 |
| 重试 | ≤ 2 次（指数退避），禁止无限重试 |

- 剩余额度 < 2× 测试预算时，跳过真实端点 E2E，改用本地 Mock；
- 真实测试前后记录 CNB 控制台额度，差值须与统计对账（偏差 >20% 停止复核）；
- 真实测试只做最小冒烟：非流式 1 次、流式 1 次、推理/工具各 1 次以内、并发短测 1 组。

## 3. 本地模型测试用例（最小集）

| ID | 场景 | 方法 | 通过标准 |
|---|---|---|---|
| ENV-01 | 环境检查 | `cnb_client.py check-env` | `CNB_TOKEN=present`、repo 合法、不输出 Token 明文 |
| PRB-01 | 模型探测 | `cnb_client.py probe --models ...` | 返回 `ok=true/false`、HTTP 状态、耗时、实际路由模型；失败有可读原因 |
| CHAT-01 | 非流式聚合 | `cnb_client.py chat --no-stream --prompt "只回复：OK"` | `ok=true`，content 为预期文本，统计 `model/finish_reason/usage` |
| CHAT-02 | 流式消费 | `cnb_client.py chat --prompt "只回复：OK"` | 逐块输出、正常结束、无截断/乱码、耗时统计合理 |
| REASON-01 | 推理预算 | `--max-tokens 32` 与 `--max-tokens 1024` 对比 | 小预算可能出现 `finish_reason=length` 且正文为空；工具提示用户提高预算 |
| ERR-01 | 非法模型 | `probe --models invalid-model` 或非法字符模型名 | 客户端拒绝非法 ID 或上游返回可解析错误，不崩溃 |
| ERR-02 | 鉴权/额度错误 | 临时置空 Token（不启动真实请求）/ 上游 401/402/429 | 错误被脱敏并明确分类，不重试刷请求 |
| CONC-01 | 轻并发 | 最多 2 个并发短请求（受预算约束） | 响应互不串流、无连接泄漏 |
| NET-01 | 无外网约束 | 负向探测 `example.com` / `1.1.1.1` / `169.254.169.254` / 代理陷阱 / 302 外跳 | 全部被拒绝；无成功外网连接 |
| SEC-01 | 日志脱敏 | 扫描日志/输出中的 `CNB_TOKEN` 与 `Bearer` | 无 Token 明文、无敏感头；默认无对话正文 |
| CLEAN-01 | 清理 | 检查进程、端口、临时文件、后台任务 | 无残留进程/文件；密钥未入库 |

## 4. “不代理到外网”验证（摘要）

按六层证据链执行并留存结果，详见 `docs/intranet-test-plan.md`：

1. **静态**：源码仅允许统一出站客户端访问 `api.cnb.cool`；无代理/隧道依赖；离线构建通过。
2. **代码守卫**：白名单主机校验 + 解析后内网 IP 校验 + 禁止跨主机重定向 + 显式忽略环境代理；配套单测。
3. **隔离计量**：对运行服务的专用 UID / network namespace 设置默认拒绝出站（仅放行 `api.cnb.cool` 与回环），带计数与日志。
4. **主动负向探测**：公网域名、公网 IP、`169.254.169.254`、302 外跳、形似域名、`file://`、代理陷阱全部必须失败。
5. **运行捕获**：`tcpdump` 过滤非白名单/非回环流量应为 0；`ss`/socket 快照仅内网与回环；出站审计日志仅白名单；指标 `external_attempts_total = 0`。
6. **结束门禁**：任一外网连接成功或计数异常即判 FAIL，中止并保留证据。

## 5. 测试报告最小信息

- 基本信息：仓库/slug、环境（CNB 工作区）、执行时间、操作者、流水线 ID、脚本/服务版本或 commit。
- 探测结果表：模型 ID、ok、HTTP、耗时、实际模型、错误。
- 对话测试摘要：stream/non-stream、耗时、tokens/usage、finish_reason、是否出现空正文截断。
- 额度：开始前/结束后平台额度、差值、预算上限、是否触发限流/熔断。
- 无外网证明：六层证据索引与结论（正常期外网包数=0）。
- 合规：Token 未泄露、日志脱敏扫描结果、无真实数据、清理与回滚确认。

---

# 附录 D：零依赖本地测试脚本 cnb_client.py

将以下代码保存为 `cnb_client.py` 即可直接使用（Python 3.8+，仅标准库）；仓库中亦有可执行版本：`.codebuddy/skills/cnb-go/scripts/cnb_client.py`。

```python
#!/usr/bin/env python3
"""Stdlib-only local client for testing the CNB in-network AI model endpoint.

Design constraints:
- Only ever connects to https://api.cnb.cool/<repo>/-/ai/chat/completions.
- Uses the platform-injected CNB_TOKEN from the environment; never prints it.
- Does not honor HTTP(S)_PROXY env vars (http.client direct connection).
- Probe sends one minimal request per model (max_tokens=16), stops after the
  first token, and closes the connection immediately.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import ssl
import sys
import time

ALLOWED_HOST = "api.cnb.cool"
DEFAULT_MODELS = [
    "hy4std",
    "hy4.1-flash",
    "hy4.1-flash-paid",
    "deepseek-v4.1-flash",
    "glm-5.3-flash",
    "glm-5.3-flashx",
    "mimo-v2.6-pro",
]
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
BEARER_RE = re.compile(r"Bearer\s+\S+", re.IGNORECASE)


def eprint(*args):
    print(*args, file=sys.stderr)


def sanitize(value, limit=300):
    text = BEARER_RE.sub("Bearer ***", str(value or ""))
    text = " ".join(text.split())
    return text[:limit]


def require_env(repo_override=None):
    repo = (repo_override or os.environ.get("CNB_REPO_SLUG") or "").strip()
    token = os.environ.get("CNB_TOKEN") or ""
    if not repo:
        raise SystemExit("[cnb-client] CNB_REPO_SLUG is missing; run inside a CNB workspace or pass --repo org/repo.")
    if not REPO_RE.fullmatch(repo):
        raise SystemExit("[cnb-client] CNB_REPO_SLUG must look like org/repo.")
    if not token:
        raise SystemExit("[cnb-client] CNB_TOKEN is missing; it is injected by the CNB workspace/pipeline.")
    return repo, token


def upstream_path(repo):
    # The host is fixed to the CNB intranet allowlist; only the path varies.
    return f"/{repo}/-/ai/chat/completions"


def open_stream(repo, token, payload, timeout):
    conn = http.client.HTTPSConnection(
        ALLOWED_HOST,
        port=443,
        timeout=timeout,
        context=ssl.create_default_context(),
    )
    try:
        conn.request(
            "POST",
            upstream_path(repo),
            body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
        )
        resp = conn.getresponse()
        return conn, resp
    except Exception:
        try:
            conn.close()
        except Exception:
            pass
        raise


def parse_sse(line):
    text = line.strip()
    if not text.startswith("data:"):
        return None
    data = text[5:].strip()
    if not data or data == "[DONE]":
        return None
    try:
        obj = json.loads(data)
    except Exception:
        return None
    return obj if isinstance(obj, dict) else None


def extract_error(status, raw_text):
    detail = ""
    try:
        obj = json.loads(raw_text)
        if isinstance(obj, dict):
            err = obj.get("error")
            detail = str((err or {}).get("message") if isinstance(err, dict) else (err or obj.get("message") or ""))
    except Exception:
        detail = ""
    detail = sanitize(detail, 240)
    lowered = str(raw_text or "").lower()
    if status == 402:
        return "CNB quota/credits unavailable or restricted (HTTP 402)"
    if status in (401, 403):
        return "upstream auth failed; CNB_TOKEN may be missing, expired or forbidden"
    if status == 429:
        return "rate limited or quota restricted (HTTP 429)"
    if status == 400 and (
        "11128" in str(raw_text or "")
        or "unapproved channel" in lowered
        or "illegal api invocation" in lowered
    ):
        return "blocked by upstream fingerprint moderation (HTTP 400 / code 11128); simplify system/assistant text"
    if detail:
        return f"upstream HTTP {status}: {detail}"
    return f"upstream HTTP {status}"


def probe_one(repo, token, model, timeout):
    started = time.monotonic()
    result = {
        "id": model,
        "ok": False,
        "status": None,
        "latency_ms": 0,
        "actual_model": None,
        "error": None,
    }
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": "ping"}],
        "stream": True,
        "max_tokens": 16,
        "temperature": 0,
    }
    conn = None
    try:
        conn, resp = open_stream(repo, token, payload, timeout)
        result["status"] = resp.status
        if resp.status != 200:
            raw = resp.read(4096).decode("utf-8", "replace")
            result["error"] = extract_error(resp.status, raw)
            return result
        saw_token = False
        while True:
            line = resp.readline()
            if not line:
                break
            obj = parse_sse(line.decode("utf-8", "replace"))
            if not obj:
                continue
            model_name = obj.get("model")
            if isinstance(model_name, str) and model_name and model_name != "unknown":
                result["actual_model"] = model_name
            choices = obj.get("choices") or []
            if choices:
                choice = choices[0] or {}
                delta = choice.get("delta") or {}
                if delta.get("content") or delta.get("reasoning_content") or choice.get("finish_reason"):
                    saw_token = True
            if result["actual_model"] and saw_token:
                break
        if result["actual_model"] or saw_token:
            result["ok"] = True
        else:
            result["error"] = "no model chunk received"
    except Exception as exc:
        result["error"] = sanitize(f"{type(exc).__name__}: {exc}", 200)
    finally:
        result["latency_ms"] = int((time.monotonic() - started) * 1000)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
    return result


def run_check_env(args):
    repo = (os.environ.get("CNB_REPO_SLUG") or "").strip()
    token = os.environ.get("CNB_TOKEN") or ""
    ready = bool(repo and REPO_RE.fullmatch(repo) and token)
    info = {
        "CNB_REPO_SLUG": repo or "(missing)",
        "CNB_TOKEN": "present" if token else "missing",
        "upstream_host": ALLOWED_HOST,
        "upstream_path": upstream_path(repo) if REPO_RE.fullmatch(repo) else "(invalid repo slug)",
        "mode": "CNB intranet only; token value is never printed",
        "ready": ready,
    }
    print(json.dumps(info, ensure_ascii=False, indent=2))
    if not ready:
        eprint("[cnb-client] environment not ready")
        return 1
    return 0


def run_probe(args):
    repo, token = require_env(args.repo)
    raw_models = args.models.split(",") if args.models else DEFAULT_MODELS
    models = []
    for item in raw_models:
        model = item.strip()
        if not model:
            continue
        if not MODEL_RE.fullmatch(model):
            raise SystemExit(f"[cnb-client] invalid model id: {model}")
        if model not in models:
            models.append(model)
    if not models:
        raise SystemExit("[cnb-client] no models to probe")
    if len(models) > 8:
        raise SystemExit("[cnb-client] probe at most 8 models per run")

    results = []
    for index, model in enumerate(models):
        if index:
            time.sleep(1.2)
        result = probe_one(repo, token, model, args.timeout)
        results.append(result)
        if not args.json:
            actual = f" actual={result['actual_model']}" if result["actual_model"] else ""
            error = f" error={result['error']}" if result["error"] else ""
            print(
                f"{model:22} ok={str(result['ok']).lower():5} "
                f"http={result['status']} latency_ms={result['latency_ms']}{actual}{error}"
            )
    if args.json:
        print(json.dumps({"object": "list", "data": results}, ensure_ascii=False, indent=2))
    return 0 if all(r["ok"] for r in results) else 1


def run_chat(args):
    repo, token = require_env(args.repo)
    model = args.model.strip()
    if not MODEL_RE.fullmatch(model):
        raise SystemExit(f"[cnb-client] invalid model id: {model}")
    if not args.prompt.strip():
        raise SystemExit("[cnb-client] --prompt must not be empty")
    if not 16 <= args.max_tokens <= 32768:
        raise SystemExit("[cnb-client] --max-tokens must be between 16 and 32768")
    if not 0 <= args.temperature <= 2:
        raise SystemExit("[cnb-client] --temperature must be between 0 and 2")
    if not 1 <= args.timeout <= 600:
        raise SystemExit("[cnb-client] --timeout must be between 1 and 600 seconds")

    messages = []
    if args.system.strip():
        messages.append({"role": "system", "content": args.system})
    messages.append({"role": "user", "content": args.prompt})
    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "max_tokens": args.max_tokens,
        "temperature": args.temperature,
    }

    started = time.monotonic()
    conn = None
    content_parts = []
    reasoning_parts = []
    tool_call_count = 0
    usage = None
    finish_reason = None
    actual_model = None
    first_token_ms = None
    try:
        conn, resp = open_stream(repo, token, payload, args.timeout)
        if resp.status != 200:
            raw = resp.read(65536).decode("utf-8", "replace")
            error = extract_error(resp.status, raw)
            if args.no_stream:
                print(json.dumps({"ok": False, "status": resp.status, "error": error}, ensure_ascii=False, indent=2))
            else:
                eprint(f"[cnb-client] HTTP {resp.status}: {error}")
            return 1

        while True:
            line = resp.readline()
            if not line:
                break
            obj = parse_sse(line.decode("utf-8", "replace"))
            if not obj:
                continue
            model_name = obj.get("model")
            if isinstance(model_name, str) and model_name and model_name != "unknown":
                actual_model = model_name
            if isinstance(obj.get("usage"), dict):
                usage = obj["usage"]
            choices = obj.get("choices") or []
            if not choices:
                continue
            choice = choices[0] or {}
            if choice.get("finish_reason"):
                finish_reason = choice["finish_reason"]
            delta = choice.get("delta") or {}
            reasoning = delta.get("reasoning_content")
            if isinstance(reasoning, str) and reasoning:
                reasoning_parts.append(reasoning)
                if first_token_ms is None:
                    first_token_ms = int((time.monotonic() - started) * 1000)
                if args.show_reasoning and not args.no_stream:
                    sys.stderr.write(reasoning)
                    sys.stderr.flush()
            content = delta.get("content")
            if isinstance(content, str) and content:
                content_parts.append(content)
                if first_token_ms is None:
                    first_token_ms = int((time.monotonic() - started) * 1000)
                if not args.no_stream:
                    sys.stdout.write(content)
                    sys.stdout.flush()
            tool_calls = delta.get("tool_calls")
            if isinstance(tool_calls, list) and tool_calls:
                tool_call_count += len(tool_calls)
        if not args.no_stream:
            sys.stdout.write("\n")
            sys.stdout.flush()
    except KeyboardInterrupt:
        eprint("\n[cnb-client] interrupted; request aborted")
        return 130
    except Exception as exc:
        message = sanitize(f"{type(exc).__name__}: {exc}", 240)
        if args.no_stream:
            print(json.dumps({"ok": False, "error": message}, ensure_ascii=False, indent=2))
        else:
            eprint(f"[cnb-client] request failed: {message}")
        return 1
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    duration_ms = int((time.monotonic() - started) * 1000)
    content = "".join(content_parts)
    reasoning = "".join(reasoning_parts)
    summary = {
        "ok": True,
        "requested_model": model,
        "actual_model": actual_model or model,
        "finish_reason": finish_reason,
        "content": content,
        "reasoning_chars": len(reasoning),
        "usage": usage,
        "latency_ms": duration_ms,
        "first_token_ms": first_token_ms,
        "tool_calls": tool_call_count,
    }
    if args.show_reasoning and args.no_stream:
        summary["reasoning"] = reasoning

    if args.no_stream:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        if finish_reason == "length" and not content:
            eprint("[cnb-client] warning: finish_reason=length with empty content; raise --max-tokens")
        return 0

    if args.show_reasoning:
        eprint("\n")
    meta = (
        f"[cnb-client] model={summary['actual_model']} finish={finish_reason or '-'} "
        f"latency_ms={duration_ms} first_token_ms={first_token_ms if first_token_ms is not None else '-'}"
    )
    if usage:
        meta += f" tokens={usage.get('total_tokens', '-')}"
    if reasoning:
        meta += f" reasoning_chars={len(reasoning)}"
    eprint(meta)
    if finish_reason == "length" and not content:
        eprint("[cnb-client] warning: finish_reason=length with empty content; raise --max-tokens (reasoning may consume the budget)")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        description="Test the CNB in-network AI model endpoint (api.cnb.cool only; never prints CNB_TOKEN).",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_env = sub.add_parser("check-env", help="check CNB_TOKEN / CNB_REPO_SLUG presence without printing secrets")
    p_env.set_defaults(func=run_check_env)

    p_probe = sub.add_parser("probe", help="probe models with one minimal request each (max_tokens=16, early abort)")
    p_probe.add_argument("--models", default="", help="comma-separated model ids (default: current catalog ids)")
    p_probe.add_argument("--repo", default=None, help="override CNB_REPO_SLUG (org/repo)")
    p_probe.add_argument("--timeout", type=float, default=20, help="per-model timeout in seconds (default: 20)")
    p_probe.add_argument("--json", action="store_true", help="print machine-readable JSON")
    p_probe.set_defaults(func=run_probe)

    p_chat = sub.add_parser("chat", help="send a chat test request to the CNB in-network model endpoint")
    p_chat.add_argument("--prompt", required=True, help="user message (keep it short and synthetic)")
    p_chat.add_argument("--model", default="hy4.1-flash", help="model id (default: hy4.1-flash, the live catalog default model)")
    p_chat.add_argument("--system", default="", help="optional short system prompt (avoid large/agent-like system text)")
    p_chat.add_argument("--max-tokens", type=int, default=1024, help="max output tokens, 16-32768 (default: 1024)")
    p_chat.add_argument("--temperature", type=float, default=0, help="sampling temperature, 0-2 (default: 0)")
    p_chat.add_argument("--timeout", type=float, default=60, help="request timeout in seconds (default: 60)")
    p_chat.add_argument("--no-stream", action="store_true", help="aggregate the SSE stream and print JSON summary")
    p_chat.add_argument("--show-reasoning", action="store_true", help="include/surface reasoning_content")
    p_chat.add_argument("--repo", default=None, help="override CNB_REPO_SLUG (org/repo)")
    p_chat.set_defaults(func=run_chat)

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    sys.exit(args.func(args))


if __name__ == "__main__":
    main()
```

