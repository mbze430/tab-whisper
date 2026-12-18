// Tab Whisper — background service worker (MV3)
// Owns state, creates/closes the offscreen document that does the
// actual tabCapture + MediaRecorder work (a service worker has no
// MediaRecorder / AudioContext, an offscreen document does).
// No audio ever leaves the machine except to the Whisper URL the
// user configured in the popup (default: localhost).

const OFFSCREEN_URL = 'offscreen.html';
const OFFSCREEN_REASON = 'USER_MEDIA';
const MAX_HISTORY = 200;

const DEFAULT_SETTINGS = {
  whisperUrl: 'http://localhost:8080/v1/audio/transcriptions',
  apiKey: '',
  model: 'whisper-1',
  language: '', // SOURCE language: ''/auto = auto-detect per chunk; a code (ru) FORCES that source
  languageSemantics: 2, // 2 = source/target split (Dec 17, 2026); see getSettings migration
  task: 'translate', // 'translate' = speech -> Translate-to target; 'transcribe' = speech -> same-language text
  chunkSeconds: 10,
  overlayEnabled: true,
  minDb: -40,
  showSkipped: true,
  // LLM idiom pass (v1.0.17): default OFF. When on, Whisper is forced to
  // transcribe (auto-detect, same language) and each original line is
  // sent to the user's own LLM for an idiomatic translation. llmUrl / llmModel
  // are user-editable in the popup, exactly like the Whisper URL —
  // defaults below are localhost placeholders. Fill in your own
  // server; the model id is auto-discovered via GET /v1/models.
  llmEnabled: false,
  llmUrl: 'http://localhost:8080/v1/completions',
  llmModel: '',
  llmContextLines: 8,
  // LLM target language (v1.0.25): any language name the user types in
  // the popup — "Russian", "Spanish", "Romanian"... default English.
  llmTargetLang: 'English',
  // LLM "additional prompt" (v1.0.35): free-text instructions the
  // user adds in the popup, appended to every LLM call after the built-in
  // instruction — tune the translation for their own target language,
  // keep a style, or fix a model habit. Empty by default.
  llmExtraPrompt: '',
  // Statistics bar (v1.0.27): overlay Whisper + LLM numbers, off by default.
  showStats: false
};

let capturing = false;
let capturingTabId = null;
let lastStats = null;

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  const saved = stored.settings || {};
  const settings = { ...DEFAULT_SETTINGS, ...saved };
  // Language-semantics migration (Dec 17, 2026): the old Language field
  // defaulted to 'ru' and doubled as a forced source, so stored values
  // are polluted (default ru, or a target like zh typed into it). Clear
  // it once to auto-detect; a source code set after this build is
  // deliberate and persists.
  if (saved.languageSemantics !== 2) {
    settings.language = '';
    settings.languageSemantics = 2;
    await chrome.storage.local.set({ settings });
  }
  return settings;
}

async function setState(patch) {
  await chrome.storage.local.set({ state: { capturing, tabId: capturingTabId, ...(patch || {}) } });
}

// v1.0.26: MV3 service workers are terminated when idle and restart
// with module state wiped — but chrome.storage.local.state.capturing
// (what the popup reads) still says true. So after the capturing tab
// was closed, onRemoved compared against a wiped capturingTabId
// (null) and never matched, and stopCapture() early-returned on the
// wiped flag without ever clearing storage — the popup stayed stuck
// (Start greyed, Stop lit) and even pressing Stop couldn't recover
// it. Storage is the source of truth: rehydrate memory from it
// before acting.
async function loadState() {
  try {
    const stored = await chrome.storage.local.get('state');
    const s = stored.state || {};
    if (s.capturing) {
      capturing = true;
      capturingTabId = (s.tabId === undefined || s.tabId === null) ? null : s.tabId;
    }
  } catch (e) { /* storage unreadable — memory stands */ }
}

// Capture-state dot (v1.0.23): push the overlay's header state —
// green solid ready, blinking red listening, blinking red/blue LLM,
// solid red dropped, grey stopped. Best-effort: the overlay may not
// be injected (chrome:// pages) or the tab may be gone.
async function sendCaptureState(tabId, state, detail, extra) {
  if (tabId === null || tabId === undefined) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'capture-state', state, detail: detail || '', ...(extra || {}) });
  } catch (e) { /* overlay not there — capture still works */ }
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: [OFFSCREEN_REASON],
    justification: 'Capture tab audio with tabCapture + MediaRecorder and POST chunks to the user-configured local Whisper server.'
  });
}

async function closeOffscreen() {
  try { await chrome.offscreen.closeDocument(); } catch (e) { /* already closed */ }
}

async function startCapture(tabId) {
  if (capturing) return { ok: false, error: 'Already capturing. Stop first.' };
  const settings = await getSettings();
  await ensureOffscreen();
  capturing = true;
  capturingTabId = tabId;
  await setState({ startedAt: Date.now(), error: '' });

  // Inject the overlay into the tab (best-effort; chrome:// pages etc. will fail).
  if (settings.overlayEnabled) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    } catch (e) {
      // Non-fatal: overlay is optional, capture still works.
      console.warn('Tab Whisper: overlay inject failed:', e.message);
    }
  }

  // MV3 fix (v1.0.2): chrome.tabCapture is UNDEFINED in an offscreen
  // document — that was the "Cannot read properties of undefined
  // (reading 'capture')" crash at offscreen.js:120. The service worker
  // is the only place that can call tabCapture.getMediaStreamId().
  // It hands the stream ID to the offscreen doc, which then opens
  // the tab audio via getUserMedia({ chromeMediaSource: 'tab' }).
  let streamId;
  try {
    streamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        if (chrome.runtime.lastError || !id) reject(new Error((chrome.runtime.lastError && chrome.runtime.lastError.message) || 'getMediaStreamId returned no stream ID.'));
        else resolve(id);
      });
    });
  } catch (e) {
    capturing = false;
    capturingTabId = null;
    await setState({ error: e.message });
    await closeOffscreen();
    return { ok: false, error: e.message };
  }

  // Hand the capture job to the offscreen document with the stream ID.
  const reply = await chrome.runtime.sendMessage({
    type: 'offscreen-start',
    tabId,
    streamId,
    settings
  });
  if (!reply || !reply.ok) {
    capturing = false;
    capturingTabId = null;
    await setState({ error: (reply && reply.error) || 'Offscreen capture failed to start.' });
    await closeOffscreen();
    return { ok: false, error: (reply && reply.error) || 'Offscreen capture failed to start.' };
  }
  await setState({});
  await sendCaptureState(tabId, 'ready', '', { chunkSeconds: settings.chunkSeconds });
  return { ok: true };
}

async function stopCapture() {
  await loadState();
  if (!capturing) return { ok: true };
  const tabId = capturingTabId;
  // Clear state FIRST (storage + memory) — the offscreen close below
  // is slow, and the service worker can be terminated mid-cleanup;
  // the popup must never be left showing a dead capture as live.
  capturing = false;
  capturingTabId = null;
  await setState({ stoppedAt: Date.now(), error: '' });
  try {
    await chrome.runtime.sendMessage({ type: 'offscreen-stop' });
  } catch (e) { /* offscreen may already be gone */ }
  await closeOffscreen();
  await sendCaptureState(tabId, 'stopped');
  return { ok: true };
}

async function appendTranscript(line) {
  const stored = await chrome.storage.local.get('transcript');
  const history = stored.transcript || [];
  history.push(line);
  while (history.length > MAX_HISTORY) history.shift();
  await chrome.storage.local.set({ transcript: history });
  // Push live to the overlay in the captured tab.
  if (capturingTabId !== null) {
    chrome.tabs.sendMessage(capturingTabId, { type: 'transcript', line }).catch(() => {});
  }
}


// v1.0.38/40: match a swap to its line by capture id, not chunk alone.
// chunk resets to 0 on every Start while history persists across
// captures, so chunk-only matching landed a swap on an earlier
// capture's same-index line (Dec 2 transcript: [Japanese] "Секунду"
// -> "__________" — a Russian line wearing a Japanese tag inherited
// from an earlier capture). Lines stamped with an id/capture match
// exactly; legacy lines with neither fall back to chunk-only so
// pre-fix history still swaps instead of breaking.
function findLineIndex(list, line) {
  if (line && line.id) return list.findIndex((l) => l.id === line.id);
  if (line && line.capture) return list.findIndex((l) => l.capture === line.capture && l.chunk === line.chunk);
  return list.findIndex((l) => l.chunk === line.chunk);
}
function sameLine(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  if (a.capture && b.capture) return a.capture === b.capture && a.chunk === b.chunk;
  return a.chunk === b.chunk;
}

// LLM pass (v1.0.17): replace one stored/overlay line in place with its
// idiomatic English version. Matched by capture id (v1.0.38) — the
// overlay and the popup history both keep the same line id, so one
// update fixes both.
async function updateTranscript(line) {
  const stored = await chrome.storage.local.get('transcript');
  const history = stored.transcript || [];
  const i = findLineIndex(history, line);
  if (i >= 0) {
    const prev = history[i];
    // Save Transcript in the popup (v1.0.32): keep the source
    // language name — the update overwrites languageName with the target,
    // and the saved file tags the original with its source language.
    history[i] = { ...prev, ...line, originalLanguageName: prev.originalLanguageName || prev.languageName };
    await chrome.storage.local.set({ transcript: history });
  }
  if (capturingTabId !== null) {
    chrome.tabs.sendMessage(capturingTabId, { type: 'transcript-update', line }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await loadState();
    if (msg.type === 'popup-start') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || tab.id === undefined) return sendResponse({ ok: false, error: 'No active tab found.' });
      return sendResponse(await startCapture(tab.id));
    }
    if (msg.type === 'popup-stop') {
      return sendResponse(await stopCapture());
    }
    if (msg.type === 'popup-status') {
      return sendResponse({ ok: true, capturing, tabId: capturingTabId, settings: await getSettings() });
    }
    if (msg.type === 'offscreen-transcript') {
      await appendTranscript(msg.line);
      return sendResponse({ ok: true });
    }
    if (msg.type === 'offscreen-transcript-update') {
      await updateTranscript(msg.line);
      return sendResponse({ ok: true });
    }
    if (msg.type === 'offscreen-error') {
      // A fatal capture error (e.g. tab already captured, no audio).
      // Keep the state visible in the popup; do not silently restart.
      // v1.0.23: also tell the overlay — solid red Dropped with the
      // reason — a dead stream used to freeze the transcript silently.
      const tabId = capturingTabId;
      const err = msg.error || 'Capture error.';
      capturing = false;
      capturingTabId = null;
      await setState({ error: err });
      await closeOffscreen();
      await sendCaptureState(tabId, 'dropped', err);
      return sendResponse({ ok: true });
    }
    if (msg.type === 'offscreen-heartbeat') {
      // One per recorder cycle (~chunkSeconds) — proves the capture
      // loop is alive even through quiet stretches. Relayed to the
      // overlay's watchdog; a missing heartbeat flips the dot to Dropped.
      if (capturingTabId !== null) {
        chrome.tabs.sendMessage(capturingTabId, { type: 'capture-heartbeat' }).catch(() => {});
      }
      return sendResponse({ ok: true });
    }
    if (msg.type === 'offscreen-state') {
      // Listening / ready / LLM transitions computed in the offscreen
      // doc (it owns the dB gate and the LLM calls). Relayed as-is.
      if (capturingTabId !== null) {
        chrome.tabs.sendMessage(capturingTabId, { type: 'capture-state', state: msg.state, detail: msg.detail || '' }).catch(() => {});
      }
      return sendResponse({ ok: true });
    }
    if (msg.type === 'offscreen-status') {
      await setState({ offscreen: msg.status || '' });
      // Relay to the overlay too, as a » status line (Firefox parity):
      // popup state alone doesn't show on the page, and the skip/fallback
      // messages are the ones you actually need to see while watching.
      if (capturingTabId !== null && msg.status) {
        chrome.tabs.sendMessage(capturingTabId, { type: 'status', text: msg.status }).catch(() => {});
      }
      return sendResponse({ ok: true });
    }
    if (msg.type === 'offscreen-stats') {
      // Statistics bar (v1.0.27): latest Whisper + LLM numbers, kept
      // here so the overlay can ask for them when the bar is toggled
      // on mid-capture, and relayed live to the overlay.
      lastStats = msg.stats || null;
      if (capturingTabId !== null) {
        chrome.tabs.sendMessage(capturingTabId, { type: 'stats', stats: msg.stats }).catch(() => {});
      }
      return sendResponse({ ok: true });
    }
    if (msg.type === 'stats-request') {
      return sendResponse({ ok: true, stats: lastStats });
    }
    return sendResponse({ ok: false, error: 'Unknown message: ' + msg.type });
  })();
  return true; // async sendResponse
});

// Keyboard shortcut (v1.0.11): Ctrl+Shift+Y (Cmd+Shift+Y on Mac) toggles
// capture on the active tab. Change it at chrome://extensions/shortcuts.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-capture') return;
  await loadState();
  if (capturing) { await stopCapture(); return; }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) return;
  await startCapture(tab.id);
});

// If the captured tab is closed, stop cleanly.
// v1.0.24: the old tabs.onUpdated auto-stop is GONE — it stopped the
// capture on ANY url change, and cam pages settle their URL (redirect,
// hash/state) shortly after load. First Start died when the settle
// landed; second Start (page settled) stayed solid. A real navigation
// needs no stop here: the tabCapture stream ends, the offscreen
// liveness check fatals, and the dot goes solid red Dropped.
// v1.0.26: loadState() first — the service worker restarts with
// capturingTabId wiped (null), so the old bare comparison never
// matched and the popup stayed stuck after the tab was closed.
chrome.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    await loadState();
    if (tabId === capturingTabId) await stopCapture();
  })();
});

// Reset stale "capturing" state on extension reload / browser restart.
chrome.runtime.onStartup.addListener(async () => {
  capturing = false;
  capturingTabId = null;
  await setState({ error: '' });
});
chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get('settings');
  if (!stored.settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  await setState({ error: '' });
});
