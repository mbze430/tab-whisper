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
// Tab Whisper — Firefox content script (MV2)
// OVERLAY + CAPTURE in one file, because Firefox has no tabCapture
// and no offscreen document.
//
// HOW IT WORKS (Firefox-only):
//   Firefox cannot capture arbitrary tab audio — browser.tabCapture
//   does not exist. The only supported route is captureStream() on a
//   real HTMLMediaElement (<video> / <audio>) in the page.
//   - Works: xHamsterLive, YouTube, and any site that plays through
//     a <video>/<audio> element.
//   - Does NOT work: WebAudio-only pages, DRM/EME playback (Firefox
//     yields a silent stream), system audio, or pages with no media
//     element at all.
//   captureStream() does NOT mute the element, so there is no audio
//   passthrough step — you keep hearing her normally.
//
// Chunking / Whisper POST is identical to Chrome v1.0.9: 10s cycles
// (one standalone WebM per cycle), temperature 0, NO VAD (v1.0.9:
// vad_filter killed real Russian speech over music in a live room).
// Translate falls back to transcriptions once on 404/405.

(function () {
  if (window.__tabWhisperFirefoxInstalled) return;
  window.__tabWhisperFirefoxInstalled = true;

  // ---------- overlay (same UI as Chrome v1.0.9) ----------
  // FIX: only the TOP frame builds an overlay. With all_frames:true the
  // video iframe got its own copy, fixed-positioned inside a narrow
  // frame — clipped off the right edge, stuck there (the red-arrow strip
  // in a screenshot). Capture still runs in the iframe; its
  // transcript lines are relayed via the background to this top overlay.
  const IS_TOP = (window.self === window.top);
  const OVERLAY_ID = 'tab-whisper-overlay';
  let visible = true;
  let lines = [];

  // Capture-state dot (v1.0.24) — the notification the overlay never
  // had: a dead stream used to freeze the transcript with no notice.
  // Green solid = ready (armed, hearing nothing right now), blinking
  // red = listening (audio above the gate, chunk sent to Whisper),
  // blinking red/blue = an LLM translation is in flight, solid red =
  // dropped, grey = stopped/idle, amber = waiting/reconnecting.
  // Same script owns capture and overlay here, so state is set
  // directly — no background relay like Chrome.
  let captureState = 'idle';
  let lastAudioState = 'ready';
  let lastBeat = 0;
  let chunkMs = 10000;
  let watchdogDropped = false;
  let watchdogTimer = null;

  // Statistics bar (v1.0.28): latest Whisper + LLM numbers, relayed
  // from the capturing frame via the background. statsOn mirrors the
  // showStats setting; the bar itself toggles live, no restart needed.
  let lastStats = null;
  let statsOn = false;

  function renderStats() {
    const el = document.getElementById(OVERLAY_ID);
    if (!el) return;
    const bar = el.querySelector('#tw-stats');
    if (!bar) return;
    if (!statsOn || !lastStats) { bar.style.display = 'none'; return; }
    const s = lastStats;
    const fmtS = (ms) => (ms === null || ms === undefined) ? '—' : (ms / 1000).toFixed(1) + 's';
    const fmtT = (t) => (t === null || t === undefined) ? '—' : Number(t).toFixed(1) + ' tok/s';
    bar.textContent = 'Whisper ' + fmtS(s.whisperMs) + ' · ' + (s.whisperSent || 0) + ' sent · ' + (s.whisperSkipped || 0) + ' skipped · ' + (s.whisperFailed || 0) + ' failed · LLM ' + fmtT(s.llmTps) + ' · ' + fmtS(s.llmMs) + ' · ' + (s.llmSwapped || 0) + ' swapped · ' + (s.llmFailed || 0) + ' failed · ' + (s.llmLost || 0) + ' lost';
    bar.title = 'Whisper: last chunk round-trip, chunks sent, quiet chunks skipped, failed chunks. LLM: last call tokens/sec, last call latency, lines swapped, failed calls, lost calls (timed-out + truncated by max_tokens).';
    bar.style.display = '';
  }

  storageGet('settings').then((stored) => {
    statsOn = !!(stored.settings && stored.settings.showStats === true);
    renderStats();
  }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) {
      statsOn = (changes.settings.newValue || {}).showStats === true;
      renderStats();
      updateOverlayTitle(llmTitleOn(changes.settings.newValue || {}));
    }
    if (changes.captionStyle) {
      captionStyle = { ...DEFAULT_CAPTION_STYLE, ...(changes.captionStyle.newValue || {}) };
      applyCaptionStyle();
    }
  });
  // Caption colors (v1.0.32): per-part text color + background, set as
  // CSS variables on the overlay root. Stored under the 'captionStyle'
  // key (like snapPosition), so a popup save can't wipe it. Background
  // null = transparent; the swatch shows the overlay bg (#0a0a0e) as a
  // stand-in until a color is picked.
  const DEFAULT_CAPTION_STYLE = {
    timeColor: '#9be7c4', timeBg: null,
    langColor: '#8ecbff', langBg: null,
    llmTagColor: '#8ecbff', llmTagBg: null,
    textColor: '#f2f2f2', textBg: null,
    llmTextColor: '#f2f2f2', llmTextBg: null
  };
  let captionStyle = { ...DEFAULT_CAPTION_STYLE };

  function applyCaptionStyle() {
    const el = document.getElementById(OVERLAY_ID);
    if (!el) return;
    const set = (name, value) => {
      if (value) el.style.setProperty(name, value);
      else el.style.removeProperty(name);
    };
    set('--tw-time-color', captionStyle.timeColor);
    set('--tw-time-bg', captionStyle.timeBg);
    set('--tw-lang-color', captionStyle.langColor);
    set('--tw-lang-bg', captionStyle.langBg);
    set('--tw-llmtag-color', captionStyle.llmTagColor);
    set('--tw-llmtag-bg', captionStyle.llmTagBg);
    set('--tw-text-color', captionStyle.textColor);
    set('--tw-text-bg', captionStyle.textBg);
    set('--tw-llmtext-color', captionStyle.llmTextColor);
    set('--tw-llmtext-bg', captionStyle.llmTextBg);
  }

  storageGet('captionStyle').then((stored) => {
    if (stored.captionStyle) captionStyle = { ...DEFAULT_CAPTION_STYLE, ...stored.captionStyle };
    applyCaptionStyle();
  }).catch(() => {});

  let audioState = 'ready';
  let llmInflight = 0;
  let lastPushedState = '';

  const CAPTURE_LABELS = { idle: 'Idle', ready: 'Ready', listening: 'Listening', llm: 'LLM', reconnecting: 'Reconnecting', waiting: 'Waiting', dropped: 'Dropped', stopped: 'Stopped' };
  const CAPTURE_DOTS = { idle: 'tw-dot-idle', ready: 'tw-dot-ready', listening: 'tw-dot-listening', llm: 'tw-dot-llm', reconnecting: 'tw-dot-warn', waiting: 'tw-dot-warn', dropped: 'tw-dot-dead', stopped: 'tw-dot-idle' };

  function setCaptureState(state, detail) {
    captureState = state;
    lastPushedState = state;
    if (state === 'ready' || state === 'listening' || state === 'llm') lastAudioState = state;
    if (state !== 'dropped') watchdogDropped = false;
    const el = build();
    const pill = el && el.querySelector('#tw-status');
    if (!pill) return;
    const dot = pill.querySelector('.tw-dot');
    const label = pill.querySelector('.tw-state-text');
    if (dot) dot.className = 'tw-dot ' + (CAPTURE_DOTS[state] || 'tw-dot-idle');
    if (label) label.textContent = CAPTURE_LABELS[state] || state;
    const action = (state === 'ready' || state === 'listening' || state === 'llm' || state === 'reconnecting' || state === 'waiting') ? 'Click to stop capture.' : 'Click to start capture.';
    pill.title = detail ? ('Capture: ' + state + ' — ' + detail + ' ' + action) : ('Capture: ' + state + ' — ' + action);
    startWatchdog();
  }

  // Displayed state is 'llm' while any translation call is in flight,
  // else audioState. Only applied on change. Also relayed via the
  // background — the capturing frame may be an iframe, and the overlay
  // lives in the top frame.
  function pushCaptureState() {
    const computed = llmInflight > 0 ? 'llm' : audioState;
    if (computed === lastPushedState) return;
    lastPushedState = computed;
    setCaptureState(computed);
    sendMsg({ type: 'tw-state', state: computed });
  }

  // Statistics bar (v1.0.28): Whisper + LLM numbers for the overlay.
  // Reset per capture in start(). 'lost' = LLM work that never produced
  // a usable line: calls killed by the 15s timeout (AbortError), and
  // calls truncated by max_tokens (finish_reason 'length'). A timeout
  // counts as both failed AND lost; a truncation counts as lost but the
  // partial text still swaps in, so it also counts as swapped. Relayed
  // to the top-frame overlay via the background (same path as lines).
  let stats = freshStats();
  function freshStats() {
    return { whisperMs: null, whisperSent: 0, whisperSkipped: 0, whisperFailed: 0, llmTps: null, llmMs: null, llmSwapped: 0, llmFailed: 0, llmLost: 0 };
  }
  function pushStats() {
    sendMsg({ type: 'tw-stats', stats: { ...stats } });
  }

  // Heartbeat: any sign of life from the capture loop resets the
  // watchdog. A heartbeat after a watchdog drop restores the last
  // known audio state — the loop is alive again.
  function beat() {
    lastBeat = Date.now();
    if (watchdogDropped) { watchdogDropped = false; setCaptureState(lastAudioState); }
    startWatchdog();
  }

  function startWatchdog() {
    if (watchdogTimer) return;
    watchdogTimer = setInterval(() => {
      if ((captureState === 'ready' || captureState === 'listening' || captureState === 'llm') && lastBeat > 0 && Date.now() - lastBeat > Math.max(25000, chunkMs * 3)) {
        watchdogDropped = true;
        setCaptureState('dropped', 'No audio chunks for ' + Math.round((Date.now() - lastBeat) / 1000) + 's — the capture loop may have died. Stop and Start again.');
      }
    }, 5000);
  }

  // Quick snap (v1.0.29): park the overlay at a screen position.
  // The snap is a starting position, NOT a lock — the drag handler
  // converts it back to absolute left/top on the first grab, and
  // clears the saved snap so a manual move always wins.
  function snapOverlay(pos) {
    const el = document.getElementById(OVERLAY_ID);
    if (!el) return;
    const s = el.style;
    s.right = 'auto';
    s.bottom = 'auto';
    if (pos === 'top') { s.top = '12px'; s.left = '50%'; s.transform = 'translateX(-50%)'; }
    else if (pos === 'bottom') { s.top = 'auto'; s.bottom = '12px'; s.left = '50%'; s.transform = 'translateX(-50%)'; }
    else if (pos === 'left') { s.left = '12px'; s.top = '50%'; s.transform = 'translateY(-50%)'; }
    else if (pos === 'right') { s.left = 'auto'; s.right = '12px'; s.top = '50%'; s.transform = 'translateY(-50%)'; }
    else return;
    try { storageSet({ snapPosition: pos }); } catch (e) {}
  }

  function closeSnapMenu() {
    const el = document.getElementById(OVERLAY_ID);
    const menu = el && el.querySelector('#tw-snap-menu');
    if (menu) menu.style.display = 'none';
  }

  // Clicking anywhere outside the overlay closes the snap menu. The
  // overlay's own click handler stopPropagation()s its buttons, so
  // this only ever fires for outside clicks.
  document.addEventListener('click', (e) => {
    const el = document.getElementById(OVERLAY_ID);
    if (el && !el.contains(e.target)) closeSnapMenu();
  }, true);

  // Overlay title (v1.0.37): reflects the mode the user chose —
  // plain live translation, or transcript + LLM idiom pass. Never a
  // hardcoded language (the target is user-chosen) and no browser name.
  function llmTitleOn(s) {
    if (!s) return false;
    if (s.llmEnabled === true) return true;
    const t = String(s.llmTargetLang || 'English').trim().toLowerCase();
    return s.task === 'translate' && t !== '' && t !== 'en' && t !== 'english';
  }
  function updateOverlayTitle(llmOn) {
    const el = document.getElementById(OVERLAY_ID);
    const t = el && el.querySelector('.tw-title');
    if (t) t.textContent = 'Tab Whisper — ' + (llmOn ? 'Transcript + LLM' : 'Live Translation');
  }
  
  function build() {
    if (!IS_TOP) return null;
    let el = document.getElementById(OVERLAY_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = OVERLAY_ID;
    el.innerHTML =
      '<div class="tw-header">' +
        '<span class="tw-title">Tab Whisper — Live Translation</span>' +
        '<button type="button" class="tw-status" id="tw-status" title="Capture: idle — click to start capture."><span class="tw-dot tw-dot-idle"></span><span class="tw-state-text">Idle</span></button>' +
        '<button type="button" class="tw-btn" id="tw-snap" title="Snap the overlay to a screen position">Snap ▾</button>' +
        '<button type="button" class="tw-btn" id="tw-toggle" title="Hide/show transcript">Hide</button>' +
        '<button type="button" class="tw-btn" id="tw-gear" title="Sensitivity — ignore chunks quieter than (dB)">⚙</button>' +
        '<button type="button" class="tw-btn" id="tw-close" title="Remove overlay (capture keeps running)">×</button>' +
      '</div>' +
      '<div class="tw-snap-menu" id="tw-snap-menu" style="display:none">' +
        '<button type="button" class="tw-snap-item" data-snap="top">Top</button>' +
        '<button type="button" class="tw-snap-item" data-snap="right">Right</button>' +
        '<button type="button" class="tw-snap-item" data-snap="left">Left</button>' +
        '<button type="button" class="tw-snap-item" data-snap="bottom">Bottom</button>' +
        '<button type="button" class="tw-snap-item" data-jump="1">\u2193 Jump to latest line</button>' +
      '</div>' +
      '<div class="tw-stats" id="tw-stats" style="display:none"></div>' +
      '<div class="tw-lines" id="tw-lines"><div class="tw-line tw-empty">Listening… English transcript will appear here.</div></div>' +
      '<div class="tw-settings" id="tw-settings" style="display:none">' +
        '<label>Sensitivity — ignore chunks quieter than <span id="tw-dbval">-40</span> dB ' +
        '<input type="range" id="tw-dbslider" min="-60" max="-10" step="1" value="-40"></label> ' +
        '<span class="tw-note">Saved — applies on next Start.</span><br>' +
        '<label>Chunk (seconds) <input type="number" id="tw-chunk" min="3" max="60" step="1" value="10" style="width:52px"></label> ' +
        '<span class="tw-note">3–60s, 10s default. Shorter = faster lines, less accurate.</span>' +
        '<br><label><input type="checkbox" id="tw-showskipped" checked> Show skipped quiet chunk messages</label>' +
        '<br><label><input type="checkbox" id="tw-llm"> LLM idiomatic translation</label> <span class="tw-note">Applies on next Start.</span>' +
        '<br><label><input type="checkbox" id="tw-stats-toggle"> Statistics bar (Whisper + LLM)</label>' +
        '<br><b>Caption colors</b> <span class="tw-note">(first swatch = text, second = background)</span>' +
        '<br>Timestamp <input type="color" id="tw-c-time" value="#9be7c4" title="Timestamp text color"> <input type="color" id="tw-c-timebg" value="#0a0a0e" title="Timestamp background">' +
        '<br>Language tag <input type="color" id="tw-c-lang" value="#8ecbff" title="Language tag text color"> <input type="color" id="tw-c-langbg" value="#0a0a0e" title="Language tag background">' +
        '<br>LLM tag <input type="color" id="tw-c-llmtag" value="#8ecbff" title="LLM tag text color"> <input type="color" id="tw-c-llmtagbg" value="#0a0a0e" title="LLM tag background">' +
        '<br>Original text <input type="color" id="tw-c-text" value="#f2f2f2" title="Original text color"> <input type="color" id="tw-c-textbg" value="#0a0a0e" title="Original text background">' +
        '<br>LLM text <input type="color" id="tw-c-llmtext" value="#f2f2f2" title="LLM text color"> <input type="color" id="tw-c-llmtextbg" value="#0a0a0e" title="LLM text background">' +
        '<br><button type="button" class="tw-btn" id="tw-c-reset" title="Restore the default caption colors">Reset colors</button>' +
      '</div>';
    document.body.appendChild(el);
    // Overlay title (v1.0.37): set from the setting in
    // effect — plain live translation, or transcript + LLM.
    storageGet('settings').then((stored) => {
      updateOverlayTitle(llmTitleOn(stored.settings));
    }).catch(() => {});
    // Restore a saved snap (v1.0.29) — a manual drag clears it, so a
    // hand-moved overlay is never yanked back.
    storageGet('snapPosition').then((stored) => {
      if (stored.snapPosition) snapOverlay(stored.snapPosition);
    }).catch(() => {});
    // FIX: per-button bubble-phase listeners were swallowed on cam
    // pages — the page's own click handlers stopPropagation() before
    // our buttons ever see the click. Use ONE capture-phase delegated
    // listener on the overlay itself, so it fires before the page's
    // handlers, and stopPropagation so the page never sees it.
    el.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      if (btn.id === 'tw-snap') {
        const menu = el.querySelector('#tw-snap-menu');
        if (menu) menu.style.display = menu.style.display === 'none' ? '' : 'none';
        return;
      }
      if (btn.classList && btn.classList.contains('tw-snap-item')) {
        closeSnapMenu();
        if (btn.dataset.snap) snapOverlay(btn.dataset.snap);
        else if (btn.dataset.jump) { const box = el.querySelector('#tw-lines'); if (box) box.scrollTop = box.scrollHeight; }
        return;
      }
      closeSnapMenu();
      if (btn.id === 'tw-status') {
        // The status pill is the start/stop button (v1.0.30): the action
        // matches what the pill shows — capturing states stop, idle /
        // stopped / dropped start. Same messages as the popup buttons.
        const stopping = (captureState === 'ready' || captureState === 'listening' || captureState === 'llm' || captureState === 'reconnecting' || captureState === 'waiting');
        sendMsg({ type: stopping ? 'popup-stop' : 'popup-start' });
      } else if (btn.id === 'tw-gear') {
        const panel = el.querySelector('#tw-settings');
        const slider = el.querySelector('#tw-dbslider');
        const val = el.querySelector('#tw-dbval');
        const show = panel.style.display === 'none';
        panel.style.display = show ? '' : 'none';
        if (show) {
          storageGet(['settings', 'captionStyle']).then((stored) => {
            const s = stored.settings || {};
            const cur = (typeof s.minDb === 'number') ? s.minDb : -40;
            slider.value = cur; val.textContent = cur;
            const chunk = el.querySelector('#tw-chunk');
            if (chunk) chunk.value = (typeof s.chunkSeconds === 'number') ? s.chunkSeconds : 10;
            const sk = el.querySelector('#tw-showskipped');
            if (sk) sk.checked = s.showSkipped !== false;
            const llmBox = el.querySelector('#tw-llm');
            if (llmBox) llmBox.checked = s.llmEnabled === true;
            const statsBox = el.querySelector('#tw-stats-toggle');
            if (statsBox) statsBox.checked = s.showStats === true;
            const cs = stored.captionStyle || {};
            const setSwatch = (sel, value, fallback) => { const inp = el.querySelector(sel); if (inp) inp.value = value || fallback; };
            setSwatch('#tw-c-time', cs.timeColor, '#9be7c4');
            setSwatch('#tw-c-timebg', cs.timeBg, '#0a0a0e');
            setSwatch('#tw-c-lang', cs.langColor, '#8ecbff');
            setSwatch('#tw-c-langbg', cs.langBg, '#0a0a0e');
            setSwatch('#tw-c-llmtag', cs.llmTagColor, '#8ecbff');
            setSwatch('#tw-c-llmtagbg', cs.llmTagBg, '#0a0a0e');
            setSwatch('#tw-c-text', cs.textColor, '#f2f2f2');
            setSwatch('#tw-c-textbg', cs.textBg, '#0a0a0e');
            setSwatch('#tw-c-llmtext', cs.llmTextColor, '#f2f2f2');
            setSwatch('#tw-c-llmtextbg', cs.llmTextBg, '#0a0a0e');
          });
        }
      } else if (btn.id === 'tw-toggle') {
        visible = !visible;
        el.querySelector('#tw-lines').style.display = visible ? '' : 'none';
        btn.textContent = visible ? 'Hide' : 'Show';
        btn.title = visible ? 'Hide transcript (click Show to bring it back)' : 'Show transcript';
      } else if (btn.id === 'tw-close') {
        el.style.display = 'none';
        let pill = document.getElementById('tab-whisper-restore');
        if (pill) return;
        pill = document.createElement('button');
        pill.type = 'button';
        pill.id = 'tab-whisper-restore';
        pill.textContent = 'Tab Whisper — show transcript';
        pill.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;background:rgba(10,10,14,0.88);color:#f2f2f2;border:1px solid rgba(255,255,255,0.25);border-radius:8px;padding:6px 10px;cursor:pointer;font:12px system-ui,sans-serif;pointer-events:auto;';
        pill.addEventListener('click', (ev) => { ev.stopPropagation(); el.style.display = ''; pill.remove(); }, true);
        document.body.appendChild(pill);
      }
    }, true);
    const header = el.querySelector('.tw-header');
    header.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      closeSnapMenu();
      // A manual drag overrides any saved snap (v1.0.29): the snap is
      // a starting position, not a lock — clear it so a rebuild doesn't
      // yank the overlay back after the user moved it by hand.
      try { chrome.storage.local.remove('snapPosition'); } catch (err) {}
      const rect = el.getBoundingClientRect();
      el.style.transform = 'none';
      el.style.left = rect.left + 'px';
      el.style.top = rect.top + 'px';
      el.style.bottom = 'auto';
      el.style.right = 'auto';
      const dx = e.clientX - rect.left;
      const dy = e.clientY - rect.top;
      const move = (ev) => {
        el.style.left = Math.max(0, Math.min(window.innerWidth - 60, ev.clientX - dx)) + 'px';
        el.style.top = Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - dy)) + 'px';
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    // Sensitivity slider + chunk length (v1.0.14): save on change.
    const slider = el.querySelector('#tw-dbslider');
    const dbval = el.querySelector('#tw-dbval');
    if (slider) {
      slider.addEventListener('input', () => { dbval.textContent = slider.value; });
      slider.addEventListener('change', () => {
        const v = Math.max(-60, Math.min(-10, Number(slider.value) || -40));
        storageGet('settings').then((stored) => storageSet({ settings: { ...(stored.settings || {}), minDb: v } }));
      });
    }
    const chunkInput = el.querySelector('#tw-chunk');
    if (chunkInput) {
      chunkInput.addEventListener('change', () => {
        const v = Math.max(3, Math.min(60, Number(chunkInput.value) || 10));
        chunkInput.value = v;
        storageGet('settings').then((stored) => storageSet({ settings: { ...(stored.settings || {}), chunkSeconds: v } }));
      });
    }
    const skipBox = el.querySelector('#tw-showskipped');
    if (skipBox) {
      skipBox.addEventListener('change', () => {
        storageGet('settings').then((stored) => storageSet({ settings: { ...(stored.settings || {}), showSkipped: skipBox.checked } }));
      });
    }
    // LLM toggle (v1.0.16): same pattern as showSkipped — popup checkbox
    // + overlay gear, default off, applies on next Start.
    const llmBox = el.querySelector('#tw-llm');
    if (llmBox) {
      llmBox.addEventListener('change', () => {
        storageGet('settings').then((stored) => storageSet({ settings: { ...(stored.settings || {}), llmEnabled: llmBox.checked } }));
        updateOverlayTitle(llmBox.checked);
      });
    }
    // Statistics toggle (v1.0.28): same pattern, but the bar itself
    // applies live — no restart needed, it just shows/hides.
    const statsBox = el.querySelector('#tw-stats-toggle');
    if (statsBox) {
      statsBox.addEventListener('change', () => {
        statsOn = statsBox.checked;
        storageGet('settings').then((stored) => storageSet({ settings: { ...(stored.settings || {}), showStats: statsBox.checked } }));
        renderStats();
      });
    }
    // Caption colors (v1.0.32): one handler per swatch, live update
    // while the picker is open ('input', not 'change').
    const colorInputs = [
      ['#tw-c-time', 'timeColor'], ['#tw-c-timebg', 'timeBg'],
      ['#tw-c-lang', 'langColor'], ['#tw-c-langbg', 'langBg'],
      ['#tw-c-llmtag', 'llmTagColor'], ['#tw-c-llmtagbg', 'llmTagBg'],
      ['#tw-c-text', 'textColor'], ['#tw-c-textbg', 'textBg'],
      ['#tw-c-llmtext', 'llmTextColor'], ['#tw-c-llmtextbg', 'llmTextBg']
    ];
    for (const [sel, key] of colorInputs) {
      const inp = el.querySelector(sel);
      if (!inp) continue;
      inp.addEventListener('input', () => {
        captionStyle[key] = inp.value;
        applyCaptionStyle();
        storageSet({ captionStyle });
      });
    }
    const resetBtn = el.querySelector('#tw-c-reset');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        captionStyle = { ...DEFAULT_CAPTION_STYLE };
        storageSet({ captionStyle });
        applyCaptionStyle();
        for (const [sel, key] of colorInputs) {
          const inp = el.querySelector(sel);
          if (inp) inp.value = captionStyle[key] || '#0a0a0e';
        }
      });
    }
    applyCaptionStyle();
    return el;
  }

  function render() {
    const el = document.getElementById(OVERLAY_ID) || build();
    if (!el) return;
    const box = el.querySelector('#tw-lines');
    if (!box) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const recent = lines.slice(-50);
    box.innerHTML = recent.map((l) => {
      const time = new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const safe = String(l.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const tagCls = l.llm ? 'tw-lang tw-llm-tag' : 'tw-lang';
      const langTag = l.languageName ? '<span class="' + tagCls + '">[' + String(l.languageName).replace(/&/g, '&amp;').replace(/</g, '&lt;') + ']</span> ' : '';
      const textCls = l.llm ? 'tw-text tw-llm-text' : 'tw-text';
      return '<div class="tw-line"><span class="tw-time">' + time + '</span> ' + langTag + '<span class="' + textCls + '">' + safe + '</span></div>';
    }).join('') || '<div class="tw-line tw-empty">Listening…</div>';
    if (atBottom) box.scrollTop = box.scrollHeight;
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

  function showLine(line) {
    if (!IS_TOP) return; // iframe: background relays the line to the top frame
    beat();
    const last = lines[lines.length - 1];
    if (last && sameLine(last, line) && last.text === line.text) return; // already shown
    lines.push(line);
    if (lines.length > 50) lines.shift();
    build();
    render();
  }

  // LLM pass (v1.0.16): swap one line in place with its idiomatic
  // English version, matched by capture id (v1.0.40).
  function updateLine(line) {
    if (!IS_TOP) return;
    beat();
    const i = findLineIndex(lines, line);
    if (i < 0) return;
    const prev = lines[i];
    // Save Transcript (v1.0.31): keep the source language name — the
    // update overwrites languageName with the target (e.g. 'English
    // (LLM)'), and the file tags the original with its source language.
    lines[i] = { ...prev, ...line, originalLanguageName: prev.originalLanguageName || prev.languageName };
    render();
  }

  // ---------- capture via captureStream() ----------
  let capturing = false;
  let settings = null;
  let mediaRecorder = null;
  let stream = null;
  let chunkTimer = null;
  let chunkBlobs = [];
  let chunkIndex = 0;
  // v1.0.40: capture epoch — fresh on every Start, stamps every line
  // (line.id = captureId + ':' + chunk) so swaps can't collide across
  // captures when chunkIndex resets to 0.
  let captureId = '';
  let inFlight = 0;
  let translateFallbackTried = false;
  let stopped = true;
  // LLM idiom pass (v1.0.16, direct to the user's own LLM — no proxy,
  // no Anna persona): rolling buffer of original-language lines and a
  // cached model id from GET /v1/models. v1.0.17: the language lock is
  // gone — it latched onto the first chunk (English music) and then
  // tagged every later line with the locked language, so Russian speech
  // came through as [English] and was never sent to the LLM.
  let llmContext = [];
  let llmModelResolved = null;
  let llmErrorShown = false;
  // Hallucination blocklist: phrases Whisper invents on music/silence.
  // Expanded Dec 2: the "thank you for watching" family comes in every
  // language Whisper knows — silence hallucinations aren't English-only.
  // Exact-match only, after normalizing (lowercase, strip leading/trailing
  // punctuation incl. ¡ ¿, collapse spaces). Bare "thank you" / "gracias"
  // are NOT blocked: real speech says those too.
  const HALLUCINATIONS =   [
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
  // dB gate state: peak dBFS in the current chunk, sampled from an
  // AnalyserNode tapped off the audio stream.
  let audioCtxGate = null;
  let analyser = null;
  let gateTimer = null;
  let chunkPeakDb = -Infinity;
  function dbOf(rms) { return rms <= 0 ? -Infinity : 20 * Math.log10(rms); }
  function startGate(audioStream) {
    try {
      audioCtxGate = new AudioContext();
      const src = audioCtxGate.createMediaStreamSource(audioStream);
      analyser = audioCtxGate.createAnalyser();
      analyser.fftSize = 2048;
      src.connect(analyser); // tap only — NOT connected to destination, no sound change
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
      console.log('[TabWhisper FF] dB gate unavailable:', e.message);
    }
  }
  function stopGate() {
    try { if (gateTimer) clearInterval(gateTimer); } catch (e) {}
    gateTimer = null;
    try { if (audioCtxGate) audioCtxGate.close(); } catch (e) {}
    audioCtxGate = null; analyser = null;
  }
  let currentEl = null;
  let watchTimer = null;
  let observer = null;

  function status(text) {
    console.log('[TabWhisper FF]', text);
    beat();
    sendMsg({ type: 'tw-status', status: text });
    // Visible on the page too, so you can see what it is doing / stuck on
    // without opening devtools.
    try {
      if (!IS_TOP) return;
      if (settings && settings.overlayEnabled !== false) build();
      const box = document.getElementById('tw-lines');
      if (box) {
        const div = document.createElement('div');
        div.className = 'tw-line tw-empty';
        div.textContent = '» ' + text;
        box.appendChild(div);
        box.scrollTop = box.scrollHeight;
      }
    } catch (e) {}
  }
  function fatal(error) {
    console.error('[TabWhisper FF] FATAL:', error);
    status('ERROR: ' + error);
    setCaptureState('dropped', error);
    stopInternal();
    sendMsg({ type: 'tw-error', error });
  }

  function endpointFor(task, configuredUrl) {
    let base = (configuredUrl || '').trim().replace(/\/+$/, '');
    if (!base) base = 'http://localhost:8080/v1/audio/transcriptions';
    const want = task === 'translate' ? 'translations' : 'transcriptions';
    if (base.endsWith('/audio/transcriptions') || base.endsWith('/audio/translations')) {
      return base.replace(/\/audio\/(transcriptions|translations)$/, '/audio/' + want);
    }
    if (base.endsWith('/audio')) return base + '/' + want;
    if (base.endsWith('/v1') || base.endsWith('/api/v1')) return base + '/audio/' + want;
    return base + '/v1/audio/' + want;
  }

  // LLM idiom pass (v1.0.16) — direct POST to the user's own LLM,
  // OpenAI-compatible /v1/completions (plain, NOT chat — v1.0.23).
  // URL and model are user-editable in the popup, exactly like the
  // Whisper URL.
  function llmUrlFor(configuredUrl) {
    let base = (configuredUrl || '').trim().replace(/\/+$/, '');
    if (!base) base = 'http://localhost:8080/v1/completions';
    if (base.endsWith('/v1/completions') || base.endsWith('/api/v1/completions')) return base;
    // v1.0.23: a stored /v1/chat/completions URL (the old default) is
    // rewritten to /v1/completions — the chat endpoint is dead for this
    // use, see callLlm.
    if (base.endsWith('/v1/chat/completions') || base.endsWith('/api/v1/chat/completions')) return base.replace(/\/chat\/completions$/, '/completions');
    if (base.endsWith('/v1/chat') || base.endsWith('/api/v1/chat')) return base.replace(/\/chat$/, '/completions');
    if (base.endsWith('/v1') || base.endsWith('/api/v1')) return base + '/completions';
    return base + '/v1/completions';
  }

  function llmModelsUrl(configuredUrl) {
    const completionsUrl = llmUrlFor(configuredUrl);
    return completionsUrl.replace(/\/completions$/, '/models');
  }

  // Resolve the model id the server actually reports (GET /v1/models),
  // once per capture. Some servers report the full file path as the
  // model id — the model id as your server reports it (GET /v1/models).
  async function resolveLlmModel() {
    if (llmModelResolved) return llmModelResolved;
    llmModelResolved = settings.llmModel || '';
    // v1.0.22: 5s timeout — without one a hung GET stalls callLlm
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
    } catch (e) { /* use the configured model */ }
    finally { clearTimeout(timer); }
    return llmModelResolved;
  }

  // Translate one original-language line to the user's target language
  // (default idiomatic English).
  // v1.0.23: plain /v1/completions, NOT /v1/chat/completions. The chat
  // endpoint wraps the prompt in the model's think template, and reasoning models
  // reasons for the whole 15s timeout on every call — enable_thinking:
  // false (top-level AND chat_template_kwargs) are both ignored, proven
  // Dec 1, 2026 (reasoning_content "Г" in the second chunk either way).
  // Completions has no chat template, so the model just outputs the
  // translation (verified Dec 1: first token " Lord"). max_tokens 256 is
  // plenty with no reasoning to burn; stop at newline keeps it to one line.
  // Clean translation prompt only — NOT Anna's persona prompt.
    // LLM prompt (v1.0.37): the base instruction plus the user's own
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
        // Stats (v1.0.28): last-call latency + tokens/sec from
        // the response timings, and a length truncation counts as lost
        // (tail never made). Only the accepted attempt counts — a
        // discarded junk attempt is neither swapped nor lost.
        stats.llmMs = result.ms;
        if (result.data && result.data.timings && typeof result.data.timings.predicted_per_second === 'number') stats.llmTps = result.data.timings.predicted_per_second;
        if (result.data && result.data.choices && result.data.choices[0] && result.data.choices[0].finish_reason === 'length') stats.llmLost++;
        pushStats();
        return result.text;
      }
      console.log('[TabWhisper FF] LLM degenerate output, retrying once:', JSON.stringify(result.text));
    }
    throw new Error('LLM returned degenerate output after 1 retry');
  }

  async function postChunk(blob, index) {
    if (stopped) return;
    inFlight++;
    // LLM pass (v1.0.16): when on, Whisper transcribes native first
    // (same language it hears) — translate mode would give
    // literal English with no Russian source left for the LLM to fix.
    const llmOn = llmPassOn();
    const effectiveTask = llmOn ? 'transcribe' : settings.task;
    const url = endpointFor(effectiveTask, settings.whisperUrl);
    const form = new FormData();
    form.append('file', blob, 'chunk-' + index + '.webm');
    form.append('model', settings.model || 'whisper-1');
    // verbose_json (v1.0.11): 'json' returns text only — verbose_json also
    // returns the auto-detected source language. Standard OpenAI, supported
    // by faster-whisper-server.
    form.append('response_format', 'verbose_json');
    // Source language only: blank/auto = no param = auto-detect per
    // chunk. A code FORCES that source. The Translate-to target must
    // never land in this parameter.
    if (effectiveTask === 'transcribe' && settings.language) form.append('language', settings.language);
    form.append('temperature', '0');
    // NO VAD (v1.0.9) — see header.
    const headers = {};
    if (settings.apiKey) headers['Authorization'] = 'Bearer ' + settings.apiKey;
    const whisperT0 = Date.now();
    try {
      const res = await fetch(url, { method: 'POST', headers, body: form });
      if (!res.ok) {
        stats.whisperFailed++; pushStats();
        const body = await res.text().catch(() => '');
        const msg = 'Whisper HTTP ' + res.status + ' on ' + url + (body ? ' — ' + body.slice(0, 300) : '');
        // Fall back to transcriptions on 404/405 (endpoint not implemented)
        // AND on 500 (server crashed on this chunk — usually language
        // detection on a silent/music-only chunk, or the model OOMing
        // against the LLM on the same GPU). Transcriptions is the same model,
        // just without the translate step, so it usually succeeds where
        // translations 500s. You get Russian text instead of nothing.
        if ((res.status === 404 || res.status === 405 || res.status === 500) && settings.task === 'translate' && !llmOn && !translateFallbackTried) {
          translateFallbackTried = true;
          settings.task = 'transcribe';
          status('Translations endpoint ' + res.status + ' on this server — falling back to native transcription (no translation), keep capturing. Check the Whisper server logs for the ' + res.status + ' cause.');
          return;
        }
        if (res.status === 401 || res.status === 403) { fatal(msg); return; }
        status(msg);
        return;
      }
      const data = await res.json().catch(() => ({}));
      stats.whisperMs = Date.now() - whisperT0;
      stats.whisperSent++;
      pushStats();
      const text = (data.text || '').trim();
      const lang = (data.language || '').toLowerCase();
      // Per-chunk language (v1.0.17 fix): the v1.0.16 lock latched onto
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
      if (text && isHallucination(text)) {
        console.log('[TabWhisper FF] dropped hallucination:', text);
        return;
      }
      if (text && text.toLowerCase() !== '[silence]') {
        const line = { at: new Date().toISOString(), id: captureId + ':' + index, capture: captureId, chunk: index, text, language: lineLang || undefined, languageName: lineLang ? languageName(lineLang) : undefined };
        // Show the original-language line immediately — it never stalls.
        // NOTE: with one transcribe call there is no literal English to
        // show first. The LLM translation swaps in, in place, when it
        // returns. A second Whisper call just for literal English would
        // double GPU load — not done.
        // Do NOT showLine() here: the background relays this line back
        // to the top frame, which renders it. Rendering here too =
        // every line doubled in the overlay (popup history was single
        // because the background only appends once).
        sendMsg({ type: 'tw-transcript', line });
        if (llmOn && lineLang && lineLang !== llmTargetCode()) {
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
            sendMsg({
              type: 'tw-transcript-update',
              line: { ...line, text: llmText, language: llmTargetCode() || undefined, languageName: llmTargetName() + ' (LLM)', llm: true, originalText: text }
            });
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
            console.log('[TabWhisper FF] LLM failed for chunk', index, ':', e.message);
          }).finally(() => { llmInflight--; pushCaptureState(); });
        }
      }
    } catch (e) {
      stats.whisperFailed++; pushStats();
      status('Whisper unreachable at ' + url + ': ' + e.message + '. Is your local Whisper server running?');
    } finally {
      inFlight--;
    }
  }

  function stopInternal() {
    stopped = true;
    capturing = false;
    try { if (chunkTimer) clearTimeout(chunkTimer); } catch (e) {}
    chunkTimer = null;
    try { if (watchTimer) clearInterval(watchTimer); } catch (e) {}
    watchTimer = null;
    stopGate();
    try { if (observer) observer.disconnect(); } catch (e) {}
    observer = null;
    try { if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop(); } catch (e) {}
    mediaRecorder = null;
    // Do NOT stop() the captureStream tracks — they belong to the page's
    // media element. Dropping our reference is enough.
    stream = null;
    currentEl = null;
  }

  // Auto re-attach (v1.0.19): the captureStream() tracks die when the
  // page replaces the <video> element, reloads its source (HLS level
  // switch / error recovery), or the element otherwise stops — the
  // stream goes inactive a few seconds into a capture and the next
  // MediaRecorder.start() throws "The MediaStream is inactive". The
  // old code fatalled there, ending the capture until a manual Stop +
  // Start. Now a dead stream re-attaches to the current best element
  // instead; only repeated failure gives up. attachEpoch guards against
  // a stale cycle's onstop/onended tearing down a fresh attach.
  let reattachFails = 0;
  let attachEpoch = 0;
  let lastTryAttachMs = 0;
  function streamAlive(s) {
    if (!s || !s.active) return false;
    const t = s.getAudioTracks();
    return t.length > 0 && t.some((tr) => tr.readyState === 'live');
  }
  function reattach(reason) {
    if (stopped || !stream) return; // already re-attaching / stopped
    try { if (chunkTimer) clearTimeout(chunkTimer); } catch (e) {}
    chunkTimer = null;
    // Do NOT stop() the recorder here — its onstop fires async and
    // would re-enter reattach; just drop the reference.
    mediaRecorder = null;
    stopGate();
    stream = null;
    currentEl = null;
    reattachFails++;
    if (reattachFails > 5) {
      fatal('Video stream kept dying (' + reason + ') — gave up after 5 re-attaches. Stop and Start again, or check whether the page replaced its <video> element.');
      return;
    }
    status('Video stream died (' + reason + ') — re-attaching… (attempt ' + reattachFails + ')');
    setCaptureState('reconnecting', 'Video stream died — re-attaching (attempt ' + reattachFails + ')');
    if (!tryAttach()) {
      // No playable element right now — watch for one (up to 60s).
      status('No playable <video>/<audio> right now — watching for one.');
      startWatching();
    }
  }

  function collectMedia(root, out) {
    if (!root) return;
    try {
      const els = root.querySelectorAll ? root.querySelectorAll('video,audio') : [];
      els.forEach((el) => out.push(el));
      const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
      all.forEach((el) => {
        if (el.shadowRoot) collectMedia(el.shadowRoot, out);
      });
    } catch (e) {}
  }

  function pickBestMedia() {
    const els = [];
    collectMedia(document, els);
    if (!els.length) return null;
    els.sort((a, b) => {
      const score = (el) => {
        let s = 0;
        if (!el.paused && !el.ended && el.readyState >= 2) s += 10;
        if (el.tagName === 'VIDEO') s += 5;
        if (el.videoWidth > 0 || el.clientWidth > 200) s += 2;
        // Main player is the big one — a small preview/ad <video> scores
        // lower, so we don't attach to an element that dies in seconds.
        s += Math.min(8, (el.clientWidth || 0) / 100);
        return s;
      };
      return score(b) - score(a);
    });
    return els[0];
  }

  function startRecording(capturedStream, el) {
    stream = capturedStream;
    currentEl = el;
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) {
      stopInternal();
      fatal('Media element has no audio track — this page is likely DRM-protected (Firefox yields a silent stream for DRM) or the video is muted. Try a non-DRM live stream.');
      return;
    }
    // FIX: captureStream() on a <video> returns audio AND video tracks.
    // MediaRecorder with an audio-only mime (audio/webm;codecs=opus)
    // refuses a stream containing a video track:
    // "A video track cannot be recorded ... as it is an audio type".
    // Record an audio-only MediaStream instead. Chrome never hit this
    // because tabCapture gives audio-only.
    const audioStream = new MediaStream(audioTracks);
    console.log('[TabWhisper FF] audio-only stream:', audioTracks.length, 'audio tracks, dropped', stream.getVideoTracks().length, 'video tracks');
    // v1.0.19: if the page replaces the element / reloads its source,
    // the tracks end — re-attach instead of dying on the next cycle.
    const myEpoch = ++attachEpoch;
    audioTracks.forEach((tr) => {
      try { tr.onended = () => { if (!stopped && myEpoch === attachEpoch) reattach('audio track ended'); }; } catch (e) {}
    });
    startGate(audioStream);
    const chunkMs = Math.max(3, Math.min(60, Number(settings.chunkSeconds) || 10)) * 1000;
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', ''];
    const mimeType = candidates.find((m) => { try { return !m || MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }) || '';
    function recordCycle() {
      if (stopped) return;
      beat();
      sendMsg({ type: 'tw-heartbeat' });
      // Stream died since the last cycle (element replaced / source
      // reloaded / track ended)? Re-attach instead of dying here.
      // Epoch guard: a stale cycle's onstop must not tear down a
      // fresh attach that already replaced this stream.
      if (!streamAlive(audioStream)) { if (myEpoch === attachEpoch) reattach('stream inactive'); return; }
      chunkBlobs = [];
      chunkPeakDb = -Infinity; // reset dB peak for this chunk
      try {
        mediaRecorder = mimeType ? new MediaRecorder(audioStream, { mimeType }) : new MediaRecorder(audioStream);
      } catch (e) { fatal('MediaRecorder failed: ' + e.message); return; }
      mediaRecorder.ondataavailable = (event) => { if (event.data && event.data.size) chunkBlobs.push(event.data); };
      mediaRecorder.onerror = (event) => {
        if (!streamAlive(audioStream)) { if (myEpoch === attachEpoch) reattach('recorder error: ' + (event.error ? event.error.message : 'unknown')); return; }
        fatal('MediaRecorder error: ' + (event.error ? event.error.message : 'unknown'));
      };
      mediaRecorder.onstop = () => {
        if (stopped) return;
        const blob = new Blob(chunkBlobs, { type: mimeType || 'audio/webm' });
        if (blob.size >= 1000) {
          // dB GATE: skip this chunk entirely if nothing loud enough
          // happened in it — don't send silence to Whisper, it just
          // hallucinates "Thanks for watching!" / "Продолжение следует..."
          const minDb = (settings && typeof settings.minDb === 'number') ? settings.minDb : -40;
          if (chunkPeakDb < minDb) {
            // v1.0.15: suppressible via showSkipped setting (overlay gear /
            // popup checkbox). Chunks are still skipped — only the » line is hidden.
            if (!settings || settings.showSkipped !== false) status('Skipped quiet chunk (peak ' + (chunkPeakDb === -Infinity ? '-inf' : chunkPeakDb.toFixed(1)) + ' dB < ' + minDb + ' dB) — not sent to Whisper.');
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
        reattachFails = 0; // a clean start = we're alive again
        if (captureState === 'reconnecting' || captureState === 'waiting') { audioState = 'ready'; pushCaptureState(); }
        chunkTimer = setTimeout(() => {
          try { if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop(); } catch (e) {}
        }, chunkMs);
      } catch (e) {
        if (!streamAlive(audioStream)) { if (myEpoch === attachEpoch) reattach('MediaRecorder start failed: ' + e.message); return; }
        fatal('MediaRecorder start failed: ' + e.message); return;
      }
    }
    recordCycle();
    if (stopped) return; // recordCycle failed fatally — don't claim we're capturing
    console.log('[TabWhisper FF] RECORDING started, mime=', mimeType);
    // Show the endpoint + mode actually in effect.
    status('Capturing <' + el.tagName.toLowerCase() + '> audio via captureStream(), ' + (chunkMs / 1000) + 's chunks -> ' + endpointFor(llmPassOn() ? 'transcribe' : settings.task, settings.whisperUrl) + (llmPassOn() ? ' + LLM ' + llmUrlFor(settings.llmUrl) : '') + ' | mode: ' + modeSummary());
  }

  function tryAttach() {
    if (stopped || stream) return false;
    // Throttle (v1.0.36): startWatching's MutationObserver fires on EVERY
    // DOM mutation — a live chat scrolls constantly — and each tryAttach
    // walks the whole document twice (collectMedia + pickBestMedia) and
    // calls captureStream() on the best element. Unthrottled that is a
    // hot loop and trips Firefox's "this extension is slowing down
    // Firefox" warning. Cap attempts at 1/sec; the 1s watch interval
    // still retries, and the first attempt always passes (lastTryAttachMs
    // starts at 0).
    const nowMs = Date.now();
    if (nowMs - lastTryAttachMs < 1000) return false;
    lastTryAttachMs = nowMs;
    const all = [];
    collectMedia(document, all);
    console.log('[TabWhisper FF] tryAttach: found', all.length, 'media elements:',
      all.map((e) => e.tagName + ' paused=' + e.paused + ' readyState=' + e.readyState + ' src=' + String(e.currentSrc || e.src || '').slice(0, 80)));
    const el = pickBestMedia();
    if (!el) { console.log('[TabWhisper FF] tryAttach: no media element yet'); return false; }
    console.log('[TabWhisper FF] tryAttach: best =', el.tagName, 'paused=' + el.paused, 'readyState=' + el.readyState);
    let captured;
    try {
      const fn = el.captureStream || el.mozCaptureStream;
      if (!fn) { fatal('This browser build has no captureStream() on media elements.'); return false; }
      captured = fn.call(el);
    } catch (e) {
      status('captureStream() failed on this element: ' + e.message);
      return false;
    }
    console.log('[TabWhisper FF] captureStream() returned', captured ? captured.getAudioTracks().length + ' audio tracks, ' + captured.getVideoTracks().length + ' video tracks' : 'null');
    if (!captured || !captured.getAudioTracks().length) {
      // Element exists but is not producing audio yet (paused / not
      // loaded / DRM-silent). Keep watching — it may start playing.
      status('Found <' + el.tagName.toLowerCase() + '> but it has 0 audio tracks (paused / not loaded / DRM-silent) — waiting…');
      return false;
    }
    startRecording(captured, el);
    return true;
  }

  function startWatching() {
    // Live pages load their <video> late, and players rebuild the
    // element / iframe mid-stream. Watch until Stop — NEVER fatal here.
    // v1.0.20 fatalled after 60s, and a frame that never had any media
    // (top frame / ad iframe) poisoned the background state with that
    // error even while another frame was capturing fine — a healthy
    // capture showed "No playable element after 60s" at the 60s mark.
    // Guard: a re-attach can call this while a watch is already running.
    try { if (observer) observer.disconnect(); } catch (e) {}
    observer = null;
    try { if (watchTimer) clearInterval(watchTimer); } catch (e) {}
    watchTimer = null;
    let waited = 0;
    try {
      observer = new MutationObserver(() => { tryAttach(); });
      observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
    } catch (e) {}
    watchTimer = setInterval(() => {
      waited += 1;
      if (tryAttach()) { clearInterval(watchTimer); watchTimer = null; }
      else if (waited === 60) {
        // Notice only — keep watching. The element may appear late
        // (slow player, reconnect), and a frame with no media must
        // never kill a capture running in another frame.
        status('Still no playable <video>/<audio> after 60s — open a page that is actually playing video/audio. Still watching…');
      }
    }, 1000);
  }

  async function start(newSettings) {
    console.log('[TabWhisper FF] tw-start received, settings:', newSettings);
    if (capturing) return { ok: false, error: 'Already capturing. Stop first.' };
    settings = newSettings;
    stopped = false;
    capturing = true;
    chunkIndex = 0;
    captureId = 'c' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    translateFallbackTried = false;
    // LLM pass state (v1.0.16): fresh per capture.
    llmContext = [];
    llmModelResolved = null;
    llmErrorShown = false;
    stats = freshStats(); pushStats();
    if (settings.overlayEnabled !== false) build();
    chunkMs = Math.max(3, Math.min(60, Number(settings.chunkSeconds) || 10)) * 1000;
    if (!tryAttach()) {
      // Only the top frame shows Waiting — an iframe that captures
      // pushes Ready/Listening via relay and overwrites it.
      if (IS_TOP) setCaptureState('waiting', 'No playable media yet — watching for one.');
      status('No <video>/<audio> playing yet — watching for one. Start the stream/video if it is paused.');
      startWatching();
    } else {
      audioState = 'ready';
      pushCaptureState();
    }
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    (async () => {
      if (msg.type === 'tw-start') { console.log('[TabWhisper FF] runtime tw-start'); return sendResponse(await start(msg.settings)); }
      if (msg.type === 'tw-stop') { stopInternal(); setCaptureState('stopped'); return sendResponse({ ok: true }); }
      if (msg.type === 'transcript' && msg.line) { beat(); showLine(msg.line); return sendResponse({ ok: true }); }
      if (msg.type === 'transcript-update' && msg.line) { beat(); updateLine(msg.line); return sendResponse({ ok: true }); }
      if (msg.type === 'capture-state' && msg.state) { beat(); if (msg.chunkSeconds) chunkMs = Math.max(3, Math.min(60, Number(msg.chunkSeconds) || 10)) * 1000; setCaptureState(msg.state, msg.detail || ''); return sendResponse({ ok: true }); }
      if (msg.type === 'capture-heartbeat') { beat(); return sendResponse({ ok: true }); }
      if (msg.type === 'stats' && msg.stats) { lastStats = msg.stats; renderStats(); return sendResponse({ ok: true }); }
      return sendResponse({ ok: false, error: 'Unknown message: ' + msg.type });
    })();
    return true;
  });

  // v1.0.21: late frames never got tw-start — tabs.sendMessage only
  // reaches frames that exist at send time, so an iframe created or
  // reloaded after Start (player rebuild) loads a fresh content script
  // that knows nothing, and the capture silently dies with it. Ask the
  // background on load whether this tab is supposed to be capturing.
  try {
    const hello = runtimeSend({ type: 'tw-hello' });
    if (hello && hello.then) hello.then((res) => {
      if (res && res.start && !capturing) start(res.settings);
    }).catch(() => {});
  } catch (e) {}

  // v1.0.13: NO unconditional build on load. The old code built the
  // overlay on EVERY top frame as soon as the content script was
  // injected, so every tab got an empty "Listening…" box. The overlay
  // is now built on demand only: start() builds it when capture starts
  // on THIS tab, and showLine()/status() build it on the first line.
})();
