// overlay.js

console.log('[overlay] content script loaded');

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Settings ─────────────────────────────────────────────────────────────────
const DEFAULT_SETTINGS = {
  panelSize:     'medium',
  fontSize:      'normal',
  verdictFilter: 'all',
};
let settings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  chrome.storage.local.get(['intruthSettings'], (data) => {
    if (data.intruthSettings) settings = { ...DEFAULT_SETTINGS, ...data.intruthSettings };
    applySettings();
  });
}

function saveSettings() {
  chrome.storage.local.set({ intruthSettings: settings });
  applySettings();
}

function applySettings() {
  if (!panel) return;
  panel.dataset.size     = settings.panelSize;
  panel.dataset.fontSize = settings.fontSize;
}

function shouldShowVerdict(verdict) {
  if (settings.verdictFilter === 'all') return true;
  if (settings.verdictFilter === 'flagged') return verdict === 'FALSE' || verdict === 'MISLEADING';
  if (settings.verdictFilter === 'accurate') return verdict === 'TRUE' || verdict === 'SUBSTANTIALLY TRUE';
  return true;
}

let panel = null;
let transcriptFeedEl = null;
let transcriptContentEl = null;
let interimEl = null;
let claimFeedEl = null;
let verdictListEl = null;
let transcriptCollapsed = false;
const pendingCards    = new Map();
const pendingCardTimes = new Map();

// expire pending cards after 90 seconds
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [key, time] of pendingCardTimes) {
    if (now - time > 90000) {
      const card = pendingCards.get(key);
      if (card) {
        card.classList.remove('rtfc-verdict--pending');
        card.classList.add('rtfc-verdict--expired');
        const verifying = card.querySelector('.rtfc-verifying');
        if (verifying) verifying.textContent = '⚠ unverified';
      }
      pendingCards.delete(key);
      pendingCardTimes.delete(key);
      changed = true;
    }
  }
  if (changed) updateSessionCounts();
}, 15000);

let lastTranscriptTimestamp = '';
const sentenceTimestamps   = [];
const MAX_TIMESTAMP_BUFFER = 10;

// mirror service worker window counter to snapshot timestamps at window boundaries
const WINDOW_SIZE_MIRROR = 4;
let overlaySentenceCount = 0;
const windowBoundaryTimestamps = new Map(); // windowIndex → timestamp

// ── Speaker state ────────────────────────────────────────────────────────────
let speakers = [];

// ── Speaker colors ────────────────────────────────────────────────────────────
const SPEAKER_COLORS = [
  '#3b82f6',
  '#ef4444',
  '#f59e0b',
  '#10b981',
  '#8b5cf6',
  '#f97316',
];
const speakerColorMap = new Map();

function getSpeakerColor(name) {
  if (!speakerColorMap.has(name)) {
    const idx = speakerColorMap.size % SPEAKER_COLORS.length;
    speakerColorMap.set(name, SPEAKER_COLORS[idx]);
  }
  return speakerColorMap.get(name);
}

// ── Speaker parsing ───────────────────────────────────────────────────────────
const SPEAKER_PARSE_NOISE = new Set(['debate','presidential','vp','vice','2024','2023','2022','2021','2020','2019','2016','surrounded','tonight','live','full','official']);

function parseSpeakersFromTitle(title) {
  if (!title) return [];
  const clean = title.split('|')[0].trim();

  // 'N role vs N role' — e.g. '1 Liberal vs 20 Conservatives'
  const roleMatch = clean.match(/(\d+)\s+([a-z]+(?:\s+[a-z]+)?)\s+(?:vs?\.?|versus)\s+(\d+)\s+([a-z]+(?:\s+[a-z]+)?)/i);
  if (roleMatch) {
    const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
    return [cap(roleMatch[2]), cap(roleMatch[4])];
  }

  // 'Name vs N Description' — second side starts with digit, e.g. 'Dean Withers vs 20 MAGA Women'
  const nameVsGroupMatch = clean.match(/([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:vs?\.?|versus)\s+(\d+)\s+(.+)/i);
  if (nameVsGroupMatch) {
    const name = nameVsGroupMatch[1].trim().split(' ').pop();
    const groupWords = nameVsGroupMatch[3].trim().split(/\s+/);
    const group = groupWords.filter(w => !SPEAKER_PARSE_NOISE.has(w.toLowerCase())).pop() || groupWords.pop();
    return [name, group];
  }

  // split on vs/and — take last non-noise capitalized word from each side
  const vsSplit = clean.split(/\s+(?:vs?\.?|versus|and|&)\s+/i);
  if (vsSplit.length >= 2) {
    const lastName = part => {
      const words = part.trim().split(/\s+/);
      for (let i = words.length - 1; i >= 0; i--) {
        if (/^[A-Z]/.test(words[i]) && !SPEAKER_PARSE_NOISE.has(words[i].toLowerCase())) return words[i];
      }
      return null;
    };
    const a = lastName(vsSplit[0]);
    const b = lastName(vsSplit[1]);
    if (a && b) return [a, b];
  }

  return [];
}

let lastActiveSpeaker = null; // track most recently labeled speaker

function normalizeSpeakerName(name) {
  if (!name) return name;
  // if name matches a known speaker's last name or full name, return the canonical last name
  for (const speaker of speakers) {
    const lastName = speaker.trim().split(' ').pop().toLowerCase();
    if (name.toLowerCase() === speaker.toLowerCase()) return speaker; // exact match
    if (name.toLowerCase().includes(lastName)) return speaker;        // last name match
  }
  return name; // unknown speaker — return as-is
}

function getClaimSpeaker(claimText) {
  if (!speakers.length) return 'Other';
  const lower = claimText.toLowerCase();

  // direct name match
  for (const speaker of speakers) {
    if (lower.includes(speaker.toLowerCase())) return speaker;
  }

  // partial name match (handles "Vice President Harris" → "Harris")
  for (const speaker of speakers) {
    const parts = speaker.toLowerCase().split(' ');
    if (parts.some(p => p.length > 3 && lower.includes(p))) return speaker;
  }

  // fallback: use last active speaker for vague references
  if (lastActiveSpeaker) return lastActiveSpeaker;

  return 'Other';
}

// ── Speaker ID confirmation ──────────────────────────────────────────────────

const confirmedSpeakerMap = {}; // { speakerId: 'Harris' }
const pendingSpeakerIds   = new Set(); // IDs waiting for confirmation
const seenSpeakers        = new Map(); // { speakerId: sampleText } — for re-firing banners

function showSpeakerBanner(speakerId, sample) {
  const sid = String(speakerId);
  if (sample) seenSpeakers.set(sid, sample);
  if (pendingSpeakerIds.has(sid)) return;
  if (sid in confirmedSpeakerMap) return;
  // if speakers not yet parsed from title, retry once after 1s
  if (!speakers.length) {
    setTimeout(() => showSpeakerBanner(speakerId, sample), 1000);
    return;
  }
  pendingSpeakerIds.add(sid);

  const banner = document.createElement('div');
  banner.className = 'rtfc-speaker-banner';
  banner.innerHTML =
    '<div class="rtfc-speaker-banner-head">' +
      '<span class="rtfc-speaker-banner-icon">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M5.5 10.5V11a6.5 6.5 0 0 0 13 0v-.5M12 17.5V21M9.5 21h5"/></svg>' +
      '</span>' +
      '<div><div class="rtfc-speaker-banner-text">New voice detected</div>' +
      '<div class="rtfc-speaker-banner-subtext">Assign this voice to a speaker</div></div>' +
    '</div>' +
    '<div class="rtfc-speaker-banner-sample">“' + escapeHtml(sample) + '…”</div>' +
    '<div class="rtfc-speaker-banner-buttons">' +
      speakers.map(name =>
        '<button class="rtfc-speaker-banner-btn" data-name="' + escapeHtml(name) + '" data-id="' + sid + '">' + escapeHtml(name) + '</button>'
      ).join('') +
      '<button class="rtfc-speaker-banner-btn rtfc-speaker-banner-btn--skip" data-id="' + sid + '">Not now</button>' +
    '</div>';

  banner.querySelectorAll('.rtfc-speaker-banner-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.name;
      const id   = btn.dataset.id; // already a string — matches confirmedSpeakerMap keys
      if (name) {
        confirmedSpeakerMap[id] = name;
        chrome.runtime.sendMessage({
          type: 'SPEAKER_NAMES',
          speakerIdToName: { [id]: name },
        });
      }
      pendingSpeakerIds.delete(id);
      if (!name) confirmedSpeakerMap[id] = null;
      banner.remove();
      // retroactively tag all existing grounded cards now that we have more info
      retryTagAllCards();
    });
  });

  // insert above verdicts
  const verdictsSection = panel?.querySelector('#rtfc-verdicts-section');
  if (verdictsSection) verdictsSection.insertAdjacentElement('beforebegin', banner);
}

// ── Speaker confirmation state ───────────────────────────────────────────────

function getSpeakerNameForCard(result) {
  const sid = result.dominantSpeakerId;
  if (sid === null || sid === undefined) return null;
  const confirmed = confirmedSpeakerMap[String(sid)];
  if (confirmed) return normalizeSpeakerName(confirmed);
  return null;
}
function retryTagAllCards() {
  if (!verdictListEl) return;
  verdictListEl.querySelectorAll('.rtfc-verdict:not(.rtfc-verdict--pending)').forEach(card => {
    if (!card._resultData) return;
    const name = getSpeakerNameForCard(card._resultData);
    if (!name) return;
    let tag = card.querySelector('.rtfc-speaker-tag');
    if (tag) {
      tag.textContent = name;
      tag.style.setProperty('--speaker-color', getSpeakerColor(name));
    } else {
      const color = getSpeakerColor(name);
      tag = document.createElement('div');
      tag.className = 'rtfc-speaker-tag';
      tag.style.setProperty('--speaker-color', color);
      tag.textContent = name;
      card.insertBefore(tag, card.firstChild);
    }
  });
}

// ── Speaker editor ───────────────────────────────────────────────────────────

function sendSpeakerMap() {
  // Deepgram speaker IDs are assigned in order of first appearance
  // We map ID 0 → speakers[0], ID 1 → speakers[1], etc.
  const speakerIdToName = {};
  speakers.forEach((name, i) => { speakerIdToName[i] = name; });
  chrome.runtime.sendMessage({ type: 'SPEAKER_NAMES', speakerIdToName });
}

function renderSpeakerEditor() {
  const el = panel?.querySelector('#rtfc-speaker-editor');
  if (!el || !speakers.length) return;

  el.innerHTML = speakers.map((name, i) => {
    const color = getSpeakerColor(name);
    return '<span class="rtfc-speaker-chip" style="border-color:' + color + ';color:' + color + '" data-idx="' + i + '">' +
      '<input class="rtfc-speaker-chip-input" value="' + escapeHtml(name) + '" data-idx="' + i + '" style="color:' + color + '" />' +
    '</span>';
  }).join('');

  el.querySelectorAll('.rtfc-speaker-chip-input').forEach(input => {
    input.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx);
      const oldName = speakers[idx];
      const newName = e.target.value.trim() || oldName;
      if (newName === oldName) return;

      // update color map
      if (speakerColorMap.has(oldName)) {
        speakerColorMap.set(newName, speakerColorMap.get(oldName));
        speakerColorMap.delete(oldName);
      }

      speakers[idx] = newName;
      e.target.style.color = getSpeakerColor(newName);
      e.target.closest('.rtfc-speaker-chip').style.borderColor = getSpeakerColor(newName);
      e.target.closest('.rtfc-speaker-chip').style.color = getSpeakerColor(newName);
      sendSpeakerMap();
      chrome.runtime.sendMessage({ type: 'RESET_SPEAKERS' }).catch(() => {});

      // re-fire banners for ALL seen speakers with updated button names
      // don't skip confirmed ones — user may have clicked wrong name before editing chip
      seenSpeakers.forEach((sample, sid) => {
        panel?.querySelectorAll('.rtfc-speaker-banner').forEach(b => {
          if (b.querySelector(`[data-id="${sid}"]`)) b.remove();
        });
        delete confirmedSpeakerMap[sid];
        pendingSpeakerIds.delete(sid);
        showSpeakerBanner(sid, sample);
      });

      retryTagAllCards();
    });
    // select all on focus for easy editing
    input.addEventListener('focus', e => e.target.select());
  });
}

// ── Error toast ──────────────────────────────────────────────────────────────

function showError(message) {
  if (!panel) return;
  const existing = panel.querySelector('.rtfc-error-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.className = 'rtfc-error-toast';
  toast.innerHTML =
    '<span class="rtfc-error-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8v5M12 17h.01"/><path d="M10.3 3.8 2.2 18a2 2 0 0 0 1.8 3h16a2 2 0 0 0 1.8-3L13.7 3.8a2 2 0 0 0-3.4 0Z"/></svg></span>' +
    '<span class="rtfc-error-copy"><strong>Session issue</strong><span class="rtfc-error-msg">' + escapeHtml(message) + '</span></span>' +
    '<button class="rtfc-error-close" type="button" aria-label="Dismiss error"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 6 8 8M14 6l-8 8"/></svg></button>';

  toast.querySelector('.rtfc-error-close').addEventListener('click', () => toast.remove());
  panel.querySelector('#rtfc-header').insertAdjacentElement('afterend', toast);

  // auto-dismiss after 8 seconds unless it's a fatal error
  if (!message.includes('failed') && !message.includes('key')) {
    setTimeout(() => toast.remove(), 8000);
  }
}

// ── Panel ─────────────────────────────────────────────────────────────────────
function createPanel() {
  if (panel) return;

  panel = document.createElement('div');
  panel.id = 'rtfc-panel';
  panel.setAttribute('role', 'complementary');
  panel.setAttribute('aria-label', 'InTruth live fact-checking panel');
  panel.innerHTML = [
    '<div id="rtfc-header">',
      '<div class="rtfc-brand-lockup">',
        '<span class="rtfc-brand-mark">',
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="rtfc-shield" d="M12 2.5 20 5.7v6c0 4.9-3.2 8.7-8 10.5-4.8-1.8-8-5.6-8-10.5v-6L12 2.5Z"/><path class="rtfc-check" d="m8 12 2.5 2.5L16.5 8.5"/></svg>',
        '</span>',
        '<span class="rtfc-brand-copy"><strong>InTruth</strong><small><span class="rtfc-dot"></span>Live evidence scan</small></span>',
      '</div>',
      '<div class="rtfc-header-actions">',
        '<button class="rtfc-header-btn rtfc-header-btn--text" id="rtfc-export" type="button" title="Export session report">',
          '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v10M6.5 8.5 10 12l3.5-3.5M3 14v2.5A1.5 1.5 0 0 0 4.5 18h11a1.5 1.5 0 0 0 1.5-1.5V14"/></svg>',
          '<span>Report</span>',
        '</button>',
        '<button class="rtfc-header-btn" id="rtfc-settings" type="button" title="Panel settings" aria-label="Panel settings" aria-expanded="false">',
          '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="2.5"/><path d="M16.1 11.7a6.8 6.8 0 0 0 0-3.4l1.4-1.1-1.7-2.9-1.7.7a6.5 6.5 0 0 0-2.9-1.7L11 1.5H9l-.3 1.8A6.5 6.5 0 0 0 5.8 5l-1.7-.7-1.7 2.9 1.4 1.1a6.8 6.8 0 0 0 0 3.4l-1.4 1.1 1.7 2.9 1.7-.7a6.5 6.5 0 0 0 2.9 1.7l.3 1.8h2l.3-1.8a6.5 6.5 0 0 0 2.9-1.7l1.7.7 1.7-2.9-1.5-1.1Z"/></svg>',
        '</button>',
        '<button class="rtfc-header-btn" id="rtfc-close" type="button" title="Stop and close" aria-label="Stop and close">',
          '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 6 8 8M14 6l-8 8"/></svg>',
        '</button>',
      '</div>',
    '</div>',
    '<div id="rtfc-settings-drawer" hidden>',
      '<div class="rtfc-settings-heading"><div><strong>Panel preferences</strong><span>Personalize your live workspace</span></div><span class="rtfc-settings-badge">Saved</span></div>',
      '<div class="rtfc-setting-row">',
        '<span class="rtfc-setting-label"><strong>Panel size</strong><small>Workspace width</small></span>',
        '<div class="rtfc-setting-options" data-setting="panelSize">',
          '<button type="button" data-value="small">Compact</button>',
          '<button type="button" data-value="medium">Comfort</button>',
          '<button type="button" data-value="large">Wide</button>',
        '</div>',
      '</div>',
      '<div class="rtfc-setting-row">',
        '<span class="rtfc-setting-label"><strong>Text size</strong><small>Claims and evidence</small></span>',
        '<div class="rtfc-setting-options" data-setting="fontSize">',
          '<button type="button" data-value="small">Small</button>',
          '<button type="button" data-value="normal">Default</button>',
          '<button type="button" data-value="large">Large</button>',
        '</div>',
      '</div>',
      '<div class="rtfc-setting-row">',
        '<span class="rtfc-setting-label"><strong>Verdict filter</strong><small>Choose visible results</small></span>',
        '<div class="rtfc-setting-options" data-setting="verdictFilter">',
          '<button type="button" data-value="all">All</button>',
          '<button type="button" data-value="flagged">Flagged</button>',
          '<button type="button" data-value="accurate">Accurate</button>',
        '</div>',
      '</div>',
    '</div>',
    '<div id="rtfc-body">',
      '<div class="rtfc-session-overview">',
        '<div class="rtfc-overview-state"><span class="rtfc-wave"><i></i><i></i><i></i><i></i></span><span><strong>Listening</strong><small>Audio from this tab</small></span></div>',
        '<div class="rtfc-overview-stat"><strong id="rtfc-claim-count">0</strong><span>claims</span></div>',
        '<div class="rtfc-overview-stat"><strong id="rtfc-verdict-count">0</strong><span>verified</span></div>',
      '</div>',
      '<section class="rtfc-workspace-section" id="rtfc-transcript-section">',
        '<div class="rtfc-section-header">',
          '<div class="rtfc-section-title"><span class="rtfc-section-icon"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4h12M4 8h8M4 12h12M4 16h6"/></svg></span><span><strong>Live transcript</strong><small>Speech appears as it is detected</small></span></div>',
          '<button class="rtfc-toggle-btn" type="button" id="rtfc-transcript-toggle" aria-label="Collapse transcript" aria-expanded="true"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 8 4 4 4-4"/></svg></button>',
        '</div>',
        '<div id="rtfc-transcript-content">',
          '<div id="rtfc-transcript-feed"><span class="rtfc-transcript-placeholder">Waiting for speech…</span></div>',
          '<p id="rtfc-interim"></p>',
        '</div>',
      '</section>',
      '<section class="rtfc-workspace-section" id="rtfc-claims-section">',
        '<div class="rtfc-section-header">',
          '<div class="rtfc-section-title"><span class="rtfc-section-icon"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5 17 6v5c0 3.5-2.7 5.8-7 7-4.3-1.2-7-3.5-7-7V6l7-3.5Z"/><path d="m7 10 2 2 4-4"/></svg></span><span><strong>Detected claims</strong><small>Check-worthy statements</small></span></div>',
        '</div>',
        '<ul id="rtfc-claim-feed"><li class="rtfc-claim-empty"><span></span>New claims will appear here</li></ul>',
      '</section>',
      '<section class="rtfc-workspace-section rtfc-verdict-workspace" id="rtfc-verdicts-section">',
        '<div class="rtfc-section-header">',
          '<div class="rtfc-section-title"><span class="rtfc-section-icon"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 16.5h14M5 14V8M10 14V4M15 14v-3"/></svg></span><span><strong>Evidence verdicts</strong><small>AI analysis grounded in sources</small></span></div>',
        '</div>',
        '<div id="rtfc-speaker-editor"></div>',
        '<div id="rtfc-verdicts">',
          '<div class="rtfc-empty"><span class="rtfc-empty-visual"><i></i><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4a7 7 0 1 0 4.9 12L21 21"/><path d="m8.5 11.5 2 2 4-4"/></svg></span><strong>Scanning for verifiable claims</strong><span>InTruth will show evidence-backed results here.</span></div>',
        '</div>',
      '</section>',
      '<div class="rtfc-panel-footer"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><path d="M10 9v5M10 6.5h.01"/></svg><span>AI-assisted analysis can be wrong. Always open and verify the original sources.</span></div>',
    '</div>',
  ].join('');

  document.body.appendChild(panel);

  transcriptFeedEl = panel.querySelector('#rtfc-transcript-feed');
  transcriptContentEl = panel.querySelector('#rtfc-transcript-content');
  interimEl        = panel.querySelector('#rtfc-interim');
  claimFeedEl      = panel.querySelector('#rtfc-claim-feed');
  verdictListEl    = panel.querySelector('#rtfc-verdicts');

  panel.querySelector('#rtfc-close').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'STOP_FACTCHECK' });
    removePanel();
  });

  panel.querySelector('#rtfc-settings').addEventListener('click', (event) => {
    const drawer = panel.querySelector('#rtfc-settings-drawer');
    const isOpening = drawer.hidden;
    drawer.hidden = !isOpening;
    event.currentTarget.classList.toggle('active', isOpening);
    event.currentTarget.setAttribute('aria-expanded', String(isOpening));
  });

  panel.querySelectorAll('.rtfc-setting-options').forEach(group => {
    const key = group.dataset.setting;
    group.querySelectorAll('button').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.value === settings[key]);
    });
    group.querySelectorAll('button').forEach(btn => {
      btn.addEventListener('click', () => {
        settings[key] = btn.dataset.value;
        saveSettings();
        group.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.value === settings[key]));
        if (key === 'verdictFilter') refilterVerdicts();
      });
    });
  });

  loadSettings();

  panel.querySelector('#rtfc-export').addEventListener('click', () => exportPDF());

  makeDraggable(panel);

  panel.querySelector('#rtfc-transcript-toggle').addEventListener('click', () => {
    transcriptCollapsed = !transcriptCollapsed;
    transcriptContentEl.hidden = transcriptCollapsed;
    const button = panel.querySelector('#rtfc-transcript-toggle');
    button.classList.toggle('collapsed', transcriptCollapsed);
    button.setAttribute('aria-expanded', String(!transcriptCollapsed));
    button.setAttribute('aria-label', transcriptCollapsed ? 'Expand transcript' : 'Collapse transcript');
  });
}

function removePanel() {
  panel?.remove();
  panel = null;
  transcriptFeedEl = null;
  transcriptContentEl = null;
  interimEl = null;
  claimFeedEl = null;
  verdictListEl = null;
  transcriptCollapsed = false;
  pendingCards.clear();
  pendingCardTimes.clear();
  speakers = [];
  speakerColorMap.clear();
  sentenceTimestamps.length = 0;
  lastTranscriptTimestamp = '';
  lastActiveSpeaker = null;
  overlaySentenceCount = 0;
  windowBoundaryTimestamps.clear();
  Object.keys(confirmedSpeakerMap).forEach(k => delete confirmedSpeakerMap[k]);
  pendingSpeakerIds.clear();
  seenSpeakers.clear();
}

function updateSessionCounts() {
  if (!panel) return;
  const claimCount = claimFeedEl?.querySelectorAll('.rtfc-claim-bullet').length || 0;
  const verdictCount = verdictListEl?.querySelectorAll(
    '.rtfc-verdict:not(.rtfc-verdict--pending):not(.rtfc-verdict--expired)',
  ).length || 0;
  const claimCountEl = panel.querySelector('#rtfc-claim-count');
  const verdictCountEl = panel.querySelector('#rtfc-verdict-count');
  if (claimCountEl) claimCountEl.textContent = String(claimCount);
  if (verdictCountEl) verdictCountEl.textContent = String(verdictCount);
}

// ── Transcript ────────────────────────────────────────────────────────────────
function addTranscriptText(text) {
  if (!transcriptFeedEl) return;
  transcriptFeedEl.querySelector('.rtfc-transcript-placeholder')?.remove();
  const span = document.createElement('span');
  span.textContent = text + ' ';
  span.className = 'rtfc-transcript-word';
  transcriptFeedEl.appendChild(span);
  transcriptFeedEl.scrollTop = transcriptFeedEl.scrollHeight;
}

function updateInterim(text) {
  if (!interimEl) return;
  interimEl.textContent = text;
}

function clearInterim() {
  if (!interimEl) return;
  interimEl.textContent = '';
}

// ── Claims ────────────────────────────────────────────────────────────────────
function addClaimBullet(claim) {
  if (!claimFeedEl) return;
  claimFeedEl.querySelector('.rtfc-claim-empty')?.remove();
  const li = document.createElement('li');
  li.className = 'rtfc-claim-bullet rtfc-claim-bullet--pending';
  li.dataset.claim = claim.toLowerCase().slice(0, 40);
  li.textContent = claim;
  claimFeedEl.appendChild(li);
  updateSessionCounts();
  return li;
}

function applyVerdictToBullet(claim, verdict, confidence) {
  if (!claimFeedEl) return;
  const color = colorForVerdict(verdict, confidence);
  const claimWords = new Set(claim.toLowerCase().split(/\s+/).filter(w => w.length >= 4));
  const bullets = claimFeedEl.querySelectorAll('.rtfc-claim-bullet');
  let bestLi = null, bestScore = 0;
  for (const li of bullets) {
    const bulletWords = (li.textContent || '').toLowerCase().split(/\s+/).filter(w => w.length >= 4);
    const overlap = bulletWords.filter(w => claimWords.has(w)).length;
    const score = overlap / Math.max(claimWords.size, bulletWords.length);
    if (score > bestScore) { bestScore = score; bestLi = li; }
  }
  if (bestLi && bestScore >= 0.3) {
    bestLi.className = 'rtfc-claim-bullet rtfc-claim-bullet--' + color;
  }
}

// ── Verdicts ──────────────────────────────────────────────────────────────────
function colorForVerdict(verdict, confidence) {
  if (confidence === 'LOW')              return 'yellow';
  if (verdict === 'TRUE')                return 'green';
  if (verdict === 'SUBSTANTIALLY TRUE')  return 'teal';
  if (verdict === 'FALSE')               return 'red';
  if (verdict === 'MISLEADING')          return 'yellow';
  if (verdict === 'UNVERIFIABLE')        return 'grey';
  return 'grey';
}

function buildLexicalRows(lexical, summary) {
  const rows = [];
  const r = lexical?.rates || {};
  if (r.hedging > 0)
    rows.push('<div class="rtfc-conviction-row"><span class="rtfc-conviction-label">Hedging language:</span> ' + r.hedging + '% rate — e.g. "I think", "maybe", "probably"</div>');
  if (r.certainty > 0)
    rows.push('<div class="rtfc-conviction-row"><span class="rtfc-conviction-label">Certainty markers:</span> ' + r.certainty + '% rate — e.g. "definitely", "always"</div>');
  if (r.filler > 0)
    rows.push('<div class="rtfc-conviction-row"><span class="rtfc-conviction-label">Filler words:</span> ' + r.filler + '% rate — e.g. "um", "like", "you know"</div>');
  if (r.emotional > 0)
    rows.push('<div class="rtfc-conviction-row"><span class="rtfc-conviction-label">Emotional language:</span> ' + r.emotional + '% rate</div>');
  if (r.exclusive > 0)
    rows.push('<div class="rtfc-conviction-row"><span class="rtfc-conviction-label">Qualifying words:</span> ' + r.exclusive + '% rate — e.g. "but", "except"</div>');
  if (r.firstPersonSg > 0)
    rows.push('<div class="rtfc-conviction-row"><span class="rtfc-conviction-label">First-person singular:</span> ' + r.firstPersonSg + '% rate</div>');
  if (lexical?.wordsPerSecond != null) {
    const rateDesc = lexical.wordsPerSecond > 3.5 ? 'fast' : lexical.wordsPerSecond < 2 ? 'slow' : 'moderate';
    rows.push('<div class="rtfc-conviction-row"><span class="rtfc-conviction-label">Speech rate:</span> ' + lexical.wordsPerSecond + ' w/s (' + rateDesc + ')</div>');
  }
  if (summary) {
    rows.push('<div class="rtfc-conviction-summary">' + escapeHtml(summary) + '</div>');
  }
  if (!rows.length) {
    rows.push('<div class="rtfc-conviction-summary">No strong lexical markers were detected.</div>');
  }
  return rows.join('');
}

function timestampToSeconds(ts) {
  if (!ts) return null;
  const parts = ts.split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

function seekVideo(ts) {
  const secs = timestampToSeconds(ts);
  if (secs === null) return;
  const video = document.querySelector('video');
  if (video) video.currentTime = secs;
}

function buildCard(result) {
  const color = colorForVerdict(result.verdict, result.confidence);
  const convictionColor = result.speaker_confidence === 'HIGH' ? 'green'
                        : result.speaker_confidence === 'LOW'  ? 'red'
                        : 'yellow';

  const card = document.createElement('div');
  card.className = 'rtfc-verdict rtfc-verdict--' + color + (result.pending ? ' rtfc-verdict--pending' : '');
  card.dataset.claim = result.claim.toLowerCase().slice(0, 40);
  if (result.dominantSpeakerId !== null && result.dominantSpeakerId !== undefined) {
    card.dataset.speakerid = String(result.dominantSpeakerId);
  }
  card._resultData = result;

  const sourcesHTML = (result.sources ?? []).map((url, i) => {
    const isUrl = url.startsWith('http://') || url.startsWith('https://');
    return isUrl
      ? '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener">Source ' + (i + 1) + '</a>'
      : '<span class="rtfc-source-text">' + escapeHtml(url) + '</span>';
  }).join('');

  const lexicalRows = buildLexicalRows(result.lexical, result.speaker_confidence_explanation);

  // speaker tag — only show when ALL speakers have been confirmed by user
  // prevents wrong tags on cards detected before diarization stabilized
  let speakerTag = '';
  if (!result.pending) {
    const name = getSpeakerNameForCard(result);
    if (name) {
      const color = getSpeakerColor(name);
      speakerTag = '<div class="rtfc-speaker-tag" style="--speaker-color:' + color + '">' + escapeHtml(name) + '</div>';
    }
  }

  card.innerHTML = [
    speakerTag,
    '<div class="rtfc-verdict-header">',
      '<div class="rtfc-verdict-status">',
        '<span class="rtfc-badge rtfc-badge--' + color + '"><i></i>' + escapeHtml(result.verdict) + '</span>',
        result.pending ? '<span class="rtfc-verifying"><i></i>Checking sources</span>' : '',
      '</div>',
      '<div class="rtfc-verdict-meta">',
        '<span class="rtfc-confidence-right">' + escapeHtml(result.confidence || 'N/A') + ' confidence</span>',
        result._timestamp ? '<span class="rtfc-timestamp"><svg viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="6.5"/><path d="M9 5.5V9l2.5 1.5"/></svg>' + escapeHtml(result._timestamp) + '</span>' : '',
      '</div>',
    '</div>',
    '<div class="rtfc-claim-block"><span class="rtfc-quote-mark">“</span><p class="rtfc-claim">' + escapeHtml(result.claim) + '</p></div>',
    '<div class="rtfc-explanation-block"><span class="rtfc-explanation-label">Analysis</span><p class="rtfc-explanation">' + escapeHtml(result.explanation) + '</p></div>',
    '<div class="rtfc-card-footer">',
      '<div class="rtfc-speaker-confidence">',
        '<button class="rtfc-speaker-toggle" type="button" aria-expanded="false">',
          '<span class="rtfc-speaker-dot rtfc-speaker-dot--' + convictionColor + '"></span>',
          '<span>Speaker conviction</span><strong>' + escapeHtml(result.speaker_confidence || 'N/A') + '</strong>',
          '<span class="rtfc-speaker-arrow"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5 6 3 3 3-3"/></svg></span>',
        '</button>',
        '<div class="rtfc-speaker-explanation" hidden>',
          lexicalRows,
        '</div>',
      '</div>',
      (sourcesHTML && sourcesHTML.trim()) ? '<div class="rtfc-sources"><span class="rtfc-sources-label">Sources</span>' + sourcesHTML + '</div>' : '',
    '</div>',
  ].join('');

  const toggleBtn = card.querySelector('.rtfc-speaker-toggle');
  const reasons   = card.querySelector('.rtfc-speaker-explanation');
  const arrow     = card.querySelector('.rtfc-speaker-arrow');
  toggleBtn.addEventListener('click', () => {
    const open = reasons.hidden;
    reasons.hidden = !open;
    toggleBtn.setAttribute('aria-expanded', String(open));
    arrow.classList.toggle('open', open);
  });

  // click anywhere on card (except links/buttons) to seek video to timestamp
  card.addEventListener('click', (e) => {
    if (e.target.closest('a, button')) return; // don't intercept source links or buttons
    if (result._timestamp) seekVideo(result._timestamp);
  });
  if (result._timestamp) {
    card.style.cursor = 'pointer';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Jump to ${result._timestamp}: ${result.claim}`);
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        seekVideo(result._timestamp);
      }
    });
  }

  return card;
}

function findPendingCard(claim, fastClaim) {
  // try exact match on fast claim first — grounded claim text may differ from fast pass
  if (fastClaim) {
    const fastKey = fastClaim.toLowerCase().slice(0, 40);
    if (pendingCards.has(fastKey)) return pendingCards.get(fastKey);
  }

  const key = claim.toLowerCase().slice(0, 40);
  if (pendingCards.has(key)) return pendingCards.get(key);

  const claimWords = new Set(claim.toLowerCase().split(/\s+/).filter(w => w.length >= 4));
  let bestCard = null, bestScore = 0;
  for (const [cardKey, card] of pendingCards) {
    const cardWords = cardKey.split(/\s+/).filter(w => w.length >= 4);
    const overlap = cardWords.filter(w => claimWords.has(w)).length;
    const score = overlap / Math.max(claimWords.size, cardWords.length);
    if (score > bestScore) { bestScore = score; bestCard = card; }
  }
  if (bestScore >= 0.4) return bestCard;
  return verdictListEl?.querySelector('.rtfc-verdict--pending');
}

function getVideoTimestamp() {
  const video = document.querySelector('video');
  if (!video) return '';
  const s = Math.floor(video.currentTime);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return h + ':' + String(m).padStart(2,'0') + ':' + String(sec).padStart(2,'0');
  return String(m).padStart(2,'0') + ':' + String(sec).padStart(2,'0');
}

function getClaimTimestamp(claim) {
  if (!sentenceTimestamps.length) return lastTranscriptTimestamp || getVideoTimestamp();
  const claimWords = new Set(claim.toLowerCase().split(/\s+/).filter(w => w.length >= 4));
  let bestMatch = null, bestScore = 0;
  for (const entry of sentenceTimestamps) {
    const sentWords = entry.text.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
    const overlap = sentWords.filter(w => claimWords.has(w)).length;
    const score = overlap / Math.max(claimWords.size, sentWords.length);
    if (score > bestScore) { bestScore = score; bestMatch = entry; }
  }
  return bestScore >= 0.3 ? bestMatch.timestamp : (lastTranscriptTimestamp || getVideoTimestamp());
}

function refilterVerdicts() {
  if (!verdictListEl) return;
  verdictListEl.querySelectorAll('.rtfc-verdict').forEach(card => {
    const verdict = card._resultData?.verdict || '';
    card.style.display = shouldShowVerdict(verdict) ? '' : 'none';
  });
}

function logGroundedVerdict(result) {
  const confirmedSpeaker = getSpeakerNameForCard(result);
  logVerdict({
    ...result,
    speaker: confirmedSpeaker || result.speaker || null,
  });
}

function addVerdict(result) {
  if (!verdictListEl) return;
  verdictListEl.querySelector('.rtfc-empty')?.remove();
  applyVerdictToBullet(result.claim, result.verdict, result.confidence);
  if (!result._timestamp) {
    // use the exact window boundary timestamp matching this verdict's window
    // windowIndex is sent by service worker at evaluation time
    const exactTs = result.windowIndex !== undefined
      ? windowBoundaryTimestamps.get(result.windowIndex)
      : null;
    result._timestamp = exactTs || getClaimTimestamp(result.claim);
  }
  if (result.dominantSpeakerId !== null && result.dominantSpeakerId !== undefined) {
    result.dominantSpeakerId = String(result.dominantSpeakerId);
  }
  const card = buildCard(result);
  if (result.pending) {
    const key = result.claim.toLowerCase().slice(0, 40);
    pendingCards.set(key, card);
    pendingCardTimes.set(key, Date.now());
  } else {
    logGroundedVerdict(result);
  }
  if (!shouldShowVerdict(result.verdict)) card.style.display = 'none';
  verdictListEl.prepend(card);
  updateSessionCounts();
}


function formatBias(rating) {
  const map = {
    'left': 'L', 'left-center': 'LC', 'center': 'C',
    'right-center': 'RC', 'right': 'R',
    'conspiracy': '\u26a0', 'satire': '~',
  };
  return map[rating] || '?';
}

function annotateBias(cardEl) {
  const links = cardEl.querySelectorAll('a[href]');
  links.forEach(link => {
    try {
      const domain = new URL(link.href).hostname.replace(/^www\./, '');
      chrome.runtime.sendMessage({ type: 'GET_BIAS', domain }, (data) => {
        if (chrome.runtime.lastError || !data?.rating) return;
        const pill = document.createElement('span');
        pill.className = 'rtfc-bias-pill rtfc-bias-' + data.rating.replace(/[^a-z]/gi, '-');
        pill.textContent = formatBias(data.rating);
        pill.title = data.rating + (data.source ? ' (' + data.source + ')' : '');
        link.parentNode.insertBefore(pill, link);
      });
    } catch {}
  });
}


function sortVerdictCards() {
  if (!verdictListEl) return;
  const cards = Array.from(verdictListEl.querySelectorAll('.rtfc-verdict'));
  if (cards.length < 2) return;
  cards.sort((a, b) => {
    const ta = timestampToSeconds(a._resultData?._timestamp) ?? 0;
    const tb = timestampToSeconds(b._resultData?._timestamp) ?? 0;
    return tb - ta; // newest first (prepend order)
  });
  cards.forEach(card => verdictListEl.appendChild(card));
}

function updateVerdict(result) {
  const existing = findPendingCard(result.claim, result._fastClaim);
  // always inherit timestamp from the pending card — it was set at detection time
  // never re-derive from sentenceTimestamps which may no longer contain the original sentence
  if (existing && existing._resultData?._timestamp) {
    result._timestamp = existing._resultData._timestamp;
  } else if (!result._timestamp) {
    result._timestamp = getClaimTimestamp(result.claim);
  }
  // normalize dominantSpeakerId to string for consistent confirmedSpeakerMap lookup
  if (result.dominantSpeakerId !== null && result.dominantSpeakerId !== undefined) {
    result.dominantSpeakerId = String(result.dominantSpeakerId);
  }
  const newCard = buildCard(result);
  if (existing) {
    existing.replaceWith(newCard);
    for (const [k, v] of pendingCards) {
      if (v === existing) { pendingCards.delete(k); pendingCardTimes.delete(k); break; }
    }
  } else {
    verdictListEl?.querySelector('.rtfc-empty')?.remove();
    verdictListEl?.prepend(newCard);
  }
  applyVerdictToBullet(result.claim, result.verdict, result.confidence);
  logGroundedVerdict(result);
  // annotate sources with bias ratings
  if (newCard) annotateBias(newCard);
  sortVerdictCards();
  updateSessionCounts();
}

function dropVerdict(claim, fastClaim) {
  const existing = findPendingCard(claim || '', fastClaim || '');
  if (!existing) return;

  existing.remove();
  for (const [key, card] of pendingCards) {
    if (card === existing) {
      pendingCards.delete(key);
      pendingCardTimes.delete(key);
      break;
    }
  }
  updateSessionCounts();
}

function makeDraggable(panel) {
  const header = panel.querySelector('#rtfc-header');
  let isDragging = false, startX, startY, startLeft, startTop;
  header.addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) return;
    isDragging = true;
    startX = e.clientX; startY = e.clientY;
    const rect = panel.getBoundingClientRect();
    startLeft = rect.left; startTop = rect.top;
    header.style.cursor = 'grabbing';
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    panel.style.right = 'unset';
    panel.style.left  = Math.max(0, startLeft + e.clientX - startX) + 'px';
    panel.style.top   = Math.max(0, startTop  + e.clientY - startY) + 'px';
  });
  document.addEventListener('mouseup', () => { isDragging = false; header.style.cursor = 'grab'; });
}

// ── Messages ──────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'PING_FACTCHECK') {
    sendResponse({ ready: true });
    return;
  }
  console.log('[overlay] message received:', msg.type);
  switch (msg.type) {

    case 'START_FACTCHECK':
      createPanel();
      startSession();
      speakers = parseSpeakersFromTitle(document.title || '');
      speakerColorMap.clear();
      chrome.runtime.sendMessage({
        type:  'PAGE_TITLE',
        title: document.title || '',
        date:  (() => {
          const el = document.querySelector('meta[itemprop="uploadDate"]') ||
                     document.querySelector('meta[property="og:updated_time"]');
          return el ? new Date(el.content).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : '';
        })(),
      });
      renderSpeakerEditor();
      break;

    case 'STOP_FACTCHECK':
      stopSession();
      removePanel();
      break;

    case 'TRANSCRIPT_RESULT':
      if (msg.interim) {
        updateInterim(msg.text);
      } else if (msg.isFinal) {
        const ts = getVideoTimestamp();
        lastTranscriptTimestamp = ts;
        sentenceTimestamps.push({ text: msg.text, timestamp: ts });
        if (sentenceTimestamps.length > MAX_TIMESTAMP_BUFFER) sentenceTimestamps.shift();
        // snapshot at window boundaries to get accurate claim timestamps
        overlaySentenceCount++;
        if (overlaySentenceCount % WINDOW_SIZE_MIRROR === 0) {
          const wIdx = Math.floor(overlaySentenceCount / WINDOW_SIZE_MIRROR);
          windowBoundaryTimestamps.set(wIdx, ts);
          // keep map bounded
          if (windowBoundaryTimestamps.size > 20) {
            const oldest = Math.min(...windowBoundaryTimestamps.keys());
            windowBoundaryTimestamps.delete(oldest);
          }
        }
        clearInterim();
        // strip [Speaker N] prefix before displaying
        const displayText = msg.text.replace(/^\[.*?\]\s*/, '');
        addTranscriptText(displayText);
        // track which speaker is active from label
        const labelMatch = msg.text.match(/^\[(.+?)\]/);
        if (labelMatch && speakers.includes(labelMatch[1])) {
          lastActiveSpeaker = labelMatch[1];
        }
      }
      break;

    case 'NEW_SPEAKER':
      if (panel) showSpeakerBanner(msg.speakerId, msg.sample || '');
      break;

    case 'PIPELINE_ERROR':
      showError(msg.message || 'An error occurred in the fact-checking pipeline.');
      break;

    case 'NEW_VERDICT':
      if (msg.results) {
        for (const result of msg.results) {
          addClaimBullet(result.claim);
          addVerdict(result);
        }
      }
      break;

    case 'UPDATE_VERDICTS':
      if (msg.results) {
        for (const result of msg.results) {
          updateVerdict(result);
        }
      }
      break;

    case 'DROP_VERDICT':
      dropVerdict(msg.claim, msg.fastClaim);
      break;
  }
});
