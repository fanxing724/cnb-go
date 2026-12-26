# cnb-go 部署参考（CNB 工作区）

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
