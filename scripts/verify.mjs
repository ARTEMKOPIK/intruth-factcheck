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
const POPUP_SCRIPT = path.join(EXTENSION_ROOT, 'src/popup/popup.js');
const SESSION_EXPORT = path.join(EXTENSION_ROOT, 'src/content/session-export.js');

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

function assertBalancedCss(css, name) {
  const openings = (css.match(/{/g) || []).length;
  const closings = (css.match(/}/g) || []).length;
  assert.equal(openings, closings, `${name} has unbalanced CSS blocks`);
}

function createPopupHarness() {
  const elementIds = [
    'toggleBtn', 'toggleLabel', 'toggleSubtext', 'status', 'statusText',
    'providerSelect', 'providerDescription', 'apiKey', 'apiKeyLabel',
    'keyVisibilityBtn', 'zenModel', 'zenModelField', 'modelTierChip',
    'keyHint', 'keysSection', 'activeSession', 'activeProvider',
    'activeLanguage', 'languageSelect', 'langFlag',
  ];

  function createElement(id = '') {
    const classes = new Set();
    const listeners = new Map();
    const element = {
      id,
      value: '',
      type: id === 'apiKey' ? 'password' : '',
      hidden: false,
      disabled: false,
      textContent: '',
      className: '',
      placeholder: '',
      title: '',
      dataset: {},
      attributes: {},
      focused: false,
      classList: {
        add(...names) { names.forEach(name => classes.add(name)); },
        remove(...names) { names.forEach(name => classes.delete(name)); },
        toggle(name, force) {
          const enabled = force === undefined ? !classes.has(name) : Boolean(force);
          if (enabled) classes.add(name); else classes.delete(name);
          return enabled;
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(listener);
      },
      dispatch(type) {
        for (const listener of listeners.get(type) || []) listener({ currentTarget: this });
      },
      focus() { this.focused = true; },
    };
    return element;
  }

  const elements = Object.fromEntries(elementIds.map(id => [id, createElement(id)]));
  const appShell = createElement('appShell');
  elements.providerSelect.value = 'anthropic';
  elements.languageSelect.value = 'en';

  const storage = {
    aiProvider: 'opencode-zen',
    anthropicKey: 'anthropic-test-key',
    openCodeZenKey: 'zen-test-key',
    openCodeZenModel: 'deepseek-v4-flash-free',
    transcriptLanguage: 'ru',
  };

  const chrome = {
    storage: {
      local: {
        get(_keys, callback) { callback({ ...storage }); },
        set(values, callback) {
          Object.assign(storage, values);
          if (callback) callback();
        },
      },
    },
    runtime: {
      lastError: null,
      sendMessage(message, callback) {
        if (message.type === 'GET_STATUS' && callback) callback({ isCapturing: true });
      },
    },
  };

  const context = vm.createContext({
    chrome,
    document: {
      getElementById(id) { return elements[id] || null; },
      querySelector(selector) { return selector === '.app-shell' ? appShell : null; },
    },
  });

  vm.runInContext(readFileSync(POPUP_SCRIPT, 'utf8'), context, { filename: POPUP_SCRIPT });
  return { appShell, elements, storage };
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
    failContentInjection: false,
    closeCount: 0,
    captureCount: 0,
    readyTabs: new Set(),
    injectedCss: [],
    injectedScripts: [],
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
        if (message.type === 'PING_FACTCHECK') {
          if (!state.readyTabs.has(tabId)) {
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          return { ready: true };
        }
        if (state.failOverlayStart && message.type === 'START_FACTCHECK') {
          throw new Error('mock overlay injection failure');
        }
        return { ok: true };
      },
    },
    scripting: {
      async insertCSS(details) {
        if (state.failContentInjection) throw new Error('mock protected page');
        state.injectedCss.push(details);
      },
      async executeScript(details) {
        if (state.failContentInjection) throw new Error('mock protected page');
        state.injectedScripts.push(details);
        state.readyTabs.add(details.target.tabId);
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
  assert.equal(manifest.version, '2.1.0');
  assert.equal(manifest.background.service_worker, 'src/background/service-worker-ex.js');
  assert.ok(manifest.host_permissions.includes('https://opencode.ai/zen/*'));
  assert.ok(manifest.permissions.includes('scripting'));
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.host_permissions.includes('<all_urls>'), false);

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
  assert.ok(manifest.permissions.includes('scripting'));
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.host_permissions.includes('<all_urls>'), false);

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

await check('дизайн-система и иконки InTruth 2.0', async () => {
  const popupCss = readFileSync(path.join(EXTENSION_ROOT, 'src/popup/popup.css'), 'utf8');
  const overlayCss = readFileSync(path.join(EXTENSION_ROOT, 'src/content/overlay.css'), 'utf8');
  const overlayScript = readFileSync(path.join(EXTENSION_ROOT, 'src/content/overlay.js'), 'utf8');
  const reportScript = readFileSync(SESSION_EXPORT, 'utf8');

  assertBalancedCss(popupCss, 'popup.css');
  assertBalancedCss(overlayCss, 'overlay.css');
  assert.doesNotMatch(popupCss + overlayCss, /@import|url\(\s*["']?https?:/i);

  for (const selector of ['.active-session', '.privacy-note', '.primary-action.loading']) {
    assert.ok(popupCss.includes(selector), `popup.css misses ${selector}`);
  }
  for (const selector of ['.rtfc-session-overview', '.rtfc-verdict--pending', '.rtfc-panel-footer']) {
    assert.ok(overlayCss.includes(selector), `overlay.css misses ${selector}`);
  }
  for (const id of ['rtfc-claim-count', 'rtfc-verdict-count', 'rtfc-settings-drawer']) {
    assert.ok(overlayScript.includes(`id="${id}"`), `overlay markup misses #${id}`);
  }
  assert.match(overlayScript, /PING_FACTCHECK/);
  assert.match(overlayScript, /sendResponse\(\{ ready: true \}\)/);
  assert.match(reportScript, /Fact-check summary/);
  assert.match(reportScript, /@media print/);

  for (const size of [16, 48, 128]) {
    const png = readFileSync(path.join(EXTENSION_ROOT, `assets/icon${size}.png`));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
  const iconSvg = readFileSync(path.join(EXTENSION_ROOT, 'assets/icon.svg'), 'utf8');
  assert.match(iconSvg, /viewBox="0 0 128 128"/);
  assert.match(iconSvg, /linearGradient/);
  const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const readmeHero = readFileSync(path.join(EXTENSION_ROOT, 'assets/readme-hero.svg'), 'utf8');
  assert.match(readme, /assets\/readme-hero\.svg/);
  assert.match(readmeHero, /viewBox="0 0 1200 620"/);
});

await check('состояния popup и активная сессия', async () => {
  const { appShell, elements } = createPopupHarness();

  assert.equal(appShell.dataset.provider, 'opencode-zen');
  assert.equal(elements.providerSelect.value, 'opencode-zen');
  assert.equal(elements.apiKey.value, 'zen-test-key');
  assert.equal(elements.zenModelField.hidden, false);
  assert.equal(elements.modelTierChip.hidden, false);
  assert.equal(elements.langFlag.textContent, '🇷🇺');
  assert.equal(elements.activeLanguage.textContent, 'Русский');
  assert.equal(elements.keysSection.hidden, true);
  assert.equal(elements.activeSession.hidden, false);
  assert.equal(elements.statusText.textContent, 'Live');
  assert.equal(elements.toggleLabel.textContent, 'Stop fact-checking');
  assert.equal(elements.toggleBtn.disabled, false, 'stop button must stay enabled');

  elements.keyVisibilityBtn.dispatch('click');
  assert.equal(elements.apiKey.type, 'text');
  assert.equal(elements.keyVisibilityBtn.attributes['aria-label'], 'Hide API key');
});

await check('автономный и безопасный HTML-отчёт', async () => {
  let exportedBlob = null;
  let clicked = false;
  const link = { href: '', download: '', click() { clicked = true; } };
  const escapeHtml = value => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const context = vm.createContext({
    Blob,
    console: { log() {}, warn() {}, error() {} },
    document: {
      title: '<Demo & Debate>',
      createElement(tag) {
        assert.equal(tag, 'a');
        return link;
      },
    },
    escapeHtml,
    alert(message) { throw new Error(`Unexpected alert: ${message}`); },
    URL: {
      createObjectURL(blob) { exportedBlob = blob; return 'blob:report'; },
      revokeObjectURL() {},
    },
    setTimeout(callback) { callback(); },
  });

  vm.runInContext(readFileSync(SESSION_EXPORT, 'utf8'), context, {
    filename: SESSION_EXPORT,
  });
  vm.runInContext(`
    startSession();
    logVerdict({
      claim: 'A claim <with context>', verdict: 'TRUE', confidence: 'HIGH',
      explanation: 'Supported by evidence.', speaker_confidence: 'MEDIUM',
      speaker_confidence_explanation: 'Measured language.', speaker: 'Alex',
      sources: ['https://example.com/evidence?x=1&y=2', 'javascript:alert(1)']
    });
    exportPDF();
  `, context);

  assert.equal(clicked, true);
  assert.ok(exportedBlob);
  assert.match(link.download, /^intruth-report-\d{4}-\d{2}-\d{2}\.html$/);
  const reportHtml = await exportedBlob.text();
  assert.match(reportHtml, /Fact-check summary/);
  assert.match(reportHtml, /&lt;Demo &amp; Debate&gt;/);
  assert.match(reportHtml, /class="source-text">javascript:alert\(1\)<\/span>/);
  assert.doesNotMatch(reportHtml, /href="javascript:/i);
  assert.match(reportHtml, /@media print/);
});

const harness = createServiceWorkerHarness();

await check('пути ресурсов для корневого и вложенного manifest', async () => {
  assert.equal(
    harness.evaluate('getOffscreenDocumentPath()'),
    'realtime-factcheck/src/offscreen/offscreen.html',
  );
  assert.equal(
    harness.evaluate("getExtensionResourcePath('src/content/overlay.css')"),
    'realtime-factcheck/src/content/overlay.css',
  );
  harness.state.manifest.background.service_worker = 'src/background/service-worker-ex.js';
  assert.equal(
    harness.evaluate('getOffscreenDocumentPath()'),
    'src/offscreen/offscreen.html',
  );
  assert.equal(
    harness.evaluate("getExtensionResourcePath('src/content/overlay.css')"),
    'src/content/overlay.css',
  );
  harness.state.manifest.background.service_worker =
    'realtime-factcheck/src/background/service-worker-ex.js';
  assert.equal(harness.evaluate("isInjectableTabUrl('https://example.com/video')"), true);
  assert.equal(harness.evaluate("isInjectableTabUrl('http://localhost:3000')"), true);
  assert.equal(harness.evaluate("isInjectableTabUrl('chrome://extensions')"), false);
  assert.equal(harness.evaluate("isInjectableTabUrl('file:///tmp/video.html')"), false);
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

await check('любые видеосайты, динамическая загрузка и безопасный откат', async () => {
  harness.evaluate('stopFactCheck()');
  harness.state.storage.aiProvider = 'anthropic';
  harness.state.activeTab = { id: 77, url: 'https://www.youtube.com/watch?v=test' };
  harness.state.failOverlayStart = false;
  await harness.evaluate('startFactCheck()');
  assert.equal(harness.evaluate('isCapturing'), true);
  assert.ok(harness.runtimeMessages.some(message => message.type === 'START_CAPTURE'));
  assert.ok(harness.tabMessages.some(({ message }) => message.type === 'START_FACTCHECK'));
  assert.deepEqual(
    Array.from(harness.state.injectedCss.at(-1).files),
    ['realtime-factcheck/src/content/overlay.css'],
  );
  assert.deepEqual(
    Array.from(harness.state.injectedScripts.at(-1).files),
    [
      'realtime-factcheck/src/content/lexical-features.js',
      'realtime-factcheck/src/content/session-export.js',
      'realtime-factcheck/src/content/overlay.js',
    ],
  );
  harness.evaluate('stopFactCheck()');
  assert.equal(harness.evaluate('isCapturing'), false);

  harness.state.activeTab = { id: 78, url: 'https://video.example.com/watch/debate' };
  await harness.evaluate('startFactCheck()');
  assert.equal(harness.evaluate('isCapturing'), true);
  assert.ok(harness.state.readyTabs.has(78));
  harness.evaluate('stopFactCheck()');

  harness.state.manifest.background.service_worker = 'src/background/service-worker-ex.js';
  harness.state.activeTab = { id: 79, url: 'http://media.example.org/live' };
  await harness.evaluate('startFactCheck()');
  assert.deepEqual(
    Array.from(harness.state.injectedCss.at(-1).files),
    ['src/content/overlay.css'],
  );
  assert.deepEqual(
    Array.from(harness.state.injectedScripts.at(-1).files),
    [
      'src/content/lexical-features.js',
      'src/content/session-export.js',
      'src/content/overlay.js',
    ],
  );
  harness.evaluate('stopFactCheck()');
  harness.state.manifest.background.service_worker =
    'realtime-factcheck/src/background/service-worker-ex.js';

  const capturesBeforeProtectedPage = harness.state.captureCount;
  harness.state.activeTab = { id: 80, url: 'chrome://extensions/' };
  await assert.rejects(
    () => harness.evaluate('startFactCheck()'),
    /regular HTTP or HTTPS page/,
  );
  assert.equal(harness.state.captureCount, capturesBeforeProtectedPage);

  harness.state.activeTab = { id: 81, url: 'https://protected.example.com/video' };
  harness.state.failContentInjection = true;
  await assert.rejects(
    () => harness.evaluate('startFactCheck()'),
    /browser-protected page/,
  );
  assert.equal(harness.state.captureCount, capturesBeforeProtectedPage);
  harness.state.failContentInjection = false;

  harness.state.activeTab = { id: 82, url: 'https://www.youtube.com/watch?v=rollback' };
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
