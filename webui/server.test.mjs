import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const SERVER_PATH = fileURLToPath(new URL('./server.mjs', import.meta.url));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolve(address.port));
    });
  });
}

async function waitForHealth(baseUrl, child) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become healthy at ${baseUrl}`);
}

async function startServer(extraEnv = {}) {
  const port = await getFreePort();
  const env = {
    ...process.env,
    CNB_TOKEN: 'test-cnb-token',
    CNB_REPO_SLUG: 'test/repo',
    WEBUI_HOST: '127.0.0.1',
    WEBUI_PORT: String(port),
    WEBUI_MODEL_SOURCE: 'static',
    WEBUI_KEY: 'test-api-key',
    WEBUI_AUTH_FAIL_MAX: '50',
    ...extraEnv,
  };
  const child = spawn(process.execPath, [SERVER_PATH], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseUrl, child);
  } catch (e) {
    child.kill('SIGKILL');
    throw new Error(`${e.message}\n${output}`);
  }
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  return { baseUrl, child, stop, getOutput: () => output };
}

test('OpenAI-compatible endpoints: auth, models list, validation, usage', async (t) => {
  const server = await startServer();
  t.after(server.stop);

  const unauth = await fetch(`${server.baseUrl}/v1/models`);
  assert.equal(unauth.status, 401);
  assert.equal((await unauth.json()).error.type, 'authentication_error');

  const badKey = await fetch(`${server.baseUrl}/v1/models`, { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(badKey.status, 401);

  const modelsRes = await fetch(`${server.baseUrl}/v1/models`, { headers: { Authorization: 'Bearer test-api-key' } });
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  assert.equal(models.object, 'list');
  assert.equal(models.data.length, 7);
  const flash = models.data.find((item) => item.id === 'hy4.1-flash');
  assert.ok(flash);
  assert.equal(flash.object, 'model');
  assert.equal(flash.owned_by, 'cnb');
  assert.equal(flash.is_default, true);
  assert.equal(flash.context_length, 960000);
  assert.equal(models.data.find((item) => item.id === 'hy4std').aliases[0], 'hy4free');

  const xApiKeyModels = await fetch(`${server.baseUrl}/v1/models`, { headers: { 'x-api-key': 'test-api-key' } });
  assert.equal(xApiKeyModels.status, 200);

  const usageUnauth = await fetch(`${server.baseUrl}/api/usage`);
  assert.equal(usageUnauth.status, 401);
  const usageRes = await fetch(`${server.baseUrl}/api/usage`, { headers: { Authorization: 'Bearer test-api-key' } });
  assert.equal(usageRes.status, 200);
  const usage = await usageRes.json();
  assert.equal(usage.totals.requests, 0);
  assert.match(usage.boot_id, /-/);

  const getChat = await fetch(`${server.baseUrl}/v1/chat/completions`, { headers: { Authorization: 'Bearer test-api-key' } });
  assert.equal(getChat.status, 405);
  assert.equal((await getChat.json()).error.code, 'method_not_allowed');

  const badJson = await fetch(`${server.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
    body: '{bad',
  });
  assert.equal(badJson.status, 400);
  assert.match((await badJson.json()).error.message, /not valid JSON/);

  const missingModel = await fetch(`${server.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(missingModel.status, 400);
  assert.match((await missingModel.json()).error.message, /model is required/);

  const unknownModel = await fetch(`${server.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(unknownModel.status, 404);
  const unknownBody = await unknownModel.json();
  assert.equal(unknownBody.error.code, 'model_not_found');
  assert.equal(unknownBody.error.param, null);

  const invalidRole = await fetch(`${server.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'hy4.1-flash', messages: [{ role: 'wizard', content: 'hi' }] }),
  });
  assert.equal(invalidRole.status, 400);
  assert.match((await invalidRole.json()).error.message, /unsupported message role/);

  // Validation failures must not reach upstream (fake token/repo is never called).
  assert.equal(server.child.exitCode, null);
});

test('auth failure limiter returns 429 but still accepts a valid key', async (t) => {
  const server = await startServer({ WEBUI_AUTH_FAIL_MAX: '2', WEBUI_AUTH_FAIL_WINDOW_MS: '60000' });
  t.after(server.stop);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await fetch(`${server.baseUrl}/v1/models`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(res.status, 401);
  }
  const limited = await fetch(`${server.baseUrl}/v1/models`, { headers: { Authorization: 'Bearer nope' } });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await limited.json()).error.type, 'rate_limit_error');

  const valid = await fetch(`${server.baseUrl}/v1/models`, { headers: { Authorization: 'Bearer test-api-key' } });
  assert.equal(valid.status, 200);
});
