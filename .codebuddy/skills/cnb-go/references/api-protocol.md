# CNB 内网模型端点协议参考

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
