// Firefox compat: chrome.* is callback-only in Firefox, browser.* is
// promise-based. These helpers use browser.* when present, otherwise
// promisify chrome.*. This was the bug — await chrome.storage.local.get()
// returns undefined in Firefox, so settings never loaded/saved.
const _browser = (typeof browser !== 'undefined') ? browser : null;
function storageGet(keys) {
  if (_browser) return _browser.storage.local.get(keys);
  return new Promise((res) => chrome.storage.local.get(keys, res));
}
function storageSet(obj) {
  if (_browser) return _browser.storage.local.set(obj);
  return new Promise((res) => chrome.storage.local.set(obj, res));
}
function runtimeSend(msg) {
  if (_browser) return _browser.runtime.sendMessage(msg);
  return new Promise((res) => chrome.runtime.sendMessage(msg, res));
}
function sendMsg(msg) {
  const p = runtimeSend(msg);
  if (p && p.catch) p.catch(() => {});
  return p;
}
// Tab Whisper — popup: Start/Stop, settings, transcript history.
// Settings are stored in chrome.storage.local and read by the
// background / offscreen document. No defaults point at any real
// No defaults point at any real server — the default is localhost, you fill in your own.

const DEFAULT_SETTINGS = {
  whisperUrl: 'http://localhost:8080/v1/audio/transcriptions', // Default is localhost; point it at your own server.
  apiKey: '',
  model: 'whisper-1',
  language: '', // SOURCE language: ''/auto = auto-detect per chunk; a code FORCES that source
  languageSemantics: 2,
  task: 'translate',
  chunkSeconds: 10,
  overlayEnabled: true,
  minDb: -40,
  showSkipped: true,
  // LLM idiom pass (v1.0.16): default OFF. llmUrl / llmModel are
  // user-editable, exactly like the Whisper URL — defaults are
  // localhost placeholders (model auto-discovered via GET /v1/models).
  llmEnabled: false,
  llmUrl: 'http://localhost:8080/v1/completions',
  llmModel: '',
  llmContextLines: 8,
  llmTargetLang: 'English',
  llmExtraPrompt: '',
  // Statistics bar (v1.0.28): overlay Whisper + LLM numbers, off by default.
  showStats: false
};

const $ = (id) => document.getElementById(id);

const SOURCE_ALIASES = { russian: 'ru', english: 'en', chinese: 'zh', mandarin: 'zh', cantonese: 'yue', german: 'de', romanian: 'ro', spanish: 'es', french: 'fr', ukrainian: 'uk', polish: 'pl' };
function normalizeSource(v) {
  const t = String(v || '').trim().toLowerCase();
  if (!t || t === 'auto') return '';
  return SOURCE_ALIASES[t] || t;
}

function readForm() {
  return {
    whisperUrl: $('whisperUrl').value.trim() || DEFAULT_SETTINGS.whisperUrl,
    apiKey: $('apiKey').value,
    model: $('model').value.trim() || 'whisper-1',
    language: normalizeSource($('language').value),
    languageSemantics: 2,
    task: $('task').value,
    chunkSeconds: Math.max(3, Math.min(60, Number($('chunkSeconds').value) || 10)),
    minDb: Math.max(-60, Math.min(-10, Number($('minDb').value) || -40)),
    showSkipped: $('showSkipped').checked,
    overlayEnabled: $('overlayEnabled').checked,
    llmEnabled: $('llmEnabled').checked,
    llmUrl: $('llmUrl').value.trim() || DEFAULT_SETTINGS.llmUrl,
    llmModel: $('llmModel').value.trim() || DEFAULT_SETTINGS.llmModel,
    llmContextLines: Math.max(1, Math.min(20, Number($('llmContextLines').value) || 8)),
    llmTargetLang: $('llmTargetLang').value.trim() || 'English',
    llmExtraPrompt: ($('llmExtraPrompt').value || '').trim(),
    showStats: $('showStats').checked
  };
}

function fillForm(s) {
  $('whisperUrl').value = s.whisperUrl;
  $('apiKey').value = s.apiKey || '';
  $('model').value = s.model;
  $('language').value = s.language || '';
  $('task').value = s.task;
  $('chunkSeconds').value = s.chunkSeconds;
  $('minDb').value = (s.minDb === undefined || s.minDb === null) ? -40 : s.minDb;
  $('showSkipped').checked = s.showSkipped !== false;
  $('overlayEnabled').checked = s.overlayEnabled !== false;
  $('llmEnabled').checked = s.llmEnabled === true;
  $('llmUrl').value = s.llmUrl || DEFAULT_SETTINGS.llmUrl;
  $('llmModel').value = s.llmModel || DEFAULT_SETTINGS.llmModel;
  $('llmContextLines').value = (s.llmContextLines === undefined || s.llmContextLines === null) ? 8 : s.llmContextLines;
  $('llmTargetLang').value = s.llmTargetLang || 'English';
  $('llmExtraPrompt').value = s.llmExtraPrompt || '';
  $('showStats').checked = s.showStats === true;
}

async function saveSettings(silent) {
  const settings = readForm();
  await storageSet({ settings });
  if (!silent) {
    $('saveMsg').textContent = 'Saved. Takes effect on the next Start (stop first if capturing).';
    setTimeout(() => { $('saveMsg').textContent = ''; }, 4000);
  }
  return settings;
}

function renderHistory(history) {
  const box = $('history');
  if (!history || !history.length) {
    box.innerHTML = '<div class="empty">No transcript yet. Start capture on a tab with speech.</div>';
    return;
  }
  box.innerHTML = history.slice(-100).map((l) => {
    const time = new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const safe = String(l.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const langTag = l.languageName ? '[' + String(l.languageName).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '] ' : '';
    return '<div class="line"><span class="time">' + time + '</span>' + langTag + safe + '</div>';
  }).join('');
  box.scrollTop = box.scrollHeight;
}

async function refresh() {
  const stored = await storageGet(['settings', 'transcript', 'state', 'saveWhisper', 'saveLlm']);
  const merged = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  if (!stored.settings || stored.settings.languageSemantics !== 2) merged.language = '';
  fillForm(merged);
  renderHistory(stored.transcript || []);
  $('saveWhisper').checked = stored.saveWhisper !== false;
  $('saveLlm').checked = stored.saveLlm !== false;
  updateSaveTranscriptBtn();
  const state = stored.state || {};
  const capturing = !!state.capturing;
  $('startBtn').disabled = capturing;
  $('stopBtn').disabled = !capturing;
  const status = $('status');
  if (state.error) {
    status.className = 'status error';
    status.textContent = 'Error: ' + state.error;
  } else if (capturing) {
    status.className = 'status live';
    status.textContent = '● Capturing tab audio — transcript is being generated. Latency is roughly one chunk + Whisper inference time.';
  } else {
    status.className = 'status idle';
    status.textContent = 'Idle — not capturing.';
  }
}

$('startBtn').addEventListener('click', async () => {
  await saveSettings(true);
  $('status').className = 'status idle';
  $('status').textContent = 'Starting capture…';
  const reply = await runtimeSend({ type: 'popup-start' });
  if (!reply || !reply.ok) {
    $('status').className = 'status error';
    $('status').textContent = 'Error: ' + ((reply && reply.error) || 'Failed to start capture.');
  }
  await refresh();
});

$('stopBtn').addEventListener('click', async () => {
  await runtimeSend({ type: 'popup-stop' });
  await refresh();
});

$('saveBtn').addEventListener('click', () => saveSettings(false));

// User-choosable shortcut: Firefox owns the binding, not the extension.
// Opens about:addons — gear menu → Manage Extension Shortcuts — where
// any combination can be picked (or the shortcut removed entirely).
const changeBtn = $('changeShortcutBtn');
if (changeBtn) changeBtn.addEventListener('click', () => {
  if (_browser && _browser.tabs) _browser.tabs.create({ url: 'about:addons' });
  else chrome.tabs.create({ url: 'about:addons' });
});

$('clearBtn').addEventListener('click', async () => {
  await storageSet({ transcript: [] });
  renderHistory([]);
});

$('copyBtn').addEventListener('click', async () => {
  const stored = await storageGet('transcript');
  // v1.0.13 / v1.0.12 fix: Copy all was dropping the language tag —
  // renderHistory shows [Language] but this built text from l.text only.
  const text = (stored.transcript || []).map((l) => new Date(l.at).toLocaleTimeString() + ' ' + (l.languageName ? '[' + l.languageName + '] ' : '') + l.text).join('\n');
  try { await navigator.clipboard.writeText(text); $('copyBtn').textContent = 'Copied'; } catch (e) { $('copyBtn').textContent = 'Copy failed'; }
  setTimeout(() => { $('copyBtn').textContent = 'Copy all'; }, 2000);
});

// Live updates while the popup is open.
// Save Transcript in the popup (v1.0.33): same paired timestamp format
// and Whisper/LLM checkboxes as the overlay Save, but from the stored
// history (up to 200 lines) instead of the overlay's last 50. The
// checkboxes share the overlay gear's storage keys, so both stay in sync.
function updateSaveTranscriptBtn() {
  $('saveTranscriptBtn').disabled = !($('saveWhisper').checked || $('saveLlm').checked);
}

$('saveWhisper').addEventListener('change', async () => {
  await storageSet({ saveWhisper: $('saveWhisper').checked });
  updateSaveTranscriptBtn();
});

$('saveLlm').addEventListener('change', async () => {
  await storageSet({ saveLlm: $('saveLlm').checked });
  updateSaveTranscriptBtn();
});

$('saveTranscriptBtn').addEventListener('click', async () => {
  const btn = $('saveTranscriptBtn');
  const stored = await storageGet('transcript');
  const history = stored.transcript || [];
  const saveWhisperOn = $('saveWhisper').checked;
  const saveLlmOn = $('saveLlm').checked;
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (iso) => { const d = new Date(iso); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
  const blocks = [];
  for (const l of history) {
    const srcLang = l.originalLanguageName || (l.llm ? 'Unknown' : l.languageName) || 'Unknown';
    const original = (l.llm && l.originalText) ? l.originalText : l.text;
    const hasLlm = !!(l.llm && l.originalText);
    if (saveWhisperOn) blocks.push(fmtTime(l.at) + ' [' + srcLang + ']\n' + original);
    if (saveLlmOn && hasLlm) blocks.push(fmtTime(l.at) + ' [' + srcLang + ' (LLM)]\n' + l.text);
  }
  if (!blocks.length) { btn.textContent = 'Nothing to save'; setTimeout(() => { btn.textContent = 'Save .txt'; }, 2000); return; }
  const text = blocks.join('\n\n') + '\n';
  const now = new Date();
  const filename = 'tab-whisper-' + now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + '.txt';
  // Save Transcript (v1.0.43): download straight from the popup, not via the
  // background — same reason as Chrome v1.0.41 (the background has no user
  // gesture, so the Save As dialogue is suppressed there). A data: URL
  // carries the text, so the download survives the popup closing.
  const dataUrl = 'data:text/plain;charset=utf-8,' + encodeURIComponent(text);
  try {
    if (_browser && _browser.downloads) await _browser.downloads.download({ url: dataUrl, filename, saveAs: true });
    else await new Promise((res, rej) => chrome.downloads.download({ url: dataUrl, filename, saveAs: true }, (id) => { if (chrome.runtime.lastError) rej(chrome.runtime.lastError); else res(id); }));
    btn.textContent = 'Saved';
  } catch (e) {
    console.error('[TabWhisper FF] download failed:', e);
    btn.textContent = 'Save failed';
  }
  setTimeout(() => { btn.textContent = 'Save .txt'; }, 2000);
});

(_browser ? _browser.storage : chrome.storage).onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.transcript) renderHistory(changes.transcript.newValue || []);
  if (changes.state) refresh();
  if (changes.saveWhisper) { $('saveWhisper').checked = changes.saveWhisper.newValue !== false; updateSaveTranscriptBtn(); }
  if (changes.saveLlm) { $('saveLlm').checked = changes.saveLlm.newValue !== false; updateSaveTranscriptBtn(); }
});

refresh();
