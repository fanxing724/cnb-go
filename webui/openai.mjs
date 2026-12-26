// Pure helpers for the OpenAI-compatible gateway endpoints.
// Zero external dependencies; safe to import from tests without starting the server.

const MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'developer', 'tool', 'function']);
const MAX_API_MESSAGES = 128;

export function openAIError(message, { type = 'invalid_request_error', param = null, code = null } = {}) {
  return { error: { message, type, param, code } };
}

export function validateOpenAIChatRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'request body must be a JSON object' };
  }
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model) return { error: 'model is required' };
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { error: 'messages must be a non-empty array' };
  }
  if (body.messages.length > MAX_API_MESSAGES) {
    return { error: `messages exceeds limit of ${MAX_API_MESSAGES}` };
  }
  for (const message of body.messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { error: 'each message must be an object' };
    }
    if (typeof message.role !== 'string' || !MESSAGE_ROLES.has(message.role)) {
      return { error: `unsupported message role: ${String(message.role)}` };
    }
    if (
      message.content !== undefined &&
      message.content !== null &&
      typeof message.content !== 'string' &&
      !Array.isArray(message.content)
    ) {
      return { error: 'message content must be a string, array or null' };
    }
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return { error: 'stream must be a boolean' };
  }
  return { value: { model, stream: body.stream === true } };
}

export function buildUpstreamChatPayload(parsedBody, canonicalModel) {
  return {
    ...parsedBody,
    model: canonicalModel,
    stream: true,
  };
}

// Normalizes CNB SSE chunks into stricter OpenAI streaming chunks while keeping
// the original line unchanged when nothing needs fixing. Returns the parsed
// chunk (if any) so callers can observe model/usage/finish_reason without
// parsing the line twice.
export function createSseLineNormalizer() {
  const seenRole = new Set();
  return function normalizeLine(line) {
    let body = line;
    let newline = '';
    if (body.endsWith('\n')) {
      body = body.slice(0, -1);
      newline = '\n';
      if (body.endsWith('\r')) {
        body = body.slice(0, -1);
        newline = '\r\n';
      }
    }
    if (!body.startsWith('data:')) return { line, chunk: null, done: false };
    let payloadStart = 5;
    while (payloadStart < body.length && (body[payloadStart] === ' ' || body[payloadStart] === '\t')) {
      payloadStart++;
    }
    const payload = body.slice(payloadStart).trim();
    if (!payload) return { line, chunk: null, done: false };
    if (payload === '[DONE]') return { line, chunk: null, done: true };
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return { line, chunk: null, done: false };
    }
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      return { line, chunk: null, done: false };
    }

    let changed = false;
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const rawChoice of choices) {
      if (!rawChoice || typeof rawChoice !== 'object' || Array.isArray(rawChoice)) continue;
      if (rawChoice.finish_reason === '') {
        rawChoice.finish_reason = null;
        changed = true;
      }
      const delta = rawChoice.delta;
      if (!delta || typeof delta !== 'object' || Array.isArray(delta)) continue;
      if (delta.content === '') {
        delta.content = null;
        changed = true;
      }
      if (delta.refusal === '' || delta.refusal === null) {
        delete delta.refusal;
        changed = true;
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length === 0) {
        delete delta.tool_calls;
        changed = true;
      }
      if (
        delta.function_call === null ||
        (delta.function_call &&
          typeof delta.function_call === 'object' &&
          !Array.isArray(delta.function_call) &&
          Object.values(delta.function_call).every((v) => v === '' || v === null || v === undefined))
      ) {
        delete delta.function_call;
        changed = true;
      }
      if (typeof delta.role === 'string' && delta.role !== '') {
        const index = Number.isInteger(rawChoice.index) ? rawChoice.index : 0;
        if (seenRole.has(index)) {
          delete delta.role;
          changed = true;
        } else {
          seenRole.add(index);
        }
      }
    }
    if (!changed) return { line, chunk, done: false };
    return { line: body.slice(0, payloadStart) + JSON.stringify(chunk) + newline, chunk, done: false };
  };
}

function appendStringField(dst, key, value) {
  if (value === null || value === undefined) {
    if (!(key in dst)) dst[key] = null;
    return;
  }
  if (typeof value !== 'string') {
    dst[key] = value;
    return;
  }
  dst[key] = typeof dst[key] === 'string' ? dst[key] + value : value;
}

function mergeFunctionFields(dst, fragment) {
  for (const [key, value] of Object.entries(fragment)) {
    if (key === 'arguments') {
      appendStringField(dst, key, value);
      continue;
    }
    if (value !== null && value !== undefined && value !== '') dst[key] = value;
  }
}

function mergeToolCallFragments(dstMap, fragments) {
  fragments.forEach((fragment, position) => {
    if (!fragment || typeof fragment !== 'object' || Array.isArray(fragment)) return;
    const index = Number.isInteger(fragment.index) ? fragment.index : position;
    let toolCall = dstMap.get(index);
    if (!toolCall) {
      toolCall = { id: '', type: 'function', function: { name: '', arguments: '' } };
      dstMap.set(index, toolCall);
    }
    for (const [key, value] of Object.entries(fragment)) {
      if (key === 'index') continue;
      if (key === 'function') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        if (!toolCall.function) toolCall.function = {};
        mergeFunctionFields(toolCall.function, value);
      } else if (value !== null && value !== undefined && value !== '') {
        toolCall[key] = value;
      }
    }
  });
}

function mergeDelta(choice, delta) {
  for (const [key, value] of Object.entries(delta)) {
    switch (key) {
      case 'role':
        if (typeof value === 'string' && value) choice.message.role = value;
        break;
      case 'content':
      case 'reasoning_content':
      case 'refusal':
        if (value === null || value === undefined || value === '') {
          if (key === 'content') appendStringField(choice.message, key, value);
          break;
        }
        appendStringField(choice.message, key, value);
        break;
      case 'tool_calls':
        if (Array.isArray(value)) mergeToolCallFragments(choice.toolCalls, value);
        break;
      case 'function_call':
        if (
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          Object.values(value).some((v) => (typeof v === 'string' ? v !== '' : v !== null && v !== undefined))
        ) {
          if (!choice.functionCall) choice.functionCall = {};
          mergeFunctionFields(choice.functionCall, value);
        }
        break;
      default:
        if (value !== null && value !== undefined) choice.message[key] = value;
    }
  }
}

// Accumulates streamed OpenAI chat.completion.chunk objects into one
// chat.completion response (content, reasoning_content, tool_calls,
// function_call, usage and finish_reason).
export function createChatCompletionAggregator() {
  const result = { object: 'chat.completion', choices: [] };
  const choices = new Map();

  return {
    addChunk(chunk) {
      if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return;
      for (const key of ['id', 'created', 'model', 'system_fingerprint', 'service_tier']) {
        if (chunk[key] !== undefined && chunk[key] !== null) result[key] = chunk[key];
      }
      if (chunk.usage !== undefined && chunk.usage !== null) result.usage = chunk.usage;
      const rawChoices = Array.isArray(chunk.choices) ? chunk.choices : [];
      rawChoices.forEach((rawChoice, position) => {
        if (!rawChoice || typeof rawChoice !== 'object' || Array.isArray(rawChoice)) return;
        const index = Number.isInteger(rawChoice.index) ? rawChoice.index : position;
        let choice = choices.get(index);
        if (!choice) {
          choice = { index, message: {}, toolCalls: new Map(), functionCall: null, finishReason: null, logprobs: null };
          choices.set(index, choice);
        }
        if (rawChoice.delta && typeof rawChoice.delta === 'object' && !Array.isArray(rawChoice.delta)) {
          mergeDelta(choice, rawChoice.delta);
        }
        if (rawChoice.finish_reason !== undefined && rawChoice.finish_reason !== null && rawChoice.finish_reason !== '') {
          choice.finishReason = rawChoice.finish_reason;
        }
        if (rawChoice.logprobs !== undefined && rawChoice.logprobs !== null) choice.logprobs = rawChoice.logprobs;
      });
    },
    finish() {
      const indices = [...choices.keys()].sort((a, b) => a - b);
      result.choices = indices.map((index) => {
        const choice = choices.get(index);
        if (!('role' in choice.message)) choice.message.role = 'assistant';
        if (!('content' in choice.message)) choice.message.content = null;
        if (choice.toolCalls.size) {
          choice.message.tool_calls = [...choice.toolCalls.keys()]
            .sort((a, b) => a - b)
            .map((key) => choice.toolCalls.get(key));
        }
        if (choice.functionCall) choice.message.function_call = choice.functionCall;
        const finalChoice = {
          index,
          message: choice.message,
          finish_reason: choice.finishReason ?? 'stop',
        };
        if (choice.logprobs !== null) finalChoice.logprobs = choice.logprobs;
        return finalChoice;
      });
      return result;
    },
  };
}

export function aggregateSse(text) {
  const aggregator = createChatCompletionAggregator();
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      aggregator.addChunk(JSON.parse(payload));
    } catch {
      /* ignore malformed or comment lines */
    }
  }
  return aggregator.finish();
}
