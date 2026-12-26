import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateSse,
  buildUpstreamChatPayload,
  createChatCompletionAggregator,
  createSseLineNormalizer,
  openAIError,
  validateOpenAIChatRequest,
} from './openai.mjs';

test('validateOpenAIChatRequest accepts standard OpenAI chat payload', () => {
  const result = validateOpenAIChatRequest({
    model: 'hy4.1-flash',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: null, tool_calls: [] },
      { role: 'tool', content: 'result', tool_call_id: 'call_1' },
    ],
    stream: true,
    tools: [{ type: 'function', function: { name: 'demo', parameters: {} } }],
  });
  assert.deepEqual(result, { value: { model: 'hy4.1-flash', stream: true } });
});

test('validateOpenAIChatRequest rejects malformed payloads', () => {
  assert.match(validateOpenAIChatRequest(null).error, /JSON object/);
  assert.match(validateOpenAIChatRequest([]).error, /JSON object/);
  assert.match(validateOpenAIChatRequest({ messages: [] }).error, /model is required/);
  assert.match(validateOpenAIChatRequest({ model: ' ', messages: [{ role: 'user', content: 'hi' }] }).error, /model is required/);
  assert.match(validateOpenAIChatRequest({ model: 'm', messages: [] }).error, /non-empty array/);
  assert.match(validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'unknown', content: 'hi' }] }).error, /unsupported message role/);
  assert.match(validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: 123 }] }).error, /string, array or null/);
  assert.match(validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: 'yes' }).error, /stream must be a boolean/);
  assert.match(
    validateOpenAIChatRequest({ model: 'm', messages: Array.from({ length: 129 }, () => ({ role: 'user', content: 'x' })) }).error,
    /exceeds limit/,
  );
});

test('buildUpstreamChatPayload forces streaming and canonical model', () => {
  const payload = buildUpstreamChatPayload(
    { model: 'hy4free', messages: [{ role: 'user', content: 'hi' }], stream: false, tools: [{ type: 'function' }] },
    'hy4std',
  );
  assert.equal(payload.model, 'hy4std');
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.tools, [{ type: 'function' }]);
});

test('createSseLineNormalizer cleans upstream streaming quirks', () => {
  const normalize = createSseLineNormalizer();

  const first = normalize(
    'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"","refusal":"","function_call":null,"tool_calls":[]},"finish_reason":""}]}\n',
  );
  assert.equal(first.done, false);
  assert.ok(first.line.startsWith('data: '));
  const firstChunk = JSON.parse(first.line.slice(6).trim());
  assert.equal(firstChunk.choices[0].delta.role, 'assistant');
  assert.equal(firstChunk.choices[0].delta.content, null);
  assert.equal('tool_calls' in firstChunk.choices[0].delta, false);
  assert.equal('refusal' in firstChunk.choices[0].delta, false);
  assert.equal('function_call' in firstChunk.choices[0].delta, false);
  assert.equal(firstChunk.choices[0].finish_reason, null);

  const second = normalize(
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"","reasoning_content":"想"},"finish_reason":""}]}\r\n',
  );
  assert.ok(second.line.endsWith('\r\n'));
  const secondChunk = JSON.parse(second.line.slice(6).trim());
  assert.equal('role' in secondChunk.choices[0].delta, false);
  assert.equal(secondChunk.choices[0].delta.content, null);
  assert.equal(secondChunk.choices[0].delta.reasoning_content, '想');
  assert.equal(secondChunk.choices[0].finish_reason, null);

  const done = normalize('data: [DONE]\n');
  assert.equal(done.done, true);

  const comment = normalize(': keep-alive\n');
  assert.deepEqual(comment, { line: ': keep-alive\n', chunk: null, done: false });

  const malformed = normalize('data: {not json}\n');
  assert.equal(malformed.chunk, null);
  assert.equal(malformed.line, 'data: {not json}\n');
});

test('aggregateSse rebuilds complete chat.completion with tool calls and usage', () => {
  const sse = [
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":123,"model":"hy4.1-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"","reasoning_content":"想"},"finish_reason":null}]}',
    '',
    'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"答","reasoning_content":"法","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"demo","arguments":"{\\"x\\":"}}]},"finish_reason":null}]}',
    '',
    'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"案","tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');

  const completion = aggregateSse(sse);
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.id, 'chatcmpl-1');
  assert.equal(completion.created, 123);
  assert.equal(completion.model, 'hy4.1-flash');
  assert.equal(completion.choices.length, 1);
  const choice = completion.choices[0];
  assert.equal(choice.finish_reason, 'tool_calls');
  assert.equal(choice.message.role, 'assistant');
  assert.equal(choice.message.content, '答案');
  assert.equal(choice.message.reasoning_content, '想法');
  assert.deepEqual(choice.message.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'demo', arguments: '{"x":1}' } },
  ]);
  assert.deepEqual(completion.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
});

test('aggregator sorts multi-choice chunks and keeps content null when absent', () => {
  const aggregator = createChatCompletionAggregator();
  aggregator.addChunk({
    id: 'c2',
    choices: [{ index: 1, delta: { role: 'assistant', content: 'second' }, finish_reason: 'stop' }],
  });
  aggregator.addChunk({
    id: 'c2',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
  });
  const completion = aggregator.finish();
  assert.deepEqual(completion.choices.map((choice) => choice.index), [0, 1]);
  assert.equal(completion.choices[0].message.content, null);
  assert.equal(completion.choices[0].message.tool_calls.length, 1);
  assert.equal(completion.choices[1].message.content, 'second');
});

test('openAIError builds standard envelope', () => {
  assert.deepEqual(openAIError('bad model', { type: 'invalid_request_error', code: 'model_not_found' }), {
    error: { message: 'bad model', type: 'invalid_request_error', param: null, code: 'model_not_found' },
  });
});
