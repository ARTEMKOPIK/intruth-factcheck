// popup.js

const toggleBtn     = document.getElementById('toggleBtn');
const statusEl      = document.getElementById('status');
const providerEl    = document.getElementById('providerSelect');
const apiKeyEl      = document.getElementById('apiKey');
const apiKeyLabel   = document.getElementById('apiKeyLabel');
const zenModelEl    = document.getElementById('zenModel');
const zenModelField = document.getElementById('zenModelField');
const keyHint       = document.getElementById('keyHint');
const keysSection   = document.getElementById('keysSection');
const languageEl    = document.getElementById('languageSelect');
const langFlagEl    = document.getElementById('langFlag');

const DEFAULT_ZEN_MODEL = 'deepseek-v4-flash-free';
const PROVIDERS = {
  anthropic: {
    keyStorage: 'anthropicKey',
    keyLabel: 'Anthropic API Key',
    keyPlaceholder: 'sk-ant-...',
    displayName: 'Anthropic',
  },
  'opencode-zen': {
    keyStorage: 'openCodeZenKey',
    keyLabel: 'OpenCode Zen API Key',
    keyPlaceholder: 'OpenCode Zen key',
    displayName: 'OpenCode Zen',
  },
};

const LANG_FLAGS = {
  en: '🇺🇸', es: '🇪🇸', fr: '🇫🇷', de: '🇩🇪', it: '🇮🇹',
  pt: '🇧🇷', nl: '🇳🇱', hi: '🇮🇳', ja: '🇯🇵', zh: '🇨🇳',
  ar: '🇸🇦', ko: '🇰🇷', ru: '🇷🇺', pl: '🇵🇱', sv: '🇸🇪', tr: '🇹🇷',
};

function updateFlag() {
  langFlagEl.textContent = LANG_FLAGS[languageEl.value] || '🌐';
}

function normalizeProvider(value) {
  return value === 'opencode-zen' ? 'opencode-zen' : 'anthropic';
}

function normalizeZenModel(value) {
  return String(value || '').trim().replace(/^opencode\//, '').replace(/^models\//, '');
}

let isActive = false;
let currentProvider = 'anthropic';
const providerKeys = { anthropic: '', 'opencode-zen': '' };

function applyProviderUI() {
  const meta = PROVIDERS[currentProvider];
  apiKeyLabel.textContent = meta.keyLabel;
  apiKeyEl.placeholder = meta.keyPlaceholder;
  zenModelField.style.display = currentProvider === 'opencode-zen' ? 'flex' : 'none';
}

function showCurrentProviderKey() {
  apiKeyEl.value = providerKeys[currentProvider] || '';
  apiKeyEl.classList.toggle('saved', Boolean(apiKeyEl.value));
}

function persistCurrentProviderKey() {
  const value = apiKeyEl.value.trim();
  providerKeys[currentProvider] = value;
  chrome.storage.local.set({ [PROVIDERS[currentProvider].keyStorage]: value });
}

// ── Load saved provider, keys and language ────────────────────────────────────────

chrome.storage.local.get([
  'aiProvider',
  'anthropicKey',
  'openCodeZenKey',
  'openCodeZenModel',
  'transcriptLanguage',
], (data) => {
  currentProvider = normalizeProvider(data.aiProvider);
  providerEl.value = currentProvider;
  providerKeys.anthropic = data.anthropicKey || '';
  providerKeys['opencode-zen'] = data.openCodeZenKey || '';
  zenModelEl.value = normalizeZenModel(data.openCodeZenModel) || DEFAULT_ZEN_MODEL;
  if (data.transcriptLanguage) languageEl.value = data.transcriptLanguage;
  applyProviderUI();
  showCurrentProviderKey();
  updateFlag();
  updateHint();
});

// ── Save provider credentials ──────────────────────────────────────────────────

providerEl.addEventListener('change', () => {
  persistCurrentProviderKey();
  currentProvider = normalizeProvider(providerEl.value);
  chrome.storage.local.set({ aiProvider: currentProvider });
  applyProviderUI();
  showCurrentProviderKey();
  updateHint();
});

apiKeyEl.addEventListener('input', () => {
  providerKeys[currentProvider] = apiKeyEl.value.trim();
  apiKeyEl.classList.remove('saved');
  updateHint();
});

apiKeyEl.addEventListener('change', () => {
  persistCurrentProviderKey();
  apiKeyEl.classList.toggle('saved', Boolean(apiKeyEl.value.trim()));
  updateHint();
});

zenModelEl.addEventListener('input', updateHint);
zenModelEl.addEventListener('change', () => {
  const model = normalizeZenModel(zenModelEl.value) || DEFAULT_ZEN_MODEL;
  zenModelEl.value = model;
  chrome.storage.local.set({ openCodeZenModel: model });
  updateHint();
});

// ── Save language on change ─────────────────────────────────────────────────

languageEl.addEventListener('change', () => {
  chrome.storage.local.set({ transcriptLanguage: languageEl.value });
  updateFlag();
});

function updateHint() {
  const meta = PROVIDERS[currentProvider];
  if (!apiKeyEl.value.trim()) {
    keyHint.textContent = `Enter your ${meta.displayName} API key to start.`;
    keyHint.className = 'key-hint';
    toggleBtn.disabled = !isActive;
  } else if (currentProvider === 'opencode-zen' && !normalizeZenModel(zenModelEl.value)) {
    keyHint.textContent = 'Enter an OpenCode Zen model ID.';
    keyHint.className = 'key-hint error';
    toggleBtn.disabled = !isActive;
  } else {
    keyHint.textContent = `${meta.displayName} key saved.`;
    keyHint.className = 'key-hint ok';
    toggleBtn.disabled = false;
  }
}

// ── Status ───────────────────────────────────────────────────────────────────────────────

chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (res) => {
  if (res?.isCapturing) setActive(true);
});

function setActive(active) {
  isActive = active;
  toggleBtn.textContent = active ? 'Stop Fact-Checking' : 'Start Fact-Checking';
  toggleBtn.className = 'toggle-btn' + (active ? ' active' : '');
  statusEl.textContent = active ? 'Live • Fact-checking active' : 'Inactive';
  statusEl.className = 'status' + (active ? ' active' : '');
  keysSection.style.display = active ? 'none' : 'flex';
  if (!active) updateHint();
}

// ── Toggle ──────────────────────────────────────────────────────────────────────────────────

toggleBtn.addEventListener('click', async () => {
  if (isActive) {
    chrome.runtime.sendMessage({ type: 'STOP_FACTCHECK' });
    setActive(false);
    return;
  }

  const apiKey = apiKeyEl.value.trim();
  if (!apiKey) {
    keyHint.textContent = `Please enter your ${PROVIDERS[currentProvider].displayName} API key.`;
    keyHint.className = 'key-hint error';
    return;
  }

  const zenModel = normalizeZenModel(zenModelEl.value) || DEFAULT_ZEN_MODEL;
  providerKeys[currentProvider] = apiKey;
  zenModelEl.value = zenModel;

  const credentials = {
    aiProvider: currentProvider,
    transcriptLanguage: languageEl.value,
    openCodeZenModel: zenModel,
    [PROVIDERS[currentProvider].keyStorage]: apiKey,
  };
  await new Promise(resolve => chrome.storage.local.set(credentials, resolve));

  chrome.runtime.sendMessage({ type: 'START_FACTCHECK' }, (res) => {
    if (res?.ok) {
      apiKeyEl.classList.add('saved');
      setActive(true);
    } else {
      keyHint.textContent = 'Failed to start: ' + (res?.error || 'unknown error');
      keyHint.className = 'key-hint error';
    }
  });
});
