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
// v1.0.38: capture epoch — fresh on every Start, stamps every line
// (line.id = captureId + ':' + chunk) so swaps can't collide across
// captures when chunkIndex resets to 0.
let captureId = '';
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

// Statistics bar (v1.0.27): Whisper + LLM numbers for the overlay.
// Reset per capture in start(). 'lost' = LLM work that never produced
// a usable line: calls killed by the 15s timeout (AbortError), and
// calls truncated by max_tokens (finish_reason 'length'). A timeout
// counts as both failed AND lost; a truncation counts as lost but the
// partial text still swaps in, so it also counts as swapped.
let stats = freshStats();
function freshStats() {
  return { whisperMs: null, whisperSent: 0, whisperSkipped: 0, whisperFailed: 0, llmTps: null, llmMs: null, llmSwapped: 0, llmFailed: 0, llmLost: 0 };
}
function pushStats() {
  chrome.runtime.sendMessage({ type: 'offscreen-stats', stats: { ...stats } }).catch(() => {});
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
  th: 'Thai', vi: 'Vietnamese', id: 'Indonesian', ms: 'Malay',
  mk: 'Macedonian', yue: 'Cantonese'
};
function languageName(code) {
  if (!code) return '';
  return LANGUAGE_NAMES[code.toLowerCase()] || code.toUpperCase();
}

// Target language ("Translate to"): code OR name — en/English, de/German,
// ru/Russian, zh/Chinese, yue/Cantonese. This is the OUTPUT language only;
// it is never sent to Whisper as the source `language` parameter (that leak
// was the Dec 17 bug: target zh forced Chinese transcription). Unknown name
// -> code '' -> nothing is skipped (every line goes to the LLM, which
// translates into the name as typed).
const TARGET_ALIASES = { cn: 'zh', mandarin: 'zh', 'simplified chinese': 'zh', 'traditional chinese': 'zh' };
function llmTargetRaw() {
  return ((settings && settings.llmTargetLang) || 'English').trim() || 'English';
}
function llmTargetCode() {
  const raw = llmTargetRaw().toLowerCase();
  if (LANGUAGE_NAMES[raw]) return raw;
  if (TARGET_ALIASES[raw]) return TARGET_ALIASES[raw];
  for (const code in LANGUAGE_NAMES) {
    if (LANGUAGE_NAMES[code].toLowerCase() === raw) return code;
  }
  return '';
}
function llmTargetName() {
  const raw = llmTargetRaw();
  // Code typed (zh) -> canonical name (Chinese) for prompt + overlay tag.
  // Name typed -> as typed, so "Traditional Chinese" stays distinct.
  const lower = raw.toLowerCase();
  if (LANGUAGE_NAMES[lower]) return LANGUAGE_NAMES[lower];
  if (TARGET_ALIASES[lower] && lower.length <= 3) return LANGUAGE_NAMES[TARGET_ALIASES[lower]];
  return raw;
}
// Language semantics (Dec 17, 2026):
// - Transcribe + LLM off: native speech -> same-language text, source
//   auto-detected per chunk unless Source language forces a code.
// - Translate + target English + LLM off: Whisper /translations
//   (auto-detect source, English out — the only output that endpoint has).
// - LLM checkbox on (either Task), OR Translate with a non-English
//   target: native transcribe first, then LLM -> target. Whisper cannot
//   output non-English, so a non-English target forces the LLM pass
//   even with the checkbox unchecked — no silent English.
function llmPassOn() {
  if (!settings) return false;
  if (settings.llmEnabled === true) return true;
  return settings.task === 'translate' && llmTargetCode() !== 'en';
}
function modeSummary() {
  const src = settings.language ? 'source forced to ' + settings.language : 'source auto-detect';
  if (llmPassOn()) return 'transcribe native (' + src + ') -> LLM ' + llmTargetName();
  if (settings.task === 'translate') return 'translate to English via Whisper (' + src + ' ignored by /translations)';
  return 'transcribe native, no translation (' + src + ')';
}

// Hallucination blocklist (Firefox parity, Nov 25; expanded Dec 2): phrases
// Whisper invents on music/silence. Exact-match only, after normalizing
// (lowercase, strip leading/trailing punctuation incl. ¡ ¿, collapse spaces).
// The "thank you for watching" family comes in every language Whisper knows —
// silence hallucinations aren't English-only. Bare "thank you" / "gracias"
// are NOT blocked: real speech says those too.
const HALLUCINATIONS = [
  'thank you for watching', 'thanks for watching',
  'thank you for watching until the end', 'thanks for watching until the end',
  'ご視聴ありがとうございました', 'ご視聴ありがとうございます',
  '시청해주셔서 감사합니다', '시청해 주셔서 감사합니다',
  'gracias por ver', 'gracias por ver el video', 'gracias por mirar',
  'suscríbete', 'suscríbete al canal', 'suscribete', 'suscribete al canal',
  'obrigado por assistir', 'obrigada por assistir', 'inscreva-se no canal',
  "merci d'avoir regardé", 'merci de regarder',
  'danke fürs zuschauen', 'danke fürs zusehen',
  'спасибо за просмотр', 'спасибо что смотрели', 'спасибо за внимание',
  'дякую за перегляд', 'дякую за увагу',
  'grazie per la visione', 'grazie per aver guardato',
  'izlediğiniz için teşekkürler', 'izlediğiniz için teşekkür ederim',
  'продолжение следует', 'субтитры сделал dimatorzok'
];
function isHallucination(text) {
  const n = text.toLowerCase().trim()
    .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
    .replace(/^[¡¿"'«»(\[\s]+/, '')
    .replace(/[….\!\?\)\]»"'’\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Silence came back as bare punctuation (".", "…", "?") — nothing to show.
  if (!n) return true;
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

// Stream watchdog (v1.0.26): the only dead-stream check used to live
// inside recordCycle(), which only runs on MediaRecorder events — if
// the recorder stalls after the tab's tracks end, nothing ever
// fatals and the capture spins silently. This timer checks the
// stream directly every 5s, independent of recorder events.
let streamWatchdog = null;
function startStreamWatchdog() {
  try { if (streamWatchdog) clearInterval(streamWatchdog); } catch (e) {}
  streamWatchdog = setInterval(() => {
    if (stopped) return;
    if (!stream || !stream.active || !stream.getAudioTracks().some((t) => t.readyState === 'live')) {
      fatal('Tab audio stream ended — the tab stopped sending audio. Stop and Start again.');
    }
  }, 5000);
}
function stopStreamWatchdog() {
  try { if (streamWatchdog) clearInterval(streamWatchdog); } catch (e) {}
  streamWatchdog = null;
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
// once per capture. Some servers report the full file path as the
// model id — the model id as your server reports it (GET /v1/models).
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
// endpoint wraps the prompt in the model's think template, and reasoning models
// reasons for the whole 15s timeout on every call — enable_thinking:
// false (top-level AND chat_template_kwargs) are both ignored, proven
// Dec 1, 2026 (reasoning_content "Г" in the second chunk either way).
// Completions has no chat template, so the model just outputs the
// translation (verified Dec 1: first token " Lord"). max_tokens 256 is
// plenty with no reasoning to burn; stop at newline keeps it to one line.
// Clean translation prompt only — NOT Anna's persona prompt.
// LLM prompt (v1.0.35): the base instruction plus the user's own
// "additional prompt" from the popup, if any. The guard sentence is for
// the two failure modes seen Dec 2, 2026 — the model answering "?" to a
// fragmented line, and answering "Song" instead of translating a lyric.
function llmInstruction(langName, lang, target) {
  let instruction = 'Translate this ' + langName + ' (' + lang + ') to natural, idiomatic ' + target + '. Preserve idioms and slang as meaning, not word for word. If an idiom has no ' + target + ' equivalent, give its meaning in plain ' + target + '. Return only the translation. Always translate the line itself — never reply with only punctuation, and never describe or label the line instead of translating it. Translate only the line to translate — do not repeat or re-translate an earlier line from the context.';
  const extra = (settings.llmExtraPrompt || '').trim();
  if (extra) instruction += '\n' + extra;
  return instruction;
}


// v1.0.38/40: client-side enforcement of the v1.0.35/37 guard sentence.
// The model still returns degenerate output ("?" 15:06:01, "(blank)"
// 15:06:10, "__________" 14:58:27, Dec 2 transcript) — reject it and
// retry once instead of swapping it in. Legitimate short translations
// ("Yes.", "Hi!", "No.") contain letters and pass.
// v1.0.40/42: the model also annotates instead of translating — fluent
// meta-commentary ("(or: ...) — the phrase is a sign-off, literally ...",
// Dec 3, Igor sign-off translated twice 60s apart). The junk checks above
// can't catch fluent text, so reject the markers: parenthetical
// alternatives, dash-led explanations, "literally" + a quote, and
// single-word labels ("Song" for a song title, Dec 2).
// v1.0.42/44: slash-separated alternative lists ("A / B / C", Dec 3
// 17:55:55 — three translations of one line joined by " / "). Reject when
// " / " splits into 2+ segments of 3+ words each; token pairs ("and/or",
// "AC/DC", "10 / 20") and short ranges ("5 / 6 pm") have a segment under
// 3 words, so they pass. Two-word alternatives ("the cat / the dog") also
// pass — the observed failure is full-sentence lists, and that is the
// trade-off.
function isDegenerateLlmOutput(text) {
  const t = (text || '').trim();
  if (!t) return true;
  if (t.toLowerCase() === '(blank)') return true;
  if (/^_+$/.test(t)) return true;
  if (/^[\p{P}\p{S}]+$/u.test(t)) return true; // punctuation/symbols only: "?", "...", "__________"
  if (/^\(?\s*(song|lyrics|subtitle|subtitles|title|chorus)[\p{P}\s]*$/iu.test(t)) return true; // single-word label, not a translation
  if (/\((or|also|alternatively|alt)\s*:/i.test(t)) return true; // "(or: ...)" alternative
  if (/[-\u2013\u2014]\s*(the phrase is|this phrase|meaning|i\.e\.|this (is|means)|in other words|a sign-off|an idiom)/i.test(t)) return true; // "— the phrase is ..."
  if (/\bliterally\s*[\u201c"']/i.test(t)) return true; // 'literally "..."'
  if (/\bthe phrase is\b/i.test(t)) return true;
  const slashParts = t.split(' / ');
  if (slashParts.length >= 2 && slashParts.every((p) => p.trim().split(/\s+/).length >= 3)) return true; // "A / B / C" alternatives
  return false;
}

async function callLlm(originalText, lang, contextLines) {
  const url = llmUrlFor(settings.llmUrl);
  const model = await resolveLlmModel();
  const langName = languageName(lang);
  const target = llmTargetName();
  const context = (contextLines || []).map((l) => l.text).join('\n');
  // v1.0.38/40: one attempt = one 15s budget. Degenerate output
  // (empty / punctuation-only / underscores / "(blank)") is
  // retried ONCE with the same prompt; fetch errors and aborts
  // throw straight through — the caller's failed/lost accounting
  // (AbortError = lost) applies to them, unchanged.
  async function callOnce() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const llmT0 = Date.now();
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          prompt: llmInstruction(langName, lang, target) + (context ? '\n\nPrevious lines for context:\n' + context + '\n\nLine to translate:\n' : '\n\n') + originalText + '\n\n' + target + ':',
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
      return { text: (out || '').trim(), data, ms: Date.now() - llmT0 };
    } finally {
      clearTimeout(timer);
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await callOnce();
    if (!isDegenerateLlmOutput(result.text)) {
      // Stats (v1.0.27): last-call latency + tokens/sec from
      // the response timings, and a length truncation counts as lost
      // (tail never made). Only the accepted attempt counts — a
      // discarded junk attempt is neither swapped nor lost.
      stats.llmMs = result.ms;
      if (result.data && result.data.timings && typeof result.data.timings.predicted_per_second === 'number') stats.llmTps = result.data.timings.predicted_per_second;
      if (result.data && result.data.choices && result.data.choices[0] && result.data.choices[0].finish_reason === 'length') stats.llmLost++;
      pushStats();
      return result.text;
    }
    console.log('[TabWhisper] LLM degenerate output, retrying once:', JSON.stringify(result.text));
  }
  throw new Error('LLM returned degenerate output after 1 retry');
}

async function postChunk(blob, index) {
  if (stopped) return;
  inFlight++;
  // LLM pass (v1.0.17): when on, Whisper is forced to transcribe
  // (auto-detect, same language it hears) — translate mode would give
  // us literal English with no Russian source left for the LLM to fix.
  const llmOn = llmPassOn();
  const effectiveTask = llmOn ? 'transcribe' : settings.task;
  const url = endpointFor(effectiveTask, settings.whisperUrl);
  const form = new FormData();
  // Whisper servers key off the filename extension for format sniffing.
  form.append('file', blob, 'chunk-' + index + '.webm');
  form.append('model', settings.model || 'whisper-1');
  // verbose_json (v1.0.12): 'json' returns text only — verbose_json also
  // returns the auto-detected source language, duration, and segments.
  // faster-whisper-server supports it; it's standard OpenAI.
  form.append('response_format', 'verbose_json');
  // Source language only: blank/auto = no param = Whisper auto-detects
  // per chunk. A code here FORCES that source (deliberate override for a
  // monolingual room Whisper keeps mis-detecting). The Translate-to
  // target must never land in this parameter.
  if (effectiveTask === 'transcribe' && settings.language) {
    form.append('language', settings.language);
  }
  // temperature left at server default; low temp = less hallucination on short chunks.
  form.append('temperature', '0');
  // VAD REMOVED (v1.0.9): vad_filter=true killed all real translation
  // in a live room — Russian speech over background music was
  // classified as non-speech and dropped. Back to no VAD; hallucinated
  // music lines are the lesser evil vs. losing her actual speech.

  const headers = {};
  if (settings.apiKey) headers['Authorization'] = 'Bearer ' + settings.apiKey;

  const whisperT0 = Date.now();
  try {
    const res = await fetch(url, { method: 'POST', headers, body: form });
    if (!res.ok) {
      stats.whisperFailed++; pushStats();
      const body = await res.text().catch(() => '');
      const msg = 'Whisper HTTP ' + res.status + ' on ' + url + (body ? ' — ' + body.slice(0, 300) : '') +
        '. Check the Whisper URL in the popup (OpenWebUI uses /api/v1/audio/transcriptions, plain whisper.cpp / faster-whisper servers use /v1/audio/transcriptions).';
      // faster-whisper-server may not implement /v1/audio/translations:
      // fall back to /v1/audio/transcriptions once and keep capturing.
      // 500 too (Firefox parity): the server crashes on a silent/music
      // chunk — usually language detection, or the model OOMing against
      // the LLM on the same GPU. Transcriptions usually succeeds where
      // translations 500s; you get Russian text instead of nothing.
      if ((res.status === 404 || res.status === 405 || res.status === 500) && settings.task === 'translate' && !llmOn && !translateFallbackTried) {
        translateFallbackTried = true;
        settings.task = 'transcribe';
        status('Translations endpoint ' + res.status + ' on this server — falling back to native transcription (no translation), keep capturing. Check the Whisper server logs for the ' + res.status + ' cause.');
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
    stats.whisperMs = Date.now() - whisperT0;
    stats.whisperSent++;
    pushStats();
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
        id: captureId + ':' + index,
        capture: captureId,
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
      // English would double GPU load — not done.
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
          stats.llmSwapped++;
          pushStats();
          chrome.runtime.sendMessage({
            type: 'offscreen-transcript-update',
            line: { ...line, text: llmText, language: llmTargetCode() || undefined, languageName: llmTargetName() + ' (LLM)', llm: true, originalText: text }
          }).catch(() => {});
        }).catch((e) => {
          // Never block the live feed on the LLM. One status line per
          // capture session, then stay silent — the original line stays.
          stats.llmFailed++;
          // A 15s-timeout abort loses everything the server generated
          // so far (non-streaming returns nothing) — that counts as lost.
          if (e && e.name === 'AbortError') stats.llmLost++;
          pushStats();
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
    stats.whisperFailed++; pushStats();
    status('Whisper unreachable at ' + url + ': ' + e.message +
      '. Is your local Whisper / OpenWebUI server running?');
  } finally {
    inFlight--;
  }
}

function stopInternal() {
  stopped = true;
  stopGate();
  stopStreamWatchdog();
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
  captureId = 'c' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  // LLM pass state (v1.0.17): fresh per capture.
  llmContext = [];
  llmModelResolved = null;
  llmErrorShown = false;
  stats = freshStats(); pushStats();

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
          stats.whisperSkipped++; pushStats();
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
  startStreamWatchdog();
  audioState = 'ready';
  lastPushedState = '';
  pushCaptureState();
  // Show the endpoint + mode actually in effect, so source vs target
  // is verifiable from the first status line.
  status('Capturing tab audio, ' + (chunkMs / 1000) + 's chunks -> ' + endpointFor(llmPassOn() ? 'transcribe' : settings.task, settings.whisperUrl) + (llmPassOn() ? ' + LLM ' + llmUrlFor(settings.llmUrl) : '') + ' | mode: ' + modeSummary());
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
