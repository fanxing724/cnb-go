// cnb-go WebUI preview server.
// Zero external dependencies. All model traffic goes ONLY to the CNB
// in-network AI endpoint (https://api.cnb.cool/<repo>/-/ai/chat/completions).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const ALLOWED_UPSTREAM_HOST = 'api.cnb.cool';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGES = 64;
const MAX_MESSAGE_CHARS = 120_000;

// Model probing: one minimal request per model, early-aborted after the first
// token so the quota cost stays as small as possible.
const PROBE_BODY_MAX = 8 * 1024;
const PROBE_MAX_IDS = 8;
const PROBE_TIMEOUT_MS = 20_000;
const PROBE_MAX_TOKENS = 16;
const PROBE_MIN_GAP_MS = 1200;
const PROBE_MAX_PER_MINUTE = 12;

const DEFAULT_MODEL_IDS = ['deepseek-v4.1-flash', 'glm-5.3-flash', 'kimi-k3', 'hy4-flash'];

const MODEL_PRESETS = {
  'deepseek-v4.1-flash': {
    name: 'DeepSeek V4.1 Flash',
    description: '通用对话与代码生成，作为默认推荐模型。',
    capabilities: ['对话', '流式', '思考', '代码'],
    recommended: true,
    badge: '推荐',
  },
  'glm-5.3-flash': {
    name: 'GLM 5.3 Flash',
    description: '中文理解与内容创作，适合问答、总结与润色。',
    capabilities: ['对话', '流式', '思考', '中文'],
  },
  'kimi-k3': {
    name: 'Kimi K3',
    description: '长文本阅读与知识分析，适合文档总结与问答。',
    capabilities: ['对话', '流式', '思考', '长上下文'],
  },
  'hy4-flash': {
    name: 'HY4 Flash',
    description: '当前工作区实测路由模型，响应迅速并支持思考过程展示。',
    capabilities: ['对话', '流式', '思考', '中文'],
    badge: '实测路由',
  },
};

const parseList = (raw, fallback) => {
  const items = (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const source = items.length ? items : fallback;
  return [...new Set(source)].slice(0, 20);
};

const normalizeModel = (item) => {
  const id = String(item.id || '').trim();
  return {
    id,
    name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : id,
    provider: typeof item.provider === 'string' && item.provider.trim() ? item.provider.trim().slice(0, 40) : 'CNB 内网',
    description: typeof item.description === 'string' ? item.description.slice(0, 240) : 'CNB 内网可用模型。',
    capabilities: Array.isArray(item.capabilities)
      ? item.capabilities.map((c) => String(c).trim()).filter(Boolean).slice(0, 8)
      : ['对话', '流式'],
    recommended: Boolean(item.recommended),
    badge: typeof item.badge === 'string' ? item.badge.slice(0, 16) : '',
    protocol: 'OpenAI 兼容',
    stream: true,
    status: 'unknown',
  };
};

function buildModelCatalog() {
  let entries = [];
  if (process.env.WEBUI_MODEL_CATALOG) {
    try {
      const parsed = JSON.parse(process.env.WEBUI_MODEL_CATALOG);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const id = typeof item === 'string' ? item : item?.id;
          if (typeof id !== 'string' || !id.trim()) continue;
          const key = id.trim();
          const preset = MODEL_PRESETS[key] || {};
          entries.push(normalizeModel({ ...preset, ...(typeof item === 'object' ? item : {}), id: key }));
        }
      }
    } catch {
      console.error('[webui] WEBUI_MODEL_CATALOG is not valid JSON; falling back to defaults.');
    }
  }
  if (!entries.length) {
    const ids = parseList(process.env.WEBUI_MODELS, DEFAULT_MODEL_IDS);
    entries = ids.map((id) => normalizeModel({ ...(MODEL_PRESETS[id] || {}), id }));
  }
  const seen = new Set();
  entries = entries.filter((m) => {
    if (!m.id || seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
  if (!entries.length) {
    entries = DEFAULT_MODEL_IDS.map((id) => normalizeModel({ ...(MODEL_PRESETS[id] || {}), id }));
  }
  return entries;
}

const positiveInt = (raw, fallback, min, max) => {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

const config = {
  host: process.env.WEBUI_HOST || '0.0.0.0',
  port: positiveInt(process.env.WEBUI_PORT || 8080, 8080, 1, 65535),
  repo: process.env.CNB_REPO_SLUG || '',
  token: process.env.CNB_TOKEN || '',
  accessKey: process.env.WEBUI_KEY || '',
  defaultModel: process.env.WEBUI_MODEL || 'deepseek-v4.1-flash',
  defaultMaxTokens: positiveInt(process.env.WEBUI_DEFAULT_MAX_TOKENS || 4096, 4096, 64, 32768),
  connectTimeoutMs: positiveInt(process.env.WEBUI_CONNECT_TIMEOUT_MS || 30_000, 30_000, 1000, 120_000),
  idleTimeoutMs: positiveInt(process.env.WEBUI_IDLE_TIMEOUT_MS || 180_000, 180_000, 1000, 600_000),
};

const modelCatalog = buildModelCatalog();
config.models = modelCatalog.map((m) => m.id);
if (!config.models.includes(config.defaultModel)) {
  config.defaultModel = config.models[0] || config.defaultModel;
}

// Runtime probe results (in-memory, reset when the workspace restarts).
const probeState = new Map();
const probeTimestamps = [];
let lastProbeAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function probeRateLimitOk() {
  const now = Date.now();
  while (probeTimestamps.length && now - probeTimestamps[0] > 60_000) probeTimestamps.shift();
  return probeTimestamps.length < PROBE_MAX_PER_MINUTE;
}

function catalogWithProbes() {
  return modelCatalog.map((model) => {
    const probe = probeState.get(model.id) || null;
    return {
      ...model,
      status: probe ? (probe.ok ? 'available' : 'unavailable') : 'unknown',
      probe,
    };
  });
}

if (!config.repo) {
  console.error('[webui] CNB_REPO_SLUG is required (injected by the CNB workspace).');
  process.exit(1);
}
if (!config.token) {
  console.error('[webui] CNB_TOKEN is required (injected by the CNB workspace).');
  process.exit(1);
}

const upstreamUrl = `https://${ALLOWED_UPSTREAM_HOST}/${config.repo}/-/ai/chat/completions`;
{
  const parsed = new URL(upstreamUrl);
  if (parsed.protocol !== 'https:' || parsed.hostname !== ALLOWED_UPSTREAM_HOST) {
    console.error('[webui] refusing to start: upstream is outside the CNB intranet allowlist.');
    process.exit(1);
  }
}
if (!config.models.includes(config.defaultModel)) {
  config.defaultModel = config.models[0] || config.defaultModel;
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

function log(level, event, fields = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === 'error') console.error(line);
  else console.log(line);
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function securityHeaders(res) {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
}

function checkAccess(req) {
  if (!config.accessKey) return true;
  const provided = String(req.headers['x-webui-key'] || '');
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(config.accessKey, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('请求体过大');
        err.code = 413;
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', fail);
    req.on('close', () => {
      if (!req.complete) fail(Object.assign(new Error('client aborted'), { code: 'ABORTED' }));
    });
  });
}

function validateChatRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: '请求体必须为 JSON 对象' };
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { error: 'messages 不能为空' };
  }
  if (body.messages.length > MAX_MESSAGES) {
    return { error: `messages 最多 ${MAX_MESSAGES} 条` };
  }
  const messages = [];
  let totalChars = 0;
  for (const m of body.messages) {
    if (!m || typeof m !== 'object') return { error: '消息格式不正确' };
    if (!['system', 'user', 'assistant'].includes(m.role)) {
      return { error: '仅支持 system / user / assistant 角色' };
    }
    if (typeof m.content !== 'string' || !m.content.trim()) {
      return { error: '消息内容不能为空' };
    }
    totalChars += m.content.length;
    if (totalChars > MAX_MESSAGE_CHARS) return { error: '对话内容过长，请新建对话' };
    messages.push({ role: m.role, content: m.content });
  }
  if (!messages.some((m) => m.role === 'user')) {
    return { error: '至少需要一条用户消息' };
  }
  const model = typeof body.model === 'string' ? body.model.trim() : config.defaultModel;
  if (!config.models.includes(model)) {
    return { error: '不支持的模型' };
  }
  const maxTokens = positiveInt(body.max_tokens, config.defaultMaxTokens, 16, 32768);
  const rawTemp = Number(body.temperature);
  const temperature = Number.isFinite(rawTemp) ? Math.min(2, Math.max(0, rawTemp)) : 0.7;
  return { value: { messages, model, maxTokens, temperature } };
}

function extractUpstreamError(status, text) {
  let detail = '';
  try {
    const parsed = JSON.parse(text);
    detail = String(parsed?.error?.message || parsed?.message || '').slice(0, 240);
  } catch {
    detail = '';
  }
  detail = detail.replace(/Bearer\s+\S+/gi, 'Bearer ***');
  if (status === 402) return 'CNB 额度不足或配额受限';
  if (status === 401 || status === 403) return '上游鉴权失败，请检查工作区 CNB_TOKEN 是否有效';
  if (status === 429) return '请求过于频繁或额度受限，请稍后再试';
  if (detail) return `模型服务返回错误（HTTP ${status}）：${detail}`;
  return `模型服务暂时不可用（HTTP ${status}）`;
}

async function handleChat(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: { message: 'method not allowed' } });
  }
  if (!checkAccess(req)) {
    return sendJson(res, 401, { error: { message: '需要访问密钥', type: 'auth_error' } });
  }

  let raw;
  try {
    raw = await readBody(req, MAX_BODY_BYTES);
  } catch (e) {
    if (e.code === 413) return sendJson(res, 413, { error: { message: '请求体过大' } });
    if (e.code === 'ABORTED') return;
    return sendJson(res, 400, { error: { message: '读取请求失败' } });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return sendJson(res, 400, { error: { message: '请求体不是合法 JSON' } });
  }
  const checked = validateChatRequest(parsed);
  if (checked.error) return sendJson(res, 400, { error: { message: checked.error } });
  const { messages, model, maxTokens, temperature } = checked.value;

  const reqId = crypto.randomBytes(6).toString('hex');
  const started = Date.now();
  const ac = new AbortController();
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      ac.abort();
    }
  });

  // Upstream contract: CNB in-network AI endpoint always streams SSE.
  const upstreamPayload = {
    model,
    messages,
    stream: true,
    max_tokens: maxTokens,
    temperature,
  };

  let upstreamRes;
  let connectTimer = setTimeout(() => ac.abort(), config.connectTimeoutMs);
  try {
    upstreamRes = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(upstreamPayload),
      redirect: 'error',
      signal: ac.signal,
    });
  } catch (e) {
    clearTimeout(connectTimer);
    if (clientGone) return;
    const timedOut = ac.signal.aborted;
    log('warn', 'upstream_connect_failed', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      reason: timedOut ? 'timeout' : String(e?.name || 'fetch_error'),
      ms: Date.now() - started,
    });
    return sendJson(res, timedOut ? 504 : 502, {
      error: { message: timedOut ? '模型服务连接超时' : '无法连接 CNB 内网模型服务' },
    });
  }
  clearTimeout(connectTimer);

  if (!upstreamRes.ok) {
    let text = '';
    try {
      text = (await upstreamRes.text()).slice(0, 4096);
    } catch {
      text = '';
    }
    if (clientGone) return;
    const message = extractUpstreamError(upstreamRes.status, text);
    log('warn', 'upstream_http_error', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      status: upstreamRes.status,
      ms: Date.now() - started,
    });
    return sendJson(res, upstreamRes.status >= 500 ? 502 : upstreamRes.status, {
      error: { message },
    });
  }
  if (!upstreamRes.body) {
    return sendJson(res, 502, { error: { message: '模型服务未返回响应流' } });
  }

  securityHeaders(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const sendEvent = (obj) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let finishReason = null;
  let actualModel = model;
  let modelSent = false;
  let contentChars = 0;
  let reasoningChars = 0;
  let streamError = null;
  let idleTimer = null;

  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(), config.idleTimeoutMs);
  };

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof json.model === 'string' && json.model && json.model !== 'unknown' && !modelSent) {
      actualModel = json.model;
      modelSent = true;
      sendEvent({ type: 'model', model: actualModel });
    }
    if (json.usage && typeof json.usage === 'object') usage = json.usage;
    const choice = json.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoningChars += delta.reasoning_content.length;
      sendEvent({ type: 'reasoning', delta: delta.reasoning_content });
    }
    if (typeof delta.content === 'string' && delta.content) {
      contentChars += delta.content.length;
      sendEvent({ type: 'content', delta: delta.content });
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  try {
    bumpIdle();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bumpIdle();
      if (clientGone) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    }
    if (!clientGone) {
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer);
      sendEvent({
        type: 'done',
        finish_reason: finishReason,
        model: actualModel,
        usage,
      });
    }
  } catch (e) {
    if (!clientGone) {
      streamError = ac.signal.aborted ? 'stream_idle_timeout' : 'stream_interrupted';
      log('warn', 'upstream_stream_failed', {
        req_id: reqId,
        upstream_host: ALLOWED_UPSTREAM_HOST,
        reason: streamError,
        ms: Date.now() - started,
      });
      sendEvent({ type: 'error', message: streamError === 'stream_idle_timeout' ? '模型响应超时' : '模型响应流中断' });
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
    if (!res.writableEnded && !res.destroyed) res.end();
    log('info', 'chat_done', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      status: streamError ? 'error' : 'ok',
      client_gone: clientGone,
      model: actualModel,
      content_chars: contentChars,
      reasoning_chars: reasoningChars,
      prompt_tokens: usage?.prompt_tokens ?? null,
      completion_tokens: usage?.completion_tokens ?? null,
      ms: Date.now() - started,
    });
  }
}

// Probe a single model with one minimal request. The stream is aborted right
// after the first token so we learn availability + routed model with minimal cost.
async function probeModel(id) {
  const started = Date.now();
  const result = {
    id,
    ok: false,
    status: null,
    latency_ms: 0,
    actual_model: null,
    error: null,
    checked_at: new Date().toISOString(),
  };
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, PROBE_TIMEOUT_MS);
  let reader = null;
  let sawDelta = false;

  try {
    const res = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: id,
        messages: [{ role: 'user', content: 'ping' }],
        stream: true,
        max_tokens: PROBE_MAX_TOKENS,
        temperature: 0,
      }),
      redirect: 'error',
      signal: ac.signal,
    });
    result.status = res.status;

    if (!res.ok) {
      let text = '';
      try {
        text = (await res.text()).slice(0, 2000);
      } catch {
        text = '';
      }
      result.error = extractUpstreamError(res.status, text);
    } else if (!res.body) {
      result.error = '模型服务未返回响应流';
    } else {
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let json;
          try {
            json = JSON.parse(data);
          } catch {
            continue;
          }
          if (typeof json.model === 'string' && json.model && json.model !== 'unknown') {
            result.actual_model = json.model;
          }
          const choice = json.choices?.[0];
          const delta = choice?.delta || {};
          if (delta.content || delta.reasoning_content) sawDelta = true;
          if (choice?.finish_reason) sawDelta = true;
        }
        if (result.actual_model && sawDelta) break;
      }
      if (result.actual_model || sawDelta) {
        result.ok = true;
      } else {
        result.error = '未收到模型响应内容';
      }
    }
  } catch {
    if (result.actual_model || sawDelta) {
      result.ok = true; // aborted on purpose after the first token
    } else if (timedOut) {
      result.error = '探测超时';
    } else if (ac.signal.aborted) {
      result.error = '探测已取消';
    } else {
      result.error = '无法连接 CNB 内网模型服务';
    }
  } finally {
    clearTimeout(timer);
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
    }
    if (!ac.signal.aborted) ac.abort();
    result.latency_ms = Date.now() - started;
  }
  return result;
}

async function handleProbe(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: { message: 'method not allowed' } });
  }
  if (!checkAccess(req)) {
    return sendJson(res, 401, { error: { message: '需要访问密钥', type: 'auth_error' } });
  }

  let raw = '';
  try {
    raw = await readBody(req, PROBE_BODY_MAX);
  } catch (e) {
    if (e.code === 413) return sendJson(res, 413, { error: { message: '请求体过大' } });
    if (e.code === 'ABORTED') return undefined;
    return sendJson(res, 400, { error: { message: '读取请求失败' } });
  }

  let parsed = {};
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { error: { message: '请求体不是合法 JSON' } });
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return sendJson(res, 400, { error: { message: '请求体必须为 JSON 对象' } });
  }

  let ids;
  if (Array.isArray(parsed.ids)) {
    ids = parsed.ids.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
  } else if (typeof parsed.id === 'string' && parsed.id.trim()) {
    ids = [parsed.id.trim()];
  } else {
    ids = [...config.models];
  }
  ids = [...new Set(ids)];
  if (!ids.length) return sendJson(res, 400, { error: { message: '没有可探测的模型' } });
  if (ids.length > PROBE_MAX_IDS) {
    return sendJson(res, 400, { error: { message: `单次最多探测 ${PROBE_MAX_IDS} 个模型` } });
  }
  const invalid = ids.filter((id) => !config.models.includes(id));
  if (invalid.length) {
    return sendJson(res, 400, { error: { message: `不支持的模型：${invalid.join(', ')}` } });
  }
  if (!probeRateLimitOk()) {
    res.setHeader('Retry-After', '30');
    return sendJson(res, 429, { error: { message: '探测过于频繁，请稍后再试' } });
  }

  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) clientGone = true;
  });

  const results = [];
  for (const id of ids) {
    if (clientGone) break;
    const wait = PROBE_MIN_GAP_MS - (Date.now() - lastProbeAt);
    if (wait > 0) await sleep(wait);
    if (clientGone) break;
    lastProbeAt = Date.now();
    probeTimestamps.push(lastProbeAt);
    const probe = await probeModel(id);
    probeState.set(id, probe);
    results.push(probe);
    log('info', 'model_probe', {
      model: id,
      ok: probe.ok,
      status: probe.status,
      latency_ms: probe.latency_ms,
      actual_model: probe.actual_model,
      upstream_host: ALLOWED_UPSTREAM_HOST,
    });
  }

  if (clientGone) return undefined;
  return sendJson(res, 200, {
    object: 'list',
    data: results,
    probed_at: new Date().toISOString(),
    quota_note: `每个模型仅发送一次最小请求（最多 ${PROBE_MAX_TOKENS} tokens），首 token 后立即中断`,
  });
}

function serveStatic(req, res, pathname) {
  const entry = STATIC[pathname];
  if (!entry) return sendJson(res, 404, { error: { message: 'not found' } });
  const [file, type] = entry;
  fs.readFile(path.join(PUBLIC_DIR, file), (err, data) => {
    if (err) {
      log('error', 'static_read_failed', { file });
      return sendJson(res, 500, { error: { message: 'internal error' } });
    }
    securityHeaders(res);
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'Content-Length': data.length,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  } catch {
    return sendJson(res, 400, { error: { message: 'bad request' } });
  }

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
    return sendJson(res, 200, {
      status: 'ok',
      uptime_sec: Math.round(process.uptime()),
      upstream_host: ALLOWED_UPSTREAM_HOST,
    });
  }

  if (req.method === 'GET' && pathname === '/api/models') {
    return sendJson(res, 200, {
      object: 'list',
      data: catalogWithProbes(),
      upstream: {
        host: ALLOWED_UPSTREAM_HOST,
        network: 'CNB 内网',
      },
      probe: {
        supported: true,
        max_tokens: PROBE_MAX_TOKENS,
        max_ids: PROBE_MAX_IDS,
        max_per_minute: PROBE_MAX_PER_MINUTE,
      },
      checked_at: new Date().toISOString(),
    });
  }

  if (pathname === '/api/models/probe') {
    handleProbe(req, res).catch((e) => {
      log('error', 'probe_handler_crash', { err: String(e).slice(0, 200) });
      if (!res.headersSent) sendJson(res, 500, { error: { message: '服务内部错误' } });
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
      app: 'cnb-go',
      title: 'cnb-go 预览台',
      models: config.models,
      modelCatalog,
      defaultModel: config.defaultModel,
      defaults: {
        maxTokens: config.defaultMaxTokens,
        temperature: 0.7,
      },
      authRequired: Boolean(config.accessKey),
      upstream: {
        host: ALLOWED_UPSTREAM_HOST,
        network: 'CNB 内网',
      },
    });
  }

  if (pathname === '/api/chat') {
    handleChat(req, res).catch((e) => {
      log('error', 'handler_crash', { err: String(e).slice(0, 200) });
      if (!res.headersSent) sendJson(res, 500, { error: { message: '服务内部错误' } });
      else if (!res.writableEnded) res.end();
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res, pathname);
  }

  return sendJson(res, 405, { error: { message: 'method not allowed' } });
});

server.listen(config.port, config.host, () => {
  log('info', 'listening', {
    host: config.host,
    port: config.port,
    upstream_host: ALLOWED_UPSTREAM_HOST,
    models: config.models,
    access_key_enabled: Boolean(config.accessKey),
  });
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log('info', 'shutdown', { signal: sig });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
