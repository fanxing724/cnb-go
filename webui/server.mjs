// cnb-go WebUI preview server.
// Zero external dependencies. All model traffic goes ONLY to the CNB
// in-network AI endpoint (https://api.cnb.cool/<repo>/-/ai/chat/completions).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildUpstreamChatPayload,
  createChatCompletionAggregator,
  createSseLineNormalizer,
  openAIError,
  validateOpenAIChatRequest,
} from './openai.mjs';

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

// Model catalog source: static (never call config endpoint), config (live only),
// hybrid (live with static fallback; default). Chat traffic always stays on the
// official /-/ai/chat/completions endpoint.
const MODEL_SOURCE_MODES = new Set(['static', 'config', 'hybrid']);
const CNB_MODEL_CONFIG_PATH = '/-/ai-ide/v3/config';
const CNB_MODEL_CONFIG_TIMEOUT_MS = 15_000;
const CNB_CLI_USER_AGENT = 'CLI/2.164.0 CodeBuddy/2.164.0';
const DEFAULT_MODEL_CACHE_TTL_MS = 5 * 60_000;

const DEFAULT_MODEL_IDS = [
  'hy4std',
  'hy4.1-flash',
  'hy4.1-flash-paid',
  'deepseek-v4.1-flash',
  'glm-5.3-flash',
  'glm-5.3-flashx',
  'mimo-v2.6-pro',
];

const MODEL_PRESETS = {
  hy4std: {
    name: 'Hy4',
    provider: 'Tencent',
    description: 'Tencent · 最新旗舰模型，擅长智能体任务与多模态理解，最大输入 960K',
    capabilities: ['对话', '流式', '思考', '图像理解', '工具调用'],
    aliases: ['hy4free'],
    credits: 'x0.29 credits',
    maxInputTokens: 960000,
    maxOutputTokens: 64000,
    reasoningEfforts: ['high'],
    canDisableThinking: false,
  },
  'hy4.1-flash': {
    name: 'Hy4.1 flash',
    provider: 'CNB 内网',
    description: '更轻量、更高效的日常主力模型。适合日常办公等高频、规模化场景',
    capabilities: ['对话', '流式', '思考', '图像理解', '工具调用'],
    recommended: true,
    isDefault: true,
    credits: 'x0.00 credits',
    maxInputTokens: 960000,
    maxOutputTokens: 64000,
    contextWindow: { defaultLength: 300000, supportedLengths: [300000, 600000, 960000] },
    reasoningEfforts: ['high'],
    canDisableThinking: false,
  },
  'hy4.1-flash-paid': {
    name: 'Hy4.1 flash',
    provider: 'CNB 内网',
    description: '更轻量、更高效的日常主力模型。适合日常办公等高频、规模化场景',
    capabilities: ['对话', '流式', '思考', '图像理解', '工具调用'],
    isDefault: true,
    credits: 'x0.03 credits',
    maxInputTokens: 960000,
    maxOutputTokens: 64000,
    contextWindow: { defaultLength: 300000, supportedLengths: [300000, 600000, 960000] },
    reasoningEfforts: ['high'],
    canDisableThinking: false,
  },
  'deepseek-v4.1-flash': {
    name: 'DeepSeek-V4.1-Flash',
    provider: 'CNB 内网',
    description: '已更新至 V4.1-Flash-1214最新版，支持 1M 上下文窗口，原生多模态',
    capabilities: ['对话', '流式', '思考', '图像理解', '工具调用'],
    credits: 'x0.11 credits',
    maxInputTokens: 1000000,
    maxOutputTokens: 128000,
    reasoningEfforts: ['low', 'high', 'max'],
    canDisableThinking: true,
  },
  'glm-5.3-flash': {
    name: 'GLM-5.3-Flash',
    provider: 'Z.ai',
    description: 'Z.ai · 原生多模态模型，擅长视觉理解与专业任务',
    capabilities: ['对话', '流式', '思考', '图像理解', '工具调用'],
    credits: 'x0.08 credits',
    maxInputTokens: 1000000,
    maxOutputTokens: 131072,
    reasoningEfforts: ['low', 'high', 'max'],
    canDisableThinking: false,
  },
  'glm-5.3-flashx': {
    name: 'GLM-5.3-FlashX',
    provider: 'Z.ai',
    description: 'Z.ai · 原生多模态模型，擅长视觉理解与专业任务（推理加速版）',
    capabilities: ['对话', '流式', '思考', '图像理解', '工具调用'],
    credits: 'x0.19 credits',
    maxInputTokens: 1000000,
    maxOutputTokens: 131072,
    reasoningEfforts: ['low', 'high', 'max'],
    canDisableThinking: false,
  },
  'mimo-v2.6-pro': {
    name: 'Xiaomi MiMo-V2.6-Pro',
    provider: 'Xiaomi',
    description: 'Xiaomi · 旗舰推理模型，面向专业、复杂长程工作流，兼顾高阶科研与网络安全',
    capabilities: ['对话', '流式', '思考', '图像理解', '工具调用'],
    credits: 'x0.13 credits',
    maxInputTokens: 1000000,
    maxOutputTokens: 128000,
    reasoningEfforts: ['high'],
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

const cleanText = (value, maxLen) => (typeof value === 'string' ? value.trim().slice(0, maxLen) : '');

const cleanStringList = (value, maxItems, maxLen) => {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, maxLen);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
};

const cleanPositiveInt = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

const cleanContextWindow = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const defaultLength = cleanPositiveInt(value.defaultLength);
  const supportedLengths = Array.isArray(value.supportedLengths)
    ? value.supportedLengths.map(cleanPositiveInt).filter(Boolean).slice(0, 8)
    : [];
  if (!defaultLength && !supportedLengths.length) return null;
  const out = {};
  if (defaultLength) out.defaultLength = defaultLength;
  if (supportedLengths.length) out.supportedLengths = supportedLengths;
  return out;
};

const normalizeModel = (item) => {
  const id = String(item.id || '').trim();
  const capabilities = Array.isArray(item.capabilities)
    ? cleanStringList(item.capabilities, 8, 24)
    : ['对话', '流式'];
  const model = {
    id,
    name: cleanText(item.name, 60) || id,
    provider: cleanText(item.provider, 40) || 'CNB 内网',
    description: typeof item.description === 'string' ? item.description.slice(0, 240) : 'CNB 内网可用模型。',
    capabilities: capabilities.length ? capabilities : ['对话', '流式'],
    recommended: Boolean(item.recommended ?? item.isDefault),
    badge: cleanText(item.badge, 16),
    protocol: 'OpenAI 兼容',
    stream: true,
    status: 'unknown',
  };
  if (item.isDefault === true) model.isDefault = true;
  const aliases = cleanStringList(item.aliases, 8, 64);
  if (aliases.length) model.aliases = aliases;
  const credits = cleanText(item.credits, 40);
  if (credits) model.credits = credits;
  for (const key of ['maxInputTokens', 'maxOutputTokens', 'maxAllowedSize']) {
    const value = cleanPositiveInt(item[key]);
    if (value) model[key] = value;
  }
  const contextWindow = cleanContextWindow(item.contextWindow);
  if (contextWindow) model.contextWindow = contextWindow;
  const reasoningEfforts = cleanStringList(item.reasoningEfforts, 8, 24);
  if (reasoningEfforts.length) model.reasoningEfforts = reasoningEfforts;
  const defaultEffort = cleanText(item.defaultEffort, 24);
  if (defaultEffort) model.defaultEffort = defaultEffort;
  if (typeof item.canDisableThinking === 'boolean') model.canDisableThinking = item.canDisableThinking;
  const promoText = cleanText(item.promoText, 240);
  if (promoText) model.promoText = promoText;
  const source = cleanText(item.source, 16);
  if (source) model.source = source;
  return model;
};

function buildStaticModelCatalog() {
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
          entries.push(
            normalizeModel({ ...preset, ...(typeof item === 'object' ? item : {}), id: key, source: 'static' }),
          );
        }
      }
    } catch {
      console.error('[webui] WEBUI_MODEL_CATALOG is not valid JSON; falling back to defaults.');
    }
  }
  if (!entries.length) {
    const ids = parseList(process.env.WEBUI_MODELS, DEFAULT_MODEL_IDS);
    entries = ids.map((id) => normalizeModel({ ...(MODEL_PRESETS[id] || {}), id, source: 'static' }));
  }
  const seen = new Set();
  entries = entries.filter((m) => {
    if (!m.id || seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
  if (!entries.length) {
    entries = DEFAULT_MODEL_IDS.map((id) => normalizeModel({ ...(MODEL_PRESETS[id] || {}), id, source: 'static' }));
  }
  return entries;
}

const positiveInt = (raw, fallback, min, max) => {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

const rawModelSource = String(process.env.WEBUI_MODEL_SOURCE || 'hybrid').trim().toLowerCase();
const modelSource = MODEL_SOURCE_MODES.has(rawModelSource) ? rawModelSource : 'hybrid';
if (rawModelSource && !MODEL_SOURCE_MODES.has(rawModelSource)) {
  console.error(`[webui] unknown WEBUI_MODEL_SOURCE=${rawModelSource}; using hybrid.`);
}
const explicitDefaultModel = String(process.env.WEBUI_MODEL || '').trim();

const config = {
  host: process.env.WEBUI_HOST || '0.0.0.0',
  port: positiveInt(process.env.WEBUI_PORT || 8080, 8080, 1, 65535),
  repo: process.env.CNB_REPO_SLUG || '',
  token: process.env.CNB_TOKEN || '',
  accessKey: process.env.WEBUI_KEY || '',
  defaultModel: explicitDefaultModel || 'hy4.1-flash',
  explicitDefaultModel,
  modelSource,
  modelCacheTtlMs: positiveInt(
    process.env.WEBUI_MODEL_CACHE_TTL_MS || DEFAULT_MODEL_CACHE_TTL_MS,
    DEFAULT_MODEL_CACHE_TTL_MS,
    30_000,
    3_600_000,
  ),
  defaultMaxTokens: positiveInt(process.env.WEBUI_DEFAULT_MAX_TOKENS || 4096, 4096, 64, 32768),
  connectTimeoutMs: positiveInt(process.env.WEBUI_CONNECT_TIMEOUT_MS || 30_000, 30_000, 1000, 120_000),
  idleTimeoutMs: positiveInt(process.env.WEBUI_IDLE_TIMEOUT_MS || 180_000, 180_000, 1000, 600_000),
  authFailWindowMs: positiveInt(process.env.WEBUI_AUTH_FAIL_WINDOW_MS || 60_000, 60_000, 5_000, 3_600_000),
  authFailMax: positiveInt(process.env.WEBUI_AUTH_FAIL_MAX || 10, 10, 1, 1000),
};

const staticModelCatalog = buildStaticModelCatalog();
const catalogState = {
  entries: config.modelSource === 'config' ? [] : staticModelCatalog,
  activeSource: config.modelSource === 'config' ? 'unavailable' : 'static',
  loadedAt: 0,
  lastAttemptAt: 0,
  error: null,
};
let catalogRefreshPromise = null;

// Runtime probe results (in-memory, reset when the workspace restarts).
const probeState = new Map();
const probeTimestamps = [];
let lastProbeAt = 0;

// In-memory chat usage accounting (per process boot, reset on restart).
const bootedAt = Date.now();
const bootId = `${process.pid.toString(36)}-${bootedAt.toString(36)}`;
const usageState = {
  totals: { requests: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0 },
  byModel: new Map(),
};

function recordUsage({ model = null, promptTokens = 0, completionTokens = 0, error = false } = {}) {
  const prompt = Number.isFinite(Number(promptTokens)) ? Math.max(0, Math.round(Number(promptTokens))) : 0;
  const completion = Number.isFinite(Number(completionTokens)) ? Math.max(0, Math.round(Number(completionTokens))) : 0;
  usageState.totals.requests += 1;
  if (error) usageState.totals.errors += 1;
  usageState.totals.prompt_tokens += prompt;
  usageState.totals.completion_tokens += completion;
  const key = typeof model === 'string' && model ? model : 'unknown';
  let entry = usageState.byModel.get(key);
  if (!entry) {
    entry = { requests: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0 };
    usageState.byModel.set(key, entry);
  }
  entry.requests += 1;
  if (error) entry.errors += 1;
  entry.prompt_tokens += prompt;
  entry.completion_tokens += completion;
}

function usageSnapshot() {
  return {
    boot_id: bootId,
    booted_at: new Date(bootedAt).toISOString(),
    totals: { ...usageState.totals },
    by_model: Object.fromEntries([...usageState.byModel.entries()].map(([id, value]) => [id, { ...value }])),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function probeRateLimitOk() {
  const now = Date.now();
  while (probeTimestamps.length && now - probeTimestamps[0] > 60_000) probeTimestamps.shift();
  return probeTimestamps.length < PROBE_MAX_PER_MINUTE;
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
const modelConfigUrl = `https://${ALLOWED_UPSTREAM_HOST}/${config.repo}${CNB_MODEL_CONFIG_PATH}`;
for (const target of [upstreamUrl, modelConfigUrl]) {
  let parsed = null;
  try {
    parsed = new URL(target);
  } catch {
    parsed = null;
  }
  if (
    !parsed ||
    parsed.protocol !== 'https:' ||
    parsed.hostname !== ALLOWED_UPSTREAM_HOST ||
    parsed.username ||
    parsed.password
  ) {
    console.error('[webui] refusing to start: upstream is outside the CNB intranet allowlist.');
    process.exit(1);
  }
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

function catalogWithProbes() {
  return catalogState.entries.map((model) => {
    const probe = probeState.get(model.id) || null;
    return {
      ...model,
      status: probe ? (probe.ok ? 'available' : 'unavailable') : 'unknown',
      probe,
    };
  });
}

function currentModelIds() {
  return catalogState.entries.map((model) => model.id);
}

function resolveCatalogModel(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return null;
  return (
    catalogState.entries.find((model) => model.id === trimmed) ||
    catalogState.entries.find((model) => Array.isArray(model.aliases) && model.aliases.includes(trimmed)) ||
    null
  );
}

function currentDefaultModel() {
  const ids = currentModelIds();
  if (config.explicitDefaultModel && ids.includes(config.explicitDefaultModel)) {
    return config.explicitDefaultModel;
  }
  const marked =
    catalogState.entries.find((model) => model.isDefault === true) ||
    catalogState.entries.find((model) => model.recommended);
  if (marked) return marked.id;
  if (ids.includes(config.defaultModel)) return config.defaultModel;
  return ids[0] || config.defaultModel;
}

function catalogMeta() {
  return {
    mode: config.modelSource,
    active: catalogState.activeSource,
    refreshed_at: catalogState.loadedAt ? new Date(catalogState.loadedAt).toISOString() : null,
    error: catalogState.error,
  };
}

function parseConfigTime(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return Date.parse(`${text}T00:00:00+08:00`);
  return Date.parse(text);
}

function isPromotionActive(promo, now) {
  if (!promo || typeof promo !== 'object' || promo.enabled === false) return false;
  if (promo.schedule && typeof promo.schedule === 'object') {
    const from = parseConfigTime(promo.schedule.validFrom);
    const until = parseConfigTime(promo.schedule.validUntil);
    if (Number.isFinite(from) && now < from) return false;
    if (Number.isFinite(until) && now >= until) return false;
  }
  if (Array.isArray(promo.matchers)) {
    for (const matcher of promo.matchers) {
      const range = matcher && typeof matcher === 'object' ? matcher.date_range : null;
      if (!range || typeof range !== 'object') continue;
      const start = parseConfigTime(range.start);
      let end = parseConfigTime(range.end);
      if (Number.isFinite(end) && /^\d{4}-\d{2}-\d{2}$/.test(String(range.end).trim())) end += 86_400_000;
      if (Number.isFinite(start) && now < start) return false;
      if (Number.isFinite(end) && now >= end) return false;
    }
  }
  return true;
}

function promotionForModel(id, promotions, now) {
  if (!Array.isArray(promotions)) return null;
  let best = null;
  for (const promo of promotions) {
    if (!isPromotionActive(promo, now)) continue;
    const modelIds = Array.isArray(promo.modelIds) ? promo.modelIds : [];
    if (!modelIds.includes(id)) continue;
    if (!best || (Number(promo.priority) || 0) > (Number(best.priority) || 0)) best = promo;
  }
  if (!best) return null;
  const label = cleanText(best.badge?.label, 16) || '活动';
  const hover = cleanText(best.hover?.textZh, 240) || cleanText(best.hover?.textEn, 240);
  return { label, hover };
}

function mapLiveModel(raw, promotions, now) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanText(raw.id, 128);
  if (!id) return null;
  const description = cleanText(raw.descriptionZh, 240) || cleanText(raw.descriptionEn, 240);
  const capabilities = ['对话', '流式'];
  if (raw.supportsReasoning === true || raw.onlyReasoning === true) capabilities.push('思考');
  if (raw.supportsImages === true) capabilities.push('图像理解');
  if (raw.supportsToolCall === true) capabilities.push('工具调用');
  const reasoning = raw.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : {};
  const reasoningEfforts = Array.isArray(reasoning.supportedEfforts)
    ? reasoning.supportedEfforts
    : typeof reasoning.effort === 'string'
      ? [reasoning.effort]
      : [];
  const promo = promotionForModel(id, promotions, now);
  const vendorPrefix = /^([^·\n]{1,40}?)\s*·\s*/.exec(description);
  return normalizeModel({
    id,
    name: raw.name,
    provider: vendorPrefix ? vendorPrefix[1].trim() : 'CNB 内网',
    description: description || 'CNB 内网可用模型。',
    capabilities,
    recommended: raw.isDefault === true,
    badge: promo ? promo.label : raw.isDefault === true ? '推荐' : '',
    aliases: raw.aliases,
    isDefault: raw.isDefault === true,
    credits: raw.credits,
    maxInputTokens: raw.maxInputTokens,
    maxOutputTokens: raw.maxOutputTokens,
    maxAllowedSize: raw.maxAllowedSize,
    contextWindow: raw.contextWindow,
    reasoningEfforts,
    defaultEffort: reasoning.defaultEffort,
    canDisableThinking: reasoning.canDisableThinking,
    promoText: promo ? promo.hover : '',
    source: 'config',
  });
}

function parseLiveModelConfig(payload, now) {
  if (!payload || typeof payload !== 'object') throw new Error('模型配置响应格式无效');
  if (payload.code !== 0) {
    const msg = cleanText(String(payload.msg ?? payload.errmsg ?? ''), 120);
    throw new Error(`模型配置返回 code=${String(payload.code ?? 'unknown')}${msg ? `: ${msg}` : ''}`);
  }
  const data = payload.data;
  const rawModels = data && Array.isArray(data.models) ? data.models : null;
  if (!rawModels) throw new Error('模型配置缺少 data.models');
  const promotions = Array.isArray(data.modelPromotions) ? data.modelPromotions : [];
  const entries = [];
  const seen = new Set();
  for (const raw of rawModels) {
    const entry = mapLiveModel(raw, promotions, now);
    if (!entry || !entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  if (!entries.length) throw new Error('模型配置未返回可用模型');
  return entries;
}

async function fetchLiveModelConfig() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CNB_MODEL_CONFIG_TIMEOUT_MS);
  try {
    const res = await fetch(modelConfigUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/json',
        'User-Agent': CNB_CLI_USER_AGENT,
      },
      redirect: 'error',
      signal: ac.signal,
    });
    if (!res.ok) {
      let detail = '';
      try {
        const text = (await res.text()).slice(0, 512);
        try {
          const parsed = JSON.parse(text);
          detail = cleanText(String(parsed?.msg ?? parsed?.errmsg ?? ''), 120);
        } catch {
          /* not JSON */
        }
      } catch {
        /* ignore body read errors */
      }
      throw new Error(`模型配置接口返回 HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return await res.json();
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('模型配置请求超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function refreshModelCatalog({ force = false, reason = 'lazy' } = {}) {
  if (config.modelSource === 'static') return false;
  if (catalogRefreshPromise) return catalogRefreshPromise;
  const now = Date.now();
  if (!force && catalogState.lastAttemptAt && now - catalogState.lastAttemptAt < config.modelCacheTtlMs) {
    return false;
  }
  catalogState.lastAttemptAt = now;
  catalogRefreshPromise = (async () => {
    try {
      const payload = await fetchLiveModelConfig();
      const entries = parseLiveModelConfig(payload, Date.now());
      catalogState.entries = entries;
      catalogState.activeSource = 'config';
      catalogState.loadedAt = Date.now();
      catalogState.error = null;
      log('info', 'model_catalog_refreshed', {
        mode: config.modelSource,
        source: 'config',
        models: entries.length,
        reason,
      });
      return true;
    } catch (e) {
      const message = String(e?.message || e?.name || 'fetch failed')
        .replace(/Bearer\s+\S+/gi, 'Bearer ***')
        .slice(0, 200);
      catalogState.error = message;
      if (config.modelSource === 'config' && !catalogState.loadedAt) {
        catalogState.entries = [];
        catalogState.activeSource = 'unavailable';
      } else if (catalogState.activeSource !== 'config') {
        catalogState.entries = staticModelCatalog;
        catalogState.activeSource = 'static';
      }
      log('warn', 'model_catalog_refresh_failed', {
        mode: config.modelSource,
        reason,
        error: message,
        active_source: catalogState.activeSource,
        upstream_host: ALLOWED_UPSTREAM_HOST,
      });
      return false;
    }
  })();
  try {
    return await catalogRefreshPromise;
  } finally {
    catalogRefreshPromise = null;
  }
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

function safeEqual(a, b) {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

const authFailures = [];

function pruneAuthFailures(now) {
  while (authFailures.length && now - authFailures[0] > config.authFailWindowMs) authFailures.shift();
}

function authenticate(req) {
  if (!config.accessKey) return { ok: true };
  const expected = config.accessKey;
  const expectedBearer = `Bearer ${expected}`;
  const candidates = [];
  const authorization = String(req.headers.authorization || '').trim();
  if (authorization) candidates.push(authorization);
  const xApiKey = String(req.headers['x-api-key'] || '').trim();
  if (xApiKey) candidates.push(xApiKey, `Bearer ${xApiKey}`);
  const webuiKey = String(req.headers['x-webui-key'] || '').trim();
  if (webuiKey) candidates.push(webuiKey);
  for (const candidate of candidates) {
    if (safeEqual(candidate, expected) || safeEqual(candidate, expectedBearer)) return { ok: true };
  }

  const now = Date.now();
  pruneAuthFailures(now);
  authFailures.push(now);
  if (authFailures.length > config.authFailMax) {
    const retryAfter = Math.max(1, Math.ceil((config.authFailWindowMs - (now - authFailures[0])) / 1000));
    return {
      ok: false,
      status: 429,
      retryAfter,
      error: { message: '鉴权失败次数过多，请稍后再试', type: 'rate_limit_error' },
    };
  }
  return {
    ok: false,
    status: 401,
    error: { message: '需要访问密钥或密钥无效', type: 'authentication_error' },
  };
}

function sendAuthFailure(res, auth) {
  if (auth.retryAfter) res.setHeader('Retry-After', String(auth.retryAfter));
  return sendJson(res, auth.status || 401, { error: auth.error || { message: '需要访问密钥', type: 'authentication_error' } });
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
  const model = typeof body.model === 'string' ? body.model.trim() : currentDefaultModel();
  if (!currentModelIds().includes(model)) {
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
  const auth = authenticate(req);
  if (!auth.ok) return sendAuthFailure(res, auth);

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
    recordUsage({ model, error: true });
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
    recordUsage({ model, error: true });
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
    recordUsage({ model, error: true });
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
    recordUsage({
      model: actualModel,
      promptTokens: usage?.prompt_tokens,
      completionTokens: usage?.completion_tokens,
      error: Boolean(streamError) && !clientGone,
    });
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
  const auth = authenticate(req);
  if (!auth.ok) return sendAuthFailure(res, auth);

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
    ids = currentModelIds();
  }
  ids = [...new Set(ids)];
  if (!ids.length) return sendJson(res, 400, { error: { message: '没有可探测的模型' } });
  if (ids.length > PROBE_MAX_IDS) {
    return sendJson(res, 400, { error: { message: `单次最多探测 ${PROBE_MAX_IDS} 个模型` } });
  }
  const allowedIds = currentModelIds();
  const invalid = ids.filter((id) => !allowedIds.includes(id));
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

function sendOpenAIError(res, status, message, options) {
  return sendJson(res, status, openAIError(message, options));
}

async function readResponseTextWithIdle(body, ac) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let idleTimer = null;
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(), config.idleTimeoutMs);
  };
  try {
    bumpIdle();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bumpIdle();
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

function handleOpenAIModels(req, res) {
  if (req.method !== 'GET') return sendOpenAIError(res, 405, 'Use GET for /v1/models', { code: 'method_not_allowed' });
  const auth = authenticate(req);
  if (!auth.ok) return sendAuthFailure(res, auth);
  if (config.modelSource === 'config' && !catalogState.entries.length) {
    return sendOpenAIError(res, 502, `实时模型目录不可用：${catalogState.error || 'unknown'}`, { type: 'server_error' });
  }
  const data = catalogState.entries.map((model) => {
    const item = {
      id: model.id,
      object: 'model',
      created: 0,
      owned_by: 'cnb',
    };
    if (model.name) item.name = model.name;
    if (model.description) item.description = model.description;
    if (Array.isArray(model.capabilities) && model.capabilities.length) item.capabilities = model.capabilities;
    if (model.maxInputTokens) item.context_length = model.maxInputTokens;
    if (model.maxOutputTokens) item.max_output_tokens = model.maxOutputTokens;
    if (model.credits) item.credits = model.credits;
    if (Array.isArray(model.aliases) && model.aliases.length) item.aliases = model.aliases;
    if (model.isDefault) item.is_default = true;
    return item;
  });
  return sendJson(res, 200, { object: 'list', data });
}

function handleUsage(req, res) {
  if (req.method !== 'GET') return sendOpenAIError(res, 405, 'Use GET for /api/usage', { code: 'method_not_allowed' });
  const auth = authenticate(req);
  if (!auth.ok) return sendAuthFailure(res, auth);
  return sendJson(res, 200, usageSnapshot());
}

async function handleOpenAIChat(req, res) {
  if (req.method !== 'POST') return sendOpenAIError(res, 405, 'Use POST for /v1/chat/completions', { code: 'method_not_allowed' });
  const auth = authenticate(req);
  if (!auth.ok) return sendAuthFailure(res, auth);

  let raw;
  try {
    raw = await readBody(req, MAX_BODY_BYTES);
  } catch (e) {
    if (e.code === 413) return sendOpenAIError(res, 413, '请求体过大', { code: 'request_too_large' });
    if (e.code === 'ABORTED') return;
    return sendOpenAIError(res, 400, '读取请求失败');
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return sendOpenAIError(res, 400, 'request body is not valid JSON');
  }
  const checked = validateOpenAIChatRequest(parsed);
  if (checked.error) return sendOpenAIError(res, 400, checked.error);
  const entry = resolveCatalogModel(checked.value.model);
  if (!entry) {
    return sendOpenAIError(res, 404, `model not found: ${checked.value.model}`, { code: 'model_not_found' });
  }
  const requestedModel = checked.value.model;
  const model = entry.id;
  const wantStream = checked.value.stream;
  const upstreamPayload = buildUpstreamChatPayload(parsed, model);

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
    recordUsage({ model, error: true });
    log('warn', 'openai_upstream_connect_failed', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      reason: timedOut ? 'timeout' : String(e?.name || 'fetch_error'),
      ms: Date.now() - started,
    });
    return sendOpenAIError(res, timedOut ? 504 : 502, timedOut ? '模型服务连接超时' : '无法连接 CNB 内网模型服务', {
      type: 'upstream_error',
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
    recordUsage({ model, error: true });
    log('warn', 'openai_upstream_http_error', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      status: upstreamRes.status,
      ms: Date.now() - started,
    });
    return sendOpenAIError(res, upstreamRes.status >= 500 ? 502 : upstreamRes.status, message, { type: 'upstream_error' });
  }
  if (!upstreamRes.body) {
    recordUsage({ model, error: true });
    return sendOpenAIError(res, 502, '模型服务未返回响应流', { type: 'upstream_error' });
  }

  const isEventStream = String(upstreamRes.headers.get('content-type') || '').toLowerCase().includes('text/event-stream');

  // Usually upstream always speaks SSE after stream:true; if it answers with a
  // plain JSON completion instead, return it as-is so clients still work.
  if (!isEventStream) {
    let text;
    try {
      text = await readResponseTextWithIdle(upstreamRes.body, ac);
    } catch (e) {
      if (clientGone) return;
      const timedOut = ac.signal.aborted;
      recordUsage({ model, error: true });
      return sendOpenAIError(res, timedOut ? 504 : 502, timedOut ? '模型响应超时' : '模型响应流中断', {
        type: 'upstream_error',
      });
    }
    if (clientGone) return;
    let direct = null;
    try {
      direct = JSON.parse(text);
    } catch {
      direct = null;
    }
    if (!direct || typeof direct !== 'object' || Array.isArray(direct)) {
      recordUsage({ model, error: true });
      return sendOpenAIError(res, 502, '上游返回了无法解析的响应', { type: 'upstream_error' });
    }
    if (direct.error && !direct.choices) {
      recordUsage({ model, error: true });
      return sendJson(res, 502, direct);
    }
    recordUsage({
      model,
      promptTokens: direct?.usage?.prompt_tokens,
      completionTokens: direct?.usage?.completion_tokens,
    });
    log('info', 'openai_chat_done', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      status: 'ok',
      stream: wantStream,
      model,
      ms: Date.now() - started,
    });
    return sendJson(res, 200, direct);
  }

  if (!wantStream) {
    let text;
    try {
      text = await readResponseTextWithIdle(upstreamRes.body, ac);
    } catch (e) {
      if (clientGone) return;
      const timedOut = ac.signal.aborted;
      recordUsage({ model, error: true });
      log('warn', 'openai_upstream_aggregate_failed', {
        req_id: reqId,
        upstream_host: ALLOWED_UPSTREAM_HOST,
        reason: timedOut ? 'idle_timeout' : String(e?.name || 'stream_error'),
        ms: Date.now() - started,
      });
      return sendOpenAIError(res, timedOut ? 504 : 502, timedOut ? '模型响应超时' : '模型响应流中断', {
        type: 'upstream_error',
      });
    }
    if (clientGone) return;

    const aggregator = createChatCompletionAggregator();
    for (const rawLine of text.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        aggregator.addChunk(JSON.parse(payload));
      } catch {
        /* ignore malformed lines */
      }
    }
    const completion = aggregator.finish();
    const actualModel = typeof completion.model === 'string' && completion.model ? completion.model : model;
    recordUsage({
      model: actualModel,
      promptTokens: completion.usage?.prompt_tokens,
      completionTokens: completion.usage?.completion_tokens,
    });
    log('info', 'openai_chat_done', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      status: 'ok',
      stream: false,
      model: actualModel,
      requested_model: requestedModel,
      prompt_tokens: completion.usage?.prompt_tokens ?? null,
      completion_tokens: completion.usage?.completion_tokens ?? null,
      ms: Date.now() - started,
    });
    return sendJson(res, 200, completion);
  }

  securityHeaders(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  const normalizeLine = createSseLineNormalizer();
  let buffer = '';
  let idleTimer = null;
  let streamError = null;
  let sawDone = false;
  let actualModel = model;
  let usage = null;
  let finishReason = null;
  let contentChars = 0;
  let reasoningChars = 0;
  let toolCallFragments = 0;
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(), config.idleTimeoutMs);
  };
  const writeChunk = async (text) => {
    if (res.writableEnded || res.destroyed) return false;
    if (!res.write(text)) {
      await new Promise((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };
        res.once('drain', done);
        res.once('close', done);
      });
    }
    return !res.destroyed;
  };
  const handleLine = async (line) => {
    const normalized = normalizeLine(line);
    if (normalized.chunk) {
      const chunk = normalized.chunk;
      if (typeof chunk.model === 'string' && chunk.model && chunk.model !== 'unknown') actualModel = chunk.model;
      if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const choice of choices) {
        if (!choice || typeof choice !== 'object') continue;
        const delta = choice.delta || {};
        if (typeof delta.content === 'string') contentChars += delta.content.length;
        if (typeof delta.reasoning_content === 'string') reasoningChars += delta.reasoning_content.length;
        if (Array.isArray(delta.tool_calls)) toolCallFragments += delta.tool_calls.length;
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    }
    if (normalized.done) sawDone = true;
    if (normalized.line) await writeChunk(normalized.line);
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
      for (const line of lines) {
        await handleLine(`${line}\n`);
        if (clientGone) break;
      }
    }
    if (!clientGone) {
      buffer += decoder.decode();
      if (buffer) await handleLine(buffer.endsWith('\n') ? buffer : `${buffer}\n`);
      if (!sawDone) await writeChunk('data: [DONE]\n\n');
    }
  } catch (e) {
    if (!clientGone) {
      streamError = ac.signal.aborted ? 'stream_idle_timeout' : 'stream_interrupted';
      log('warn', 'openai_upstream_stream_failed', {
        req_id: reqId,
        upstream_host: ALLOWED_UPSTREAM_HOST,
        reason: streamError,
        ms: Date.now() - started,
      });
      const errorChunk = openAIError(streamError === 'stream_idle_timeout' ? '模型响应超时' : '模型响应流中断', {
        type: 'upstream_error',
      });
      await writeChunk(`data: ${JSON.stringify(errorChunk)}\n\n`);
      if (!sawDone) await writeChunk('data: [DONE]\n\n');
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
    if (!res.writableEnded && !res.destroyed) res.end();
    recordUsage({
      model: actualModel,
      promptTokens: usage?.prompt_tokens,
      completionTokens: usage?.completion_tokens,
      error: Boolean(streamError) && !clientGone,
    });
    log('info', 'openai_chat_done', {
      req_id: reqId,
      upstream_host: ALLOWED_UPSTREAM_HOST,
      status: streamError ? 'error' : 'ok',
      client_gone: clientGone,
      stream: true,
      model: actualModel,
      requested_model: requestedModel,
      content_chars: contentChars,
      reasoning_chars: reasoningChars,
      tool_call_fragments: toolCallFragments,
      prompt_tokens: usage?.prompt_tokens ?? null,
      completion_tokens: usage?.completion_tokens ?? null,
      finish_reason: finishReason,
      ms: Date.now() - started,
    });
  }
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

async function handleModelsList(res, forceRefresh) {
  if (config.modelSource !== 'static') {
    await refreshModelCatalog({ force: forceRefresh, reason: forceRefresh ? 'manual' : 'lazy' });
  }
  if (config.modelSource === 'config' && !catalogState.entries.length) {
    return sendJson(res, 502, {
      error: { message: `实时模型目录不可用：${catalogState.error || 'unknown'}` },
      catalog: catalogMeta(),
    });
  }
  return sendJson(res, 200, {
    object: 'list',
    data: catalogWithProbes(),
    catalog: catalogMeta(),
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

const server = http.createServer((req, res) => {
  let pathname = '/';
  let searchParams = null;
  try {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    pathname = parsedUrl.pathname;
    searchParams = parsedUrl.searchParams;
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
    const forceRefresh = searchParams?.get('refresh') === '1';
    handleModelsList(res, forceRefresh).catch((e) => {
      log('error', 'models_handler_crash', { err: String(e).slice(0, 200) });
      if (!res.headersSent) sendJson(res, 500, { error: { message: '服务内部错误' } });
    });
    return;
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
      models: currentModelIds(),
      modelCatalog: catalogState.entries,
      defaultModel: currentDefaultModel(),
      catalog: catalogMeta(),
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

  if (pathname === '/v1/models') {
    return handleOpenAIModels(req, res);
  }

  if (pathname === '/v1/chat/completions') {
    handleOpenAIChat(req, res).catch((e) => {
      log('error', 'openai_handler_crash', { err: String(e).slice(0, 200) });
      if (!res.headersSent) sendOpenAIError(res, 500, '服务内部错误', { type: 'server_error' });
      else if (!res.writableEnded) res.end();
    });
    return;
  }

  if (pathname === '/api/usage') {
    return handleUsage(req, res);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res, pathname);
  }

  return sendJson(res, 405, { error: { message: 'method not allowed' } });
});

if (config.modelSource !== 'static') {
  await refreshModelCatalog({ force: true, reason: 'startup' });
}

server.listen(config.port, config.host, () => {
  log('info', 'listening', {
    host: config.host,
    port: config.port,
    upstream_host: ALLOWED_UPSTREAM_HOST,
    models: currentModelIds(),
    model_source: config.modelSource,
    catalog_source: catalogState.activeSource,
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
