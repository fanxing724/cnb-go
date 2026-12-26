# cnb-go

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![CNB](https://img.shields.io/badge/Platform-CNB%20%E4%BA%91%E5%8E%9F%E7%94%9F%E5%B7%A5%E4%BD%9C%E5%8C%BA-4cc9f0)](https://cnb.cool)
[![Runtime: Node.js](https://img.shields.io/badge/Runtime-Node.js%2022%2B-339933)](https://nodejs.org/)

> **CNB 云原生工作区内网模型网关项目**：把只能在 CNB 工作区内网访问的官方 AI 端点，转换为易于接入和测试的兼容 API，并提供产品级 WebUI 预览台、内网测试方案与 AI 上手 Skill。

**仓库地址**：https://cnb.cool/rice-King/cnb-go

---

## 项目背景

CNB 为每个认证组织提供免费 AI Credits，但官方模型端点 `https://api.cnb.cool/<org>/<repo>/-/ai/chat/completions` **仅在工作区内网可达**，且依赖平台临时签发的流水线 `CNB_TOKEN`；工作区还可能被平台回收、子域名每次重启都会变化。

`cnb-go` 的目标是在工作区内部署一个稳定、零外部依赖的网关，让任意 OpenAI 兼容客户端都能调用 CNB 内网模型，同时严格保证：

- 仅访问 CNB 内网端点 `api.cnb.cool`，**不代理、不转发、不访问任何外网**；
- 不保存长期 Token，不写出明文凭据，不逆向网页/前端接口、不规避平台配额；
- 全程可测试、可审计、可回滚。

---

## 当前仓库内容

| 路径 | 说明 |
|---|---|
| `webui/` | **WebUI 预览台 + OpenAI 兼容网关**（零依赖 Node.js 22+ 实现）：零外链资源、实时/静态模型目录可切换、模型管理、流式对话、模型探测、`/v1/models` 与 `/v1/chat/completions`、用量统计与状态监控 |
| `.cnb.yml` | CNB 工作区启动配置，打开工作区自动拉起 WebUI 服务 |
| `docs/intranet-test-plan.md` | **完整内网测试方案**：目标与范围、额度与配额、合规约束、环境隔离、用例、执行与回滚、监控审计、测试报告 |
| `.codebuddy/skills/cnb-go/` | **AI Skill**：让 AI 快速理解项目原理、部署服务、在本地接入 CNB 模型做测试（含零依赖测试脚本 `scripts/cnb_client.py`） |
| `LICENSE` | MIT 开源协议 |

> 说明：Go 版核心网关尚未实现；当前可运行的是 WebUI 预览层（Node.js 内置模块），已提供 OpenAI 兼容的 `/v1/models`、`/v1/chat/completions`（流式/非流式聚合）与 `/api/usage`，后续 Go 实现可直接复用 `webui/public/` 前端资源，接口契约见内网测试方案与 Skill 参考文档。

---

## 快速开始（CNB 工作区）

在 CNB 云工作区中，平台自动注入 `CNB_TOKEN`、`CNB_REPO_SLUG` 等变量，无需手动配置密钥。

### 1. 启动 WebUI 预览台

```bash
bash webui/start.sh      # 启动并做健康检查
curl -s http://127.0.0.1:8080/health
bash webui/stop.sh       # 停止服务
```

启动脚本会输出预览地址：`https://<workspace-subdomain>-8080.cnb.run/`（由 CNB 工作区端口代理提供，不自建公网隧道）。日志与 PID 位于 `/workspace/.webui/`（已忽略）。

### 2. OpenAI 兼容接入

启动后可将任意 OpenAI 兼容客户端的 Base URL 指向 `https://<workspace-subdomain>-8080.cnb.run/v1`（或本机 `http://127.0.0.1:8080/v1`）。若设置了 `WEBUI_KEY`，请求需携带 `Authorization: Bearer <WEBUI_KEY>`（同时兼容 `x-api-key` 与 `X-WebUI-Key`）。

- `GET /v1/models`：返回 OpenAI `list`，附 `name/description/capabilities/context_length/max_output_tokens/credits/aliases/is_default` 扩展字段。
- `POST /v1/chat/completions`：`stream: true` 时逐行清洗并透传 SSE；`stream` 缺省或 `false` 时自动强制上游流式并聚合为完整 `chat.completion`（保留 `content`、`reasoning_content`、`tool_calls`、`usage`、`finish_reason`）。
- 仅允许当前目录中的模型 ID（支持 `aliases` 解析）；工具调用、多模态等请求字段原样转发上游。
- 同一进程内鉴权失败超过阈值（默认 10 次/60 秒）返回 429 与 `Retry-After`；未设置 `WEBUI_KEY` 时接口免鉴权，公网预览请务必设置。

```bash
curl -sS http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer ${WEBUI_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"model":"hy4.1-flash","messages":[{"role":"user","content":"只回复：OK"}],"stream":false,"max_tokens":256}'
```

### 3. 本地接入 CNB 模型做测试

```bash
# 环境检查（仅显示 Token 是否存在，不打印明文）
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py check-env

# 探测模型可用性（每模型一次最小请求，首 token 后立即中断）
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py probe --models hy4.1-flash

# 最小对话测试
python3 .codebuddy/skills/cnb-go/scripts/cnb_client.py chat \
  --model hy4.1-flash --prompt "只回复：OK" --max-tokens 1024
```

也可直接用 curl：

```bash
curl -sS -N --max-time 30 -X POST \
  "https://api.cnb.cool/${CNB_REPO_SLUG}/-/ai/chat/completions" \
  -H "Authorization: Bearer ${CNB_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"model":"hy4.1-flash","messages":[{"role":"user","content":"只回复：OK"}],"stream":true,"max_tokens":1024}'
```

---

## WebUI 能力

- **模型列表与管理**：展示模型名称、ID、提供方、描述、上下文/最大输出/计费/别名、能力标签、调用协议、探测状态、最近响应与上游实际路由模型；支持关键词搜索、能力/状态筛选、空状态与加载骨架屏。
- **模型探测**：`POST /api/models/probe` 对每个模型发送一次最小请求（`max_tokens=16`，首 token 后立即中断），返回可用性、HTTP 状态、耗时与上游实际路由模型；支持全部探测、单模型探测与停止探测，带速率限制与额度提示。
- **OpenAI 兼容 API**：`GET /v1/models`、`POST /v1/chat/completions`（流式清洗、非流式聚合、`tool_calls`/`reasoning_content`/`usage`）、Bearer/`x-api-key` 鉴权与失败限流、`GET /api/usage` 内存用量统计（按进程 boot 统计请求/错误/tokens/模型）。
- **对话体验**：流式输出、思考过程折叠展示、Markdown/代码块、停止生成、重试/重新生成、多会话本地保存、参数配置抽屉。
- **布局与适配**：左侧导航与历史对话搜索、顶部状态与模型切换、主内容区、右侧参数抽屉，兼容桌面端与移动端。
- **内网与合规**：仅允许访问 `api.cnb.cool`；严格 CSP、无外链资源；服务端注入 Token，不下发浏览器、不写日志；结构化脱敏日志。

### 模型目录来源

`WEBUI_MODEL_SOURCE` 控制模型列表来源，聊天流量始终只走官方 `/-/ai/chat/completions`：

| 模式 | 行为 |
|---|---|
| `hybrid`（默认） | 启动及缓存过期时读取平台下发的 `GET /<org>/<repo>/-/ai-ide/v3/config` 实时目录与模型元数据，失败自动回退静态目录 |
| `config` | 仅使用实时目录；拉取失败且无历史快照时 `/api/models` 返回 502 |
| `static` | 不访问 `v3/config`，仅使用 `WEBUI_MODELS` / `WEBUI_MODEL_CATALOG` / 内置目录（严格合规模式） |

- 实时目录来自 CodeBuddy CLI 使用的内部配置接口，需要匹配的 CLI `User-Agent`；该接口不属于官方文档化的 `/ai` 端点，若需严格遵守“不调用非官方接口”约束请设置 `WEBUI_MODEL_SOURCE=static`。
- 实时目录默认缓存 5 分钟（`WEBUI_MODEL_CACHE_TTL_MS` 可调），刷新按钮会调用 `/api/models?refresh=1` 强制刷新；实时模式失败时保留上次快照或回退静态目录。

### 环境变量

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `CNB_TOKEN` | 是 | 平台注入 | CNB 工作区临时凭证（不打印、不落盘） |
| `CNB_REPO_SLUG` | 是 | 平台注入 | 仓库 `org/repo` |
| `WEBUI_PORT` | 否 | `8080` | 监听端口 |
| `WEBUI_HOST` | 否 | `0.0.0.0` | 监听地址（CNB 端口代理需要） |
| `WEBUI_KEY` | 否 | 空 | 可选访问密钥；设置后 WebUI/探测需 `X-WebUI-Key`，OpenAI 接口接受 `Authorization: Bearer` 或 `x-api-key` |
| `WEBUI_AUTH_FAIL_MAX` | 否 | `10` | 鉴权失败次数阈值（窗口内超出返回 429） |
| `WEBUI_AUTH_FAIL_WINDOW_MS` | 否 | `60000` | 鉴权失败滑动窗口（毫秒，5000–3600000） |
| `WEBUI_MODEL_SOURCE` | 否 | `hybrid` | 模型目录来源：`static` / `config` / `hybrid` |
| `WEBUI_MODEL_CACHE_TTL_MS` | 否 | `300000` | 实时模型目录缓存与失败重试间隔（毫秒，30000–3600000） |
| `WEBUI_MODELS` | 否 | `hy4std,hy4.1-flash,hy4.1-flash-paid,deepseek-v4.1-flash,glm-5.3-flash,glm-5.3-flashx,mimo-v2.6-pro` | 静态目录模型列表（`static`、回退或无自定义目录时生效） |
| `WEBUI_MODEL_CATALOG` | 否 | 内置目录 | JSON 数组，自定义模型元数据（`id/name/description/capabilities/maxInputTokens/credits/aliases` 等） |
| `WEBUI_MODEL` | 否 | `hy4.1-flash` | 默认模型；未设置时优先使用实时目录的 `isDefault` 模型 |
| `WEBUI_DEFAULT_MAX_TOKENS` | 否 | `4096` | 默认最大输出 tokens |

---

## 文档与 Skill

- **单文件 AI Skill（推荐直接获取）**：[`cnb-go.md`](./cnb-go.md) —— 自包含单文件，含项目原理、部署流程、本地接入 CNB 模型测试、协议/合规参考与完整零依赖测试脚本，可直接下载或喂给 AI。
- **内网测试方案**：[`docs/intranet-test-plan.md`](./docs/intranet-test-plan.md)
- **标准 Skill 目录**：[`.codebuddy/skills/cnb-go/SKILL.md`](./.codebuddy/skills/cnb-go/SKILL.md)（供 CodeBuddy 自动加载，含拆分的 `references/` 与可执行 `scripts/cnb_client.py`）
  - 协议参考：[`references/api-protocol.md`](./.codebuddy/skills/cnb-go/references/api-protocol.md)
  - 部署参考：[`references/deployment.md`](./.codebuddy/skills/cnb-go/references/deployment.md)
  - 内网测试参考：[`references/intranet-testing.md`](./.codebuddy/skills/cnb-go/references/intranet-testing.md)
  - 零依赖测试脚本：[`scripts/cnb_client.py`](./.codebuddy/skills/cnb-go/scripts/cnb_client.py)
- **零依赖服务端测试**：`webui/openai.test.mjs`、`webui/server.test.mjs`，运行 `node --test webui/openai.test.mjs webui/server.test.mjs`（不触发真实模型请求）

---

## 合规与安全

- 聊天与探测仅使用 CNB 工作区 AI 端点 `/-/ai/chat/completions` 与平台签发的流水线 `CNB_TOKEN`；
- 模型目录默认 `hybrid` 模式会读取同域内部配置端点 `/-/ai-ide/v3/config`（非聊天流量，需匹配 CodeBuddy CLI UA）；严格合规可设 `WEBUI_MODEL_SOURCE=static` 关闭；不绕过配额、不代理外网；
- 严禁代理/转发到外网、抓取前端会话、匿名抓取、多账号轮换规避配额、压力测试；
- 测试数据仅使用合成短文本，不上传真实业务或个人数据；
- 任何 Token、密钥均不入库、不打印、不写入日志与报告；
- 遵循 CNB 平台服务条款与 AI 使用规范，遵守下方开源协议。

## 开源协议

本项目采用 [MIT License](./LICENSE) 开源。
