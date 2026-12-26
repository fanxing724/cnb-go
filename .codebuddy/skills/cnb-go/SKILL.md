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
