// Tab Whisper — offscreen document
// Runs in an offscreen document (has DOM / MediaRecorder, unlike the
// MV3 service worker). Gets tab audio via getUserMedia with the
// chromeMediaSource:'tab' stream ID supplied by the background
// service worker (chrome.tabCapture is undefined in offscreen docs),
// chunks it with MediaRecorder, and POSTs each chunk to the user's
// own local Whisper server.
// Nothing is sent anywhere else. No third-party service is used.

let mediaRecorder = null;
let stream = null;
let audioCtx = null;
let audioSource = null;
let audioDelay = null;
let chunkTimer = null;
let chunkBlobs = [];
let translateFallbackTried = false;
let settings = null;
let stopped = false;
let chunkIndex = 0;
let inFlight = 0;
let lastDetectedLanguage = '';
// LLM idiom pass (v1.0.17, direct to the user's own LLM — no proxy,
// no Anna persona): rolling buffer of original-language lines and a
// cached model id resolved from GET /v1/models. v1.0.18: the language
// lock is gone — it latched onto the first chunk (English music) and
// then tagged every later line with the locked language, so Russian
// speech came through as [English] and was never sent to the LLM.
let llmContext = [];
let llmModelResolved = null;
let llmErrorShown = false;
// Capture-state dot (v1.0.23): green solid = ready, blinking red =
// listening (chunk above the dB gate, sent to Whisper), blinking
// red/blue = an LLM translation is in flight. audioState is the
// non-LLM state; the displayed state is 'llm' while any callLlm is
// in flight, else audioState. Only pushed on change.
let audioState = 'ready';
let llmInflight = 0;
let lastPushedState = '';
function heartbeat() {
  chrome.runtime.sendMessage({ type: 'offscreen-heartbeat' }).catch(() => {});
}
function pushCaptureState() {
  const computed = llmInflight > 0 ? 'llm' : audioState;
  if (computed === lastPushedState) return;
  lastPushedState = computed;
  chrome.runtime.sendMessage({ type: 'offscreen-state', state: computed }).catch(() => {});
}
// Detected-language names (v1.0.12 / v1.0.11): Whisper returns a 2-letter
// code in verbose_json; map the common ones to a readable name.
const LANGUAGE_NAMES = {
  en: 'English', ru: 'Russian', es: 'Spanish', fr: 'French', de: 'German',
  it: 'Italian', pt: 'Portuguese', uk: 'Ukrainian', pl: 'Polish', ro: 'Romanian',
  nl: 'Dutch', sv: 'Swedish', da: 'Danish', fi: 'Finnish', no: 'Norwegian',
  cs: 'Czech', sk: 'Slovak', hu: 'Hungarian', bg: 'Bulgarian', hr: 'Croatian',
  sr: 'Serbian', el: 'Greek', tr: 'Turkish', ar: 'Arabic', he: 'Hebrew',
  fa: 'Persian', hi: 'Hindi', ja: 'Japanese', ko: 'Korean', zh: 'Chinese',
  th: 'Thai', vi: 'Vietnamese', id: 'Indonesian', ms: 'Malay'
};
function languageName(code) {
  if (!code) return '';
  return LANGUAGE_NAMES[code.toLowerCase()] || code.toUpperCase();
}

// LLM target language (v1.0.25): the user types any language name in the
// popup ("Russian", "Spanish", "Romanian"...), default English. The name
// goes into the prompt as-is; the code is resolved by reverse lookup so
// the skip gate can compare codes. Unknown name -> '' -> nothing is
// skipped (every line is sent; the LLM just translates into the name).
function llmTargetName() {
  const name = (settings.llmTargetLang || 'English').trim();
  return name || 'English';
}
function llmTargetCode() {
  const name = llmTargetName().toLowerCase();
  for (const code in LANGUAGE_NAMES) {
    if (LANGUAGE_NAMES[code].toLowerCase() === name) return code;
  }
  return '';
}

// Hallucination blocklist (Firefox parity, Nov 25): phrases Whisper
// invents on music/silence. Exact-match only (case-insensitive,
// punctuation-insensitive).
const HALLUCINATIONS = [
  'thanks for watching', 'thank you for watching', 'thanks for watching!',
  'thank you for watching!', 'продолжение следует', 'продолжение следует...',
  'субтитры сделал dimatorzok', 'субтитры сделал dimatorzok'
];
function isHallucination(text) {
  const n = text.toLowerCase().replace(/[…\.\!\?]+$/g, '').trim();
  return HALLUCINATIONS.includes(n);
}

// dB gate (Firefox parity, Nov 25): peak dBFS in the current chunk,
// sampled from an AnalyserNode tapped off the tab audio. A chunk whose
// peak is below settings.minDb (default -40) is never sent to Whisper.
// NOTE: this is the ONLY gate — do NOT re-add vad_filter server-side,
// it killed real Russian speech over music in v1.0.9. Double-VAD can
// silently discard pre-gated speech.
let analyser = null;
let gateTimer = null;
let chunkPeakDb = -Infinity;
function dbOf(rms) { return rms <= 0 ? -Infinity : 20 * Math.log10(rms); }
function startGate() {
  try {
    if (!audioCtx || !audioSource) return;
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    audioSource.connect(analyser); // tap only — parallel to the passthrough delay, NOT in series, no sound change
    const buf = new Float32Array(analyser.fftSize);
    gateTimer = setInterval(() => {
      if (!analyser || stopped) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const db = dbOf(Math.sqrt(sum / buf.length));
      if (db > chunkPeakDb) chunkPeakDb = db;
    }, 100);
  } catch (e) {
    console.log('[TabWhisper] dB gate unavailable:', e.message);
  }
}
function stopGate() {
  try { if (gateTimer) clearInterval(gateTimer); } catch (e) {}
  gateTimer = null;
  try { if (analyser) analyser.disconnect(); } catch (e) {}
  analyser = null;
}

function status(text) {
  chrome.runtime.sendMessage({ type: 'offscreen-status', status: text }).catch(() => {});
}

function fatal(error) {
  stopInternal();
  chrome.runtime.sendMessage({ type: 'offscreen-error', error }).catch(() => {});
}

// Derive the correct OpenAI-compatible endpoint from the configured URL.
// - task=translate -> .../v1/audio/translations (no language param; output is English)
// - task=transcribe -> .../v1/audio/transcriptions (language param is honoured)
// Accepts a full transcriptions URL, a translations URL, or a bare
// base URL such as http://localhost:8080/v1  or  http://localhost:8080/api/v1
function endpointFor(task, configuredUrl) {
  let base = (configuredUrl || '').trim().replace(/\/+$/, '');
  if (!base) base = 'http://localhost:8080/v1/audio/transcriptions';
  const want = task === 'translate' ? 'translations' : 'transcriptions';
  if (base.endsWith('/audio/transcriptions') || base.endsWith('/audio/translations')) {
    return base.replace(/\/audio\/(transcriptions|translations)$/, '/audio/' + want);
  }
  if (base.endsWith('/audio')) return base + '/' + want;
  if (base.endsWith('/v1') || base.endsWith('/api/v1')) return base + '/audio/' + want;
  // Bare host, e.g. http://localhost:8080 — assume OpenAI-compatible /v1 layout.
  return base + '/v1/audio/' + want;
}

// LLM idiom pass (v1.0.17) — direct POST to the user's own LLM,
// OpenAI-compatible /v1/completions (plain, NOT chat — v1.0.22). The
// URL and model are user-editable in the popup, exactly like the
// Whisper URL. Accepts a full completions URL, a /v1 or /api/v1 base,
// or a bare host (http://host:8080) and derives the endpoint.
function llmUrlFor(configuredUrl) {
  let base = (configuredUrl || '').trim().replace(/\/+$/, '');
  if (!base) base = 'http://localhost:8080/v1/completions';
  if (base.endsWith('/v1/completions') || base.endsWith('/api/v1/completions')) return base;
  // v1.0.22: a stored /v1/chat/completions URL (the old default) is
  // rewritten to /v1/completions — the chat endpoint is dead for this
  // use, see callLlm.
  if (base.endsWith('/v1/chat/completions') || base.endsWith('/api/v1/chat/completions')) return base.replace(/\/chat\/completions$/, '/completions');
  if (base.endsWith('/v1/chat') || base.endsWith('/api/v1/chat')) return base.replace(/\/chat$/, '/completions');
  if (base.endsWith('/v1') || base.endsWith('/api/v1')) return base + '/completions';
  return base + '/v1/completions';
}

function llmModelsUrl(configuredUrl) {
  // Same base as the completions URL, with /v1/models (or /api/v1/models).
  const completionsUrl = llmUrlFor(configuredUrl);
  return completionsUrl.replace(/\/completions$/, '/models');
}

// Resolve the model id the server actually reports (GET /v1/models),
// once per capture. llama.cpp with no --alias reports the full file
// path — the model id as your server reports it (GET /v1/models).
// Falls back to the popup's llmModel field when /v1/models fails.
async function resolveLlmModel() {
  if (llmModelResolved) return llmModelResolved;
  llmModelResolved = settings.llmModel || '';
  // v1.0.21: 5s timeout — without one a hung GET stalls callLlm
  // silently forever (no error, no status line, looks like the LLM is
  // never called). Fall back to the configured model on timeout.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(llmModelsUrl(settings.llmUrl), { method: 'GET', signal: controller.signal });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const id = data && data.data && data.data[0] && data.data[0].id;
      if (id) llmModelResolved = id;
    }
  } catch (e) { /* server didn't answer /v1/models — use the configured model */ }
  finally { clearTimeout(timer); }
  return llmModelResolved;
}

// Translate one original-language line to the user's target language
// (default idiomatic English).
// v1.0.22: plain /v1/completions, NOT /v1/chat/completions. The chat
// endpoint wraps the prompt in the model's think template, and reasoning
// models burn the whole 15s timeout on every call — enable_thinking:
// false (top-level AND chat_template_kwargs) are both ignored, proven
// Dec 1, 2026 (reasoning_content "Г" in the second chunk either way).
// Completions has no chat template, so the model just outputs the
// translation (verified Dec 1: first token " Lord"). max_tokens 256 is
// plenty with no reasoning to burn; stop at newline keeps it to one line.
// Clean translation prompt only — NOT Anna's persona prompt.
async function callLlm(originalText, lang, contextLines) {
  const url = llmUrlFor(settings.llmUrl);
  const model = await resolveLlmModel();
  const langName = languageName(lang);
  const target = llmTargetName();
  const context = (contextLines || []).map((l) => l.text).join('\n');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt: 'Translate this ' + langName + ' (' + lang + ') to natural, idiomatic ' + target + '. Preserve idioms and slang as meaning, not word for word. If an idiom has no ' + target + ' equivalent, give its meaning in plain ' + target + '. Return only the translation.' + (context ? '\n\nPrevious lines for context:\n' + context + '\n\nLine to translate:\n' : '\n\n') + originalText + '\n\n' + target + ':',
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: 256,
        stop: ['\n']
      }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error('LLM HTTP ' + res.status);
    const data = await res.json().catch(() => ({}));
    const out = data && data.choices && data.choices[0] && data.choices[0].text;
    const text = (out || '').trim();
    if (!text) throw new Error('LLM returned empty content');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function postChunk(blob, index) {
  if (stopped) return;
  inFlight++;
  // LLM pass (v1.0.17): when on, Whisper is forced to transcribe
  // (auto-detect, same language it hears) — translate mode would give
  // us literal English with no Russian source left for the LLM to fix.
  const llmOn = !!(settings && settings.llmEnabled === true);
  const effectiveTask = llmOn ? 'transcribe' : settings.task;
  const url = endpointFor(effectiveTask, settings.whisperUrl);
  const form = new FormData();
  // Whisper servers key off the filename extension for format sniffing.
  form.append('file', blob, 'chunk-' + index + '.webm');
  form.append('model', settings.model || 'whisper-1');
  // verbose_json (v1.0.12): 'json' returns text only — verbose_json also
  // returns the auto-detected source language, duration, and segments.
  // fedirz faster-whisper-server supports it; it's standard OpenAI.
  form.append('response_format', 'verbose_json');
  // No language param when the LLM pass is on: auto-detect is the point.
  if (effectiveTask === 'transcribe' && settings.language && !llmOn) {
    form.append('language', settings.language);
  }
  // temperature left at server default; low temp = less hallucination on short chunks.
  form.append('temperature', '0');
  // VAD REMOVED (v1.0.9): vad_filter=true killed all real translation
  // in a live Russian room — the speaker's Russian over background music was
  // classified as non-speech and dropped. Back to no VAD; hallucinated
  // music lines are the lesser evil vs. losing her actual speech.

  const headers = {};
  if (settings.apiKey) headers['Authorization'] = 'Bearer ' + settings.apiKey;

  try {
    const res = await fetch(url, { method: 'POST', headers, body: form });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const msg = 'Whisper HTTP ' + res.status + ' on ' + url + (body ? ' — ' + body.slice(0, 300) : '') +
        '. Check the Whisper URL in the popup (OpenWebUI uses /api/v1/audio/transcriptions, plain whisper.cpp / faster-whisper servers use /v1/audio/transcriptions).';
      // fedirz faster-whisper-server may not implement /v1/audio/translations:
      // fall back to /v1/audio/transcriptions once and keep capturing.
      // 500 too (Firefox parity): the server crashes on a silent/music
      // chunk — usually language detection, or the model OOMing against
      // the LLM on GPU 0. Transcriptions usually succeeds where
      // translations 500s; you get Russian text instead of nothing.
      if ((res.status === 404 || res.status === 405 || res.status === 500) && settings.task === 'translate' && !llmOn && !translateFallbackTried) {
        translateFallbackTried = true;
        settings.task = 'transcribe';
        status('Translations endpoint ' + res.status + ' on this server — falling back to transcriptions (Russian text), keep capturing. Check docker logs whisper-openai for the 500 cause.');
        return;
      }
      if (res.status === 401 || res.status === 403) {
        fatal(msg);
        return;
      }
      status(msg);
      return;
    }
    const data = await res.json().catch(() => ({}));
    const text = (data.text || '').trim();
    const lang = (data.language || '').toLowerCase();
    // Per-chunk language (v1.0.18 fix): the v1.0.17 lock latched onto
    // the first chunk — in a room playing English music that was 'en' —
    // and then tagged every later line with the locked language. Russian
    // speech arrived tagged [English] and the LLM gate (locked !== 'en')
    // skipped it, and the lock could never switch: speech/music
    // alternate, and every English music chunk reset the pending
    // counter, so 'ru' never got 2 chunks in a row. Each line now uses
    // its own chunk's detection, with a script veto: Cyrillic text
    // Whisper called 'en' is Russian (short/noisy chunks mis-detect).
    let lineLang = lang;
    if (/[\u0400-\u04FF]/.test(text)) {
      if (!['ru', 'uk', 'bg', 'sr', 'mk'].includes(lineLang)) lineLang = 'ru';
    }
    if (lang && lang !== lastDetectedLanguage) {
      lastDetectedLanguage = lang;
      status('Detected language: ' + languageName(lang) + ' (' + lang + ') — Whisper guesses from the first seconds of a chunk, so a short/noisy chunk can mis-detect.');
    }
    if (text && isHallucination(text)) {
      console.log('[TabWhisper] dropped hallucination:', text);
      return;
    }
    if (text && text.toLowerCase() !== '[silence]') {
      const line = {
        at: new Date().toISOString(),
        chunk: index,
        text,
        language: lineLang || undefined,
        languageName: lineLang ? languageName(lineLang) : undefined
      };
      // Show the original-language line immediately — it never stalls.
      // NOTE: with one transcribe call there is no literal English to
      // show first (translate mode would give literal English but no
      // Russian source for the LLM). The LLM translation swaps in, in
      // place, when it returns. A second Whisper call just for literal
      // English would double GPU load on your server — not done.
      chrome.runtime.sendMessage({ type: 'offscreen-transcript', line }).catch(() => {});
      if (llmOn && lineLang && lineLang !== llmTargetCode()) {
        // Rolling context: last N original lines, including this one.
        const maxCtx = Math.max(1, Math.min(20, Number(settings.llmContextLines) || 8));
        llmContext.push({ text, language: lineLang });
        while (llmContext.length > maxCtx) llmContext.shift();
        const contextForCall = llmContext.slice(0, -1);
        llmInflight++;
        pushCaptureState();
        callLlm(text, lineLang, contextForCall).then((llmText) => {
          if (stopped) return;
          chrome.runtime.sendMessage({
            type: 'offscreen-transcript-update',
            line: { ...line, text: llmText, language: llmTargetCode() || undefined, languageName: llmTargetName() + ' (LLM)', llm: true, originalText: text }
          }).catch(() => {});
        }).catch((e) => {
          // Never block the live feed on the LLM. One status line per
          // capture session, then stay silent — the original line stays.
          if (!llmErrorShown) {
            llmErrorShown = true;
            status('LLM at ' + llmUrlFor(settings.llmUrl) + ' failed (' + e.message + ') — staying on the original text. Check the LLM URL / model in the popup.');
          }
          console.log('[TabWhisper] LLM failed for chunk', index, ':', e.message);
        }).finally(() => { llmInflight--; pushCaptureState(); });
      }
    }
  } catch (e) {
    // Network error = Whisper server not reachable. This is the most
    // common first-run failure (server not started / wrong port).
    status('Whisper unreachable at ' + url + ': ' + e.message +
      '. Is your local Whisper / OpenWebUI server running?');
  } finally {
    inFlight--;
  }
}

function stopInternal() {
  stopped = true;
  stopGate();
  try { if (chunkTimer) clearTimeout(chunkTimer); } catch (e) {}
  chunkTimer = null;
  try { if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop(); } catch (e) {}
  try { if (audioSource) audioSource.disconnect(); } catch (e) {}
  try { if (audioDelay) audioDelay.disconnect(); } catch (e) {}
  try { if (audioCtx) audioCtx.close(); } catch (e) {}
  audioCtx = null;
  audioSource = null;
  audioDelay = null;
  try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  mediaRecorder = null;
  stream = null;
}

async function start(tabId, newSettings, streamId) {
  settings = newSettings;
  stopped = false;
  chunkIndex = 0;
  // LLM pass state (v1.0.17): fresh per capture.
  llmContext = [];
  llmModelResolved = null;
  llmErrorShown = false;

  const chunkMs = Math.max(3, Math.min(60, Number(settings.chunkSeconds) || 10)) * 1000;

  // Pick a recorder MIME type the browser actually supports.
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    ''
  ];
  const mimeType = candidates.find((m) => { try { return !m || MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }) || '';

  if (!streamId) {
    return { ok: false, error: 'No tab stream ID from background. Reload the extension and try again.' };
  }

  // Open the tab's audio stream. This is the MV3-correct way:
  // getUserMedia with chromeMediaSource:'tab' + the stream ID from
  // chrome.tabCapture.getMediaStreamId() in the service worker.
  let capturedStream;
  try {
    capturedStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });
  } catch (e) {
    return { ok: false, error: 'getUserMedia(tab) failed: ' + e.message + '. Make sure the tab is actually playing sound and try again.' };
  }

  stream = capturedStream;
  const audioTracks = stream.getAudioTracks();
  if (!audioTracks.length) {
    stopInternal();
    return { ok: false, error: 'Tab has no audio track. Make sure the tab is actually playing sound (unmute the tab / video) and try again.' };
  }
  // AUDIO PASSTHROUGH (v1.0.4): tab capture mutes the tab in your
  // speakers — the audio only goes to the stream. Route it back
  // through an AudioContext so you can still hear her while recording.
  try {
    // Buffered passthrough (v1.0.8): 'playback' latency hint + a 300ms
    // DelayNode buffer smooths out the choppy/breaking-up audio you
    // hear. Costs ~300ms of extra listen delay, worth it for stability.
    audioCtx = new AudioContext({ latencyHint: 'playback' });
    audioSource = audioCtx.createMediaStreamSource(stream);
    audioDelay = audioCtx.createDelay(1.0);
    audioDelay.delayTime.value = 0.3;
    audioSource.connect(audioDelay);
    audioDelay.connect(audioCtx.destination);
    await audioCtx.resume();
    startGate();
  } catch (e) {
    status('Audio passthrough failed (capture still running): ' + e.message);
  }

  const cycleMs = chunkMs;
  function recordCycle() {
    if (stopped) return;
    // v1.0.23: a dead tabCapture stream used to spin here forever on
    // empty blobs (<1000 bytes → silent recurse, no status, overlay
    // frozen with no notice). Fail loud instead — the overlay dot
    // flips to solid red Dropped with this reason.
    if (!stream || !stream.active || !stream.getAudioTracks().some((t) => t.readyState === 'live')) {
      fatal('Tab audio stream ended — the tab stopped sending audio. Stop and Start again.');
      return;
    }
    heartbeat();
    chunkBlobs = [];
    chunkPeakDb = -Infinity; // reset dB peak for this chunk
    try {
      mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch (e) {
      fatal('MediaRecorder failed: ' + e.message);
      return;
    }
    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size) chunkBlobs.push(event.data);
    };
    mediaRecorder.onerror = (event) => {
      fatal('MediaRecorder error: ' + (event.error ? event.error.message : 'unknown'));
    };
    mediaRecorder.onstop = () => {
      if (stopped) return;
      // One complete, standalone WebM per cycle — timeslice blobs after
      // the first lack a header and Whisper could not decode them, which
      // is why only the first line ever translated.
      const blob = new Blob(chunkBlobs, { type: mimeType || 'audio/webm' });
      if (blob.size >= 1000) {
        // dB GATE: skip this chunk entirely if nothing loud enough
        // happened in it — don't send silence to Whisper, it just
        // hallucinates "Thanks for watching!" / "Продолжение следует..."
        const minDb = (settings && typeof settings.minDb === 'number') ? settings.minDb : -40;
        if (chunkPeakDb < minDb) {
          // v1.0.16: suppressible via showSkipped setting (overlay gear /
          // popup checkbox). Chunks are still skipped — only the » line is hidden.
          if (settings.showSkipped !== false) status('Skipped quiet chunk (peak ' + (chunkPeakDb === -Infinity ? '-inf' : chunkPeakDb.toFixed(1)) + ' dB < ' + minDb + ' dB) — not sent to Whisper.');
          audioState = 'ready'; pushCaptureState();
          recordCycle();
          return;
        }
        const index = chunkIndex++;
        postChunk(blob, index);
        audioState = 'listening'; pushCaptureState();
      } else {
        // Tiny/empty blob — stream alive but no audio in this chunk.
        audioState = 'ready'; pushCaptureState();
      }
      recordCycle();
    };
    try {
      mediaRecorder.start();
      chunkTimer = setTimeout(() => {
        try { if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop(); } catch (e) {}
      }, cycleMs);
    } catch (e) {
      fatal('MediaRecorder start failed: ' + e.message);
      return;
    }
  }
  recordCycle();
  audioState = 'ready';
  lastPushedState = '';
  pushCaptureState();
  // LLM pass (v1.0.17): show the endpoint actually used — transcribe,
  // not translate, when the LLM toggle is on.
  status('Capturing tab audio, ' + (chunkMs / 1000) + 's chunks -> ' + endpointFor(settings.llmEnabled === true ? 'transcribe' : settings.task, settings.whisperUrl) + (settings.llmEnabled === true ? ' + LLM ' + llmUrlFor(settings.llmUrl) : ''));
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === 'offscreen-start') {
      return sendResponse(await start(msg.tabId, msg.settings, msg.streamId));
    }
    if (msg.type === 'offscreen-stop') {
      stopInternal();
      return sendResponse({ ok: true });
    }
    return sendResponse({ ok: false, error: 'Unknown message: ' + msg.type });
  })();
  return true;
});
