const appShell        = document.querySelector('.app-shell');
const toggleBtn       = document.getElementById('toggleBtn');
const toggleLabel     = document.getElementById('toggleLabel');
const toggleSubtext   = document.getElementById('toggleSubtext');
const statusEl        = document.getElementById('status');
const statusTextEl    = document.getElementById('statusText');
const providerEl      = document.getElementById('providerSelect');
const providerNote    = document.getElementById('providerDescription');
const apiKeyEl        = document.getElementById('apiKey');
const apiKeyLabel     = document.getElementById('apiKeyLabel');
const keyVisibility   = document.getElementById('keyVisibilityBtn');
const zenModelEl      = document.getElementById('zenModel');
const zenModelField   = document.getElementById('zenModelField');
const modelTierChip   = document.getElementById('modelTierChip');
const keyHint         = document.getElementById('keyHint');
const keysSection     = document.getElementById('keysSection');
const activeSession   = document.getElementById('activeSession');
const activeProvider  = document.getElementById('activeProvider');
const activeLanguage  = document.getElementById('activeLanguage');
const languageEl      = document.getElementById('languageSelect');
const langFlagEl      = document.getElementById('langFlag');

const DEFAULT_ZEN_MODEL = 'deepseek-v4-flash-free';
const PROVIDERS = {
  anthropic: {
    keyStorage: 'anthropicKey',
    keyLabel: 'Anthropic API key',
    keyPlaceholder: 'sk-ant-...',
    displayName: 'Anthropic',
    description: 'Claude Haiku + Sonnet evidence pipeline',
  },
  'opencode-zen': {
    keyStorage: 'openCodeZenKey',
    keyLabel: 'OpenCode Zen API key',
    keyPlaceholder: 'Paste your Zen API key',
    displayName: 'OpenCode Zen',
    description: 'Use one Zen model for detection and verification',
  },
};

const LANGUAGES = {
  en: { flag: '🇺🇸', name: 'English' },
  es: { flag: '🇪🇸', name: 'Español' },
  fr: { flag: '🇫🇷', name: 'Français' },
  de: { flag: '🇩🇪', name: 'Deutsch' },
  it: { flag: '🇮🇹', name: 'Italiano' },
  pt: { flag: '🇧🇷', name: 'Português' },
  nl: { flag: '🇳🇱', name: 'Nederlands' },
  hi: { flag: '🇮🇳', name: 'हिन्दी' },
  ja: { flag: '🇯🇵', name: '日本語' },
  zh: { flag: '🇨🇳', name: '中文' },
  ar: { flag: '🇸🇦', name: 'العربية' },
  ko: { flag: '🇰🇷', name: '한국어' },
  ru: { flag: '🇷🇺', name: 'Русский' },
  pl: { flag: '🇵🇱', name: 'Polski' },
  sv: { flag: '🇸🇪', name: 'Svenska' },
  tr: { flag: '🇹🇷', name: 'Türkçe' },
};

let isActive = false;
let isStarting = false;
let currentProvider = 'anthropic';
const providerKeys = { anthropic: '', 'opencode-zen': '' };

function normalizeProvider(value) {
  return value === 'opencode-zen' ? 'opencode-zen' : 'anthropic';
}

function normalizeZenModel(value) {
  return String(value || '').trim().replace(/^opencode\//, '').replace(/^models\//, '');
}

function selectedLanguage() {
  return LANGUAGES[languageEl.value] || { flag: '🌐', name: languageEl.value || 'Auto' };
}

function updateLanguageUI() {
  const language = selectedLanguage();
  langFlagEl.textContent = language.flag;
  activeLanguage.textContent = language.name;
}

function updateModelTier() {
  const model = normalizeZenModel(zenModelEl.value);
  modelTierChip.hidden = !model.toLowerCase().endsWith('-free');
}

function updateActiveSummary() {
  activeProvider.textContent = PROVIDERS[currentProvider].displayName;
  updateLanguageUI();
}

function resetKeyVisibility() {
  apiKeyEl.type = 'password';
  keyVisibility.classList.remove('is-visible');
  keyVisibility.setAttribute('aria-label', 'Show API key');
  keyVisibility.title = 'Show API key';
}

function applyProviderUI() {
  const meta = PROVIDERS[currentProvider];
  appShell.dataset.provider = currentProvider;
  apiKeyLabel.textContent = meta.keyLabel;
  apiKeyEl.placeholder = meta.keyPlaceholder;
  providerNote.textContent = meta.description;
  zenModelField.hidden = currentProvider !== 'opencode-zen';
  updateModelTier();
  updateActiveSummary();
}

function showCurrentProviderKey() {
  apiKeyEl.value = providerKeys[currentProvider] || '';
  apiKeyEl.classList.toggle('saved', Boolean(apiKeyEl.value));
  resetKeyVisibility();
}

function persistCurrentProviderKey() {
  const value = apiKeyEl.value.trim();
  providerKeys[currentProvider] = value;
  chrome.storage.local.set({ [PROVIDERS[currentProvider].keyStorage]: value });
}

function isConfigurationValid() {
  if (!apiKeyEl.value.trim()) return false;
  return currentProvider !== 'opencode-zen' || Boolean(normalizeZenModel(zenModelEl.value));
}

function showHint(message, state = '') {
  keyHint.textContent = message;
  keyHint.className = 'field-note key-hint' + (state ? ` ${state}` : '');
}

function updateHint() {
  if (isActive) {
    toggleBtn.disabled = false;
    return;
  }

  const meta = PROVIDERS[currentProvider];
  if (!apiKeyEl.value.trim()) {
    showHint(`Enter your ${meta.displayName} key to continue.`);
  } else if (currentProvider === 'opencode-zen' && !normalizeZenModel(zenModelEl.value)) {
    showHint('Choose or enter an OpenCode Zen model ID.', 'error');
  } else {
    showHint(`${meta.displayName} is ready for this session.`, 'ok');
  }
  toggleBtn.disabled = !isConfigurationValid() || isStarting;
}

function setButtonLoading(loading) {
  isStarting = loading;
  toggleBtn.classList.toggle('loading', loading);
  if (loading) {
    toggleBtn.disabled = true;
    toggleLabel.textContent = 'Starting secure session…';
    toggleSubtext.textContent = 'Connecting transcription and AI';
  } else if (!isActive) {
    toggleLabel.textContent = 'Start live fact-check';
    toggleSubtext.textContent = 'Works on YouTube and Jubilee';
    updateHint();
  }
}

function setActive(active) {
  isActive = active;
  isStarting = false;
  toggleBtn.classList.remove('loading');
  toggleBtn.classList.toggle('active', active);
  statusEl.classList.toggle('active', active);
  statusTextEl.textContent = active ? 'Live' : 'Ready';
  keysSection.hidden = active;
  activeSession.hidden = !active;

  if (active) {
    toggleLabel.textContent = 'Stop fact-checking';
    toggleSubtext.textContent = 'Audio capture is active';
    toggleBtn.disabled = false;
    updateActiveSummary();
  } else {
    toggleLabel.textContent = 'Start live fact-check';
    toggleSubtext.textContent = 'Works on YouTube and Jubilee';
    updateHint();
  }
}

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
  if (data.transcriptLanguage && LANGUAGES[data.transcriptLanguage]) {
    languageEl.value = data.transcriptLanguage;
  }
  applyProviderUI();
  showCurrentProviderKey();
  updateLanguageUI();
  updateHint();
});

chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (response) => {
  if (response?.isCapturing) setActive(true);
});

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

keyVisibility.addEventListener('click', () => {
  const shouldShow = apiKeyEl.type === 'password';
  apiKeyEl.type = shouldShow ? 'text' : 'password';
  keyVisibility.classList.toggle('is-visible', shouldShow);
  keyVisibility.setAttribute('aria-label', shouldShow ? 'Hide API key' : 'Show API key');
  keyVisibility.title = shouldShow ? 'Hide API key' : 'Show API key';
});

zenModelEl.addEventListener('input', () => {
  updateModelTier();
  updateHint();
});

zenModelEl.addEventListener('change', () => {
  const model = normalizeZenModel(zenModelEl.value) || DEFAULT_ZEN_MODEL;
  zenModelEl.value = model;
  chrome.storage.local.set({ openCodeZenModel: model });
  updateModelTier();
  updateHint();
});

languageEl.addEventListener('change', () => {
  chrome.storage.local.set({ transcriptLanguage: languageEl.value });
  updateLanguageUI();
});

toggleBtn.addEventListener('click', async () => {
  if (isStarting) return;

  if (isActive) {
    chrome.runtime.sendMessage({ type: 'STOP_FACTCHECK' });
    setActive(false);
    return;
  }

  const apiKey = apiKeyEl.value.trim();
  if (!apiKey) {
    showHint(`Enter your ${PROVIDERS[currentProvider].displayName} API key.`, 'error');
    apiKeyEl.focus();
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

  setButtonLoading(true);
  await new Promise(resolve => chrome.storage.local.set(credentials, resolve));

  chrome.runtime.sendMessage({ type: 'START_FACTCHECK' }, (response) => {
    const runtimeError = chrome.runtime.lastError;
    if (!runtimeError && response?.ok) {
      apiKeyEl.classList.add('saved');
      setActive(true);
      return;
    }

    setButtonLoading(false);
    const errorMessage = runtimeError?.message || response?.error || 'Unknown error';
    showHint(`Could not start: ${errorMessage}`, 'error');
  });
});
