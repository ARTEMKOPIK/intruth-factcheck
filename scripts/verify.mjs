#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_ROOT = path.join(ROOT, 'realtime-factcheck');
const SERVICE_WORKER = path.join(EXTENSION_ROOT, 'src/background/service-worker-ex.js');

const completed = [];

async function check(name, task) {
  await task();
  completed.push(name);
  console.log(`✓ ${name}`);
}

function walk(directory) {
  return readdirSync(directory)
    .flatMap(name => {
      const absolute = path.join(directory, name);
      return statSync(absolute).isDirectory() ? walk(absolute) : [absolute];
    });
}

function assertFile(relativePath) {
  const absolute = path.join(EXTENSION_ROOT, relativePath);
  assert.ok(existsSync(absolute), `Missing extension file: ${relativePath}`);
}

function verifyHtmlReferencesFrom(manifestRoot, relativeHtmlPath) {
  const absoluteHtmlPath = path.join(manifestRoot, relativeHtmlPath);
  const html = readFileSync(absoluteHtmlPath, 'utf8');
  const baseDirectory = path.dirname(absoluteHtmlPath);

  for (const match of html.matchAll(/(?:src|href)=["']([^"'#?]+)["']/g)) {
    const reference = match[1];
    if (/^(?:https?:|data:)/.test(reference)) continue;
    assert.ok(
      existsSync(path.resolve(baseDirectory, reference)),
      `${relativeHtmlPath} references missing file: ${reference}`,
    );
  }
}

function verifyHtmlReferences(relativeHtmlPath) {
  verifyHtmlReferencesFrom(EXTENSION_ROOT, relativeHtmlPath);
}

function createServiceWorkerHarness() {
  const requests = [];
  const runtimeMessages = [];
  const tabMessages = [];
  const state = {
    storage: {
      aiProvider: 'anthropic',
      anthropicKey: 'anthropic-test-key',
      openCodeZenKey: 'zen-test-key',
      openCodeZenModel: 'deepseek-v4-flash-free',
      transcriptLanguage: 'ru',
    },
    activeTab: { id: 77, url: 'https://www.youtube.com/watch?v=test' },
    captureResponse: { ok: true },
    failOverlayStart: false,
    closeCount: 0,
    captureCount: 0,
    manifest: {
      background: {
        service_worker: 'realtime-factcheck/src/background/service-worker-ex.js',
      },
    },
  };

  function response(data, status = 200) {
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() { return data; },
    };
  }

  async function mockFetch(url, options = {}) {
    requests.push({ url: String(url), options });

    if (String(url).endsWith('/chat/completions')) {
      return response({ choices: [{ message: { content: '```json\n{"route":"chat"}\n```' } }] });
    }
    if (String(url).endsWith('/responses')) {
      return response({ output_text: '{"route":"responses"}' });
    }
    if (String(url).includes(':generateContent')) {
      return response({ candidates: [{ content: { parts: [{ text: '{"route":"google"}' }] } }] });
    }
    if (String(url).endsWith('/messages')) {
      return response({ content: [{ type: 'text', text: '{"route":"messages"}' }] });
    }
    if (String(url).includes('/api/serper')) {
      return response({ organic: [] });
    }
    return response({});
  }

  const chrome = {
    storage: {
      local: {
        get(_keys, callback) { callback({ ...state.storage }); },
      },
    },
    runtime: {
      lastError: null,
      onConnect: { addListener() {} },
      onMessage: { addListener() {} },
      onStartup: { addListener() {} },
      getContexts: async () => [],
      getManifest: () => state.manifest,
      getPlatformInfo: async () => ({ os: 'linux' }),
      getURL: relativePath => relativePath,
      async sendMessage(message) {
        runtimeMessages.push(message);
        if (message.type === 'START_CAPTURE') {
          state.captureCount += 1;
          return state.captureResponse;
        }
        return { ok: true };
      },
    },
    tabs: {
      query: async () => [state.activeTab],
      async sendMessage(tabId, message) {
        tabMessages.push({ tabId, message });
        if (state.failOverlayStart && message.type === 'START_FACTCHECK') {
          throw new Error('mock overlay injection failure');
        }
        return { ok: true };
      },
    },
    tabCapture: {
      getMediaStreamId(_options, callback) { callback('mock-stream-id'); },
    },
    offscreen: {
      createDocument: async () => {},
      async closeDocument() { state.closeCount += 1; },
    },
  };

  const context = vm.createContext({
    chrome,
    console: { log() {}, warn() {}, error() {} },
    fetch: mockFetch,
    URL,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
  });

  vm.runInContext(readFileSync(SERVICE_WORKER, 'utf8'), context, {
    filename: SERVICE_WORKER,
  });

  return {
    context,
    requests,
    runtimeMessages,
    tabMessages,
    state,
    evaluate(expression) {
      return vm.runInContext(expression, context);
    },
  };
}

await check('синтаксис JavaScript', async () => {
  const files = walk(EXTENSION_ROOT).filter(file => file.endsWith('.js'));
  assert.ok(files.length > 0, 'No JavaScript files found');

  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || `Syntax check failed: ${file}`);
  }
});

await check('Manifest V3 и ссылки на файлы', async () => {
  const manifest = JSON.parse(readFileSync(path.join(EXTENSION_ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.4.0');
  assert.equal(manifest.background.service_worker, 'src/background/service-worker-ex.js');
  assert.ok(manifest.host_permissions.includes('https://opencode.ai/zen/*'));

  assertFile(manifest.background.service_worker);
  assertFile(manifest.action.default_popup);
  Object.values(manifest.action.default_icon || {}).forEach(assertFile);
  Object.values(manifest.icons || {}).forEach(assertFile);
  for (const contentScript of manifest.content_scripts || []) {
    [...(contentScript.js || []), ...(contentScript.css || [])].forEach(assertFile);
  }

  verifyHtmlReferences(manifest.action.default_popup);
  verifyHtmlReferences('src/offscreen/offscreen.html');
  const offscreenHtml = readFileSync(
    path.join(EXTENSION_ROOT, 'src/offscreen/offscreen.html'),
    'utf8',
  );
  assert.match(offscreenHtml, /offscreen-ex\.js/);
});

await check('загрузка расширения из корня репозитория', async () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const nestedManifest = JSON.parse(
    readFileSync(path.join(EXTENSION_ROOT, 'manifest.json'), 'utf8'),
  );

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, nestedManifest.version);
  assert.equal(
    manifest.background.service_worker,
    'realtime-factcheck/src/background/service-worker-ex.js',
  );
  assert.ok(manifest.host_permissions.includes('https://opencode.ai/zen/*'));

  const assertRootFile = relativePath => {
    assert.ok(existsSync(path.join(ROOT, relativePath)), `Root manifest misses: ${relativePath}`);
  };
  assertRootFile(manifest.background.service_worker);
  assertRootFile(manifest.action.default_popup);
  Object.values(manifest.action.default_icon || {}).forEach(assertRootFile);
  Object.values(manifest.icons || {}).forEach(assertRootFile);
  for (const contentScript of manifest.content_scripts || []) {
    [...(contentScript.js || []), ...(contentScript.css || [])].forEach(assertRootFile);
  }

  verifyHtmlReferencesFrom(ROOT, manifest.action.default_popup);
  const offscreenPath = manifest.background.service_worker.replace(
    /\/background\/[^/]+$/,
    '/offscreen/offscreen.html',
  );
  assertRootFile(offscreenPath);

  const withoutPrefix = value => value.replace(/^realtime-factcheck\//, '');
  assert.equal(
    withoutPrefix(manifest.background.service_worker),
    nestedManifest.background.service_worker,
  );
  assert.equal(withoutPrefix(manifest.action.default_popup), nestedManifest.action.default_popup);
  assert.deepEqual(manifest.permissions, nestedManifest.permissions);
  assert.deepEqual(manifest.host_permissions, nestedManifest.host_permissions);
});

await check('DOM-контракт popup', async () => {
  const html = readFileSync(path.join(EXTENSION_ROOT, 'src/popup/popup.html'), 'utf8');
  const script = readFileSync(path.join(EXTENSION_ROOT, 'src/popup/popup.js'), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]));
  const requiredIds = [...script.matchAll(/getElementById\(["']([^"']+)["']\)/g)]
    .map(match => match[1]);

  requiredIds.forEach(id => assert.ok(htmlIds.has(id), `popup.js expects missing #${id}`));
  assert.match(html, /value=["']opencode-zen["']/);
  assert.match(html, /deepseek-v4-flash-free/);
});

const harness = createServiceWorkerHarness();

await check('offscreen-путь для корневого и вложенного manifest', async () => {
  assert.equal(
    harness.evaluate('getOffscreenDocumentPath()'),
    'realtime-factcheck/src/offscreen/offscreen.html',
  );
  harness.state.manifest.background.service_worker = 'src/background/service-worker-ex.js';
  assert.equal(
    harness.evaluate('getOffscreenDocumentPath()'),
    'src/offscreen/offscreen.html',
  );
  harness.state.manifest.background.service_worker =
    'realtime-factcheck/src/background/service-worker-ex.js';
});

await check('системные промпты и Unicode-дедупликация', async () => {
  const evaluatePrompt = harness.evaluate('EVALUATE_PROMPT');
  const groundedPrompt = harness.evaluate('GROUNDED_PROMPT');
  assert.ok(evaluatePrompt.length > 500);
  assert.ok(groundedPrompt.length > 500);
  assert.match(evaluatePrompt, /UNVERIFIABLE/);
  assert.match(groundedPrompt, /ONLY the provided web-search evidence/);

  harness.evaluate('recentClaims.clear()');
  assert.equal(harness.evaluate("isDuplicate('Экономика выросла на десять процентов')"), false);
  assert.equal(harness.evaluate("isDuplicate('Экономика выросла на десять процентов!')"), true);
});

await check('Anthropic Messages API', async () => {
  harness.evaluate("ANTHROPIC_KEY = 'anthropic-test-key'");
  const result = await harness.evaluate(
    "callAnthropic('claim', 'system', 'claude-test', 64, 0.2)",
  );
  const request = harness.requests.at(-1);
  const body = JSON.parse(request.options.body);

  assert.equal(result, '{"route":"messages"}');
  assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(request.options.headers['x-api-key'], 'anthropic-test-key');
  assert.equal(body.model, 'claude-test');
  assert.equal(body.temperature, 0.2);
});

await check('OpenCode Zen: Chat Completions', async () => {
  harness.evaluate("OPENCODE_ZEN_KEY = 'zen-test-key'");
  const result = await harness.evaluate(
    "callOpenCodeZen('claim', 'system', 'deepseek-v4-flash-free', 64, 0)",
  );
  const request = harness.requests.at(-1);
  const body = JSON.parse(request.options.body);

  assert.equal(result, '{"route":"chat"}');
  assert.equal(request.url, 'https://opencode.ai/zen/v1/chat/completions');
  assert.equal(request.options.headers.Authorization, 'Bearer zen-test-key');
  assert.equal(body.model, 'deepseek-v4-flash-free');
});

await check('OpenCode Zen: Anthropic Messages', async () => {
  const result = await harness.evaluate(
    "callOpenCodeZen('claim', 'system', 'claude-haiku-4-5', 64, 0)",
  );
  const request = harness.requests.at(-1);

  assert.equal(result, '{"route":"messages"}');
  assert.equal(request.url, 'https://opencode.ai/zen/v1/messages');
  assert.equal(request.options.headers['x-api-key'], 'zen-test-key');
});

await check('OpenCode Zen: OpenAI Responses', async () => {
  const result = await harness.evaluate(
    "callOpenCodeZen('claim', 'system', 'gpt-5.6-test', 64, 0.8)",
  );
  const request = harness.requests.at(-1);
  const body = JSON.parse(request.options.body);

  assert.equal(result, '{"route":"responses"}');
  assert.equal(request.url, 'https://opencode.ai/zen/v1/responses');
  assert.equal(body.instructions, 'system');
  assert.equal('temperature' in body, false);
});

await check('OpenCode Zen: Google generateContent', async () => {
  const result = await harness.evaluate(
    "callOpenCodeZen('claim', 'system', 'gemini-3-test', 64, 0.3)",
  );
  const request = harness.requests.at(-1);
  const body = JSON.parse(request.options.body);

  assert.equal(result, '{"route":"google"}');
  assert.equal(
    request.url,
    'https://opencode.ai/zen/v1/models/gemini-3-test:generateContent',
  );
  assert.equal(request.options.headers['x-goog-api-key'], 'zen-test-key');
  assert.equal(body.generationConfig.temperature, 0.3);
});

await check('выбор провайдера и модели', async () => {
  harness.evaluate(
    "AI_PROVIDER = 'opencode-zen'; OPENCODE_ZEN_MODEL = 'deepseek-v4-flash-free'",
  );
  const result = await harness.evaluate(
    "callAI('claim', 'system', { maxTokens: 32, temperature: 0 })",
  );
  assert.equal(result, '{"route":"chat"}');
});

await check('безопасный старт и откат захвата', async () => {
  harness.evaluate('stopFactCheck()');
  harness.state.storage.aiProvider = 'anthropic';
  harness.state.activeTab = { id: 77, url: 'https://www.youtube.com/watch?v=test' };
  harness.state.failOverlayStart = false;
  await harness.evaluate('startFactCheck()');
  assert.equal(harness.evaluate('isCapturing'), true);
  assert.ok(harness.runtimeMessages.some(message => message.type === 'START_CAPTURE'));
  assert.ok(harness.tabMessages.some(({ message }) => message.type === 'START_FACTCHECK'));
  harness.evaluate('stopFactCheck()');
  assert.equal(harness.evaluate('isCapturing'), false);

  const capturesBeforeUnsupportedPage = harness.state.captureCount;
  harness.state.activeTab = { id: 78, url: 'https://example.com/' };
  await assert.rejects(
    () => harness.evaluate('startFactCheck()'),
    /supported YouTube or Jubilee page/,
  );
  assert.equal(harness.state.captureCount, capturesBeforeUnsupportedPage);

  harness.state.activeTab = { id: 79, url: 'https://www.youtube.com/watch?v=rollback' };
  harness.state.failOverlayStart = true;
  const closesBeforeFailure = harness.state.closeCount;
  await assert.rejects(
    () => harness.evaluate('startFactCheck()'),
    /mock overlay injection failure/,
  );
  assert.equal(harness.evaluate('isCapturing'), false);
  assert.equal(harness.evaluate('activeTabId'), null);
  assert.ok(harness.state.closeCount > closesBeforeFailure);
  assert.equal(harness.runtimeMessages.at(-1).type, 'STOP_CAPTURE');
});

console.log(`\n${completed.length} проверок пройдено. Расширение готово к ручному smoke-тесту.`);
