// Tab Whisper — content script / live overlay
// Shows the latest English transcript lines at the bottom of the page.
// Toggleable, dismissible, and purely presentational: it never
// touches the page's audio, video, or chat.

(function () {
  if (window.__tabWhisperOverlayInstalled) return;
  window.__tabWhisperOverlayInstalled = true;

  const OVERLAY_ID = 'tab-whisper-overlay';
  let visible = true;
  let lines = [];

  // Capture-state dot (v1.0.23) — the notification the overlay never
  // had: a dead stream used to freeze the transcript with no notice.
  // Green solid = ready (armed, hearing nothing right now), blinking
  // red = listening (audio above the gate, chunk sent to Whisper),
  // blinking red/blue = an LLM translation is in flight, solid red =
  // dropped, grey = stopped/idle, amber = waiting/reconnecting.
  let captureState = 'idle';
  let lastAudioState = 'ready';
  let lastBeat = 0;
  let chunkMs = 10000;
  let watchdogDropped = false;
  let watchdogTimer = null;

  // Statistics bar (v1.0.27): latest Whisper + LLM numbers, pushed
  // from the offscreen doc via the background. statsOn mirrors the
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

  chrome.storage.local.get('settings', (stored) => {
    statsOn = !!(stored.settings && stored.settings.showStats === true);
    renderStats();
  });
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
  // Caption colors (v1.0.31): per-part text color + background, set as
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

  chrome.storage.local.get('captionStyle', (stored) => {
    if (stored.captionStyle) captionStyle = { ...DEFAULT_CAPTION_STYLE, ...stored.captionStyle };
    applyCaptionStyle();
  });


  const CAPTURE_LABELS = { idle: 'Idle', ready: 'Ready', listening: 'Listening', llm: 'LLM', reconnecting: 'Reconnecting', waiting: 'Waiting', dropped: 'Dropped', stopped: 'Stopped' };
  const CAPTURE_DOTS = { idle: 'tw-dot-idle', ready: 'tw-dot-ready', listening: 'tw-dot-listening', llm: 'tw-dot-llm', reconnecting: 'tw-dot-warn', waiting: 'tw-dot-warn', dropped: 'tw-dot-dead', stopped: 'tw-dot-idle' };

  function setCaptureState(state, detail) {
    captureState = state;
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

  // Quick snap (v1.0.28): park the overlay at a screen position.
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
    try { chrome.storage.local.set({ snapPosition: pos }); } catch (e) {}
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

  // Overlay title (v1.0.35): reflects the mode the user chose —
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
    // Overlay title (v1.0.35): set from the setting in
    // effect — plain live translation, or transcript + LLM.
    chrome.storage.local.get('settings', (stored) => {
      updateOverlayTitle(llmTitleOn(stored.settings));
    });
    // Restore a saved snap (v1.0.28) — a manual drag clears it, so a
    // hand-moved overlay is never yanked back.
    chrome.storage.local.get('snapPosition', (stored) => {
      if (stored.snapPosition) snapOverlay(stored.snapPosition);
    });
    // Firefox parity: per-button bubble-phase listeners were swallowed
    // on cam pages — the page's own click handlers stopPropagation()
    // before our buttons ever see the click. Use ONE capture-phase
    // delegated listener on the overlay itself, so it fires before the
    // page's handlers, and stopPropagation so the page never sees it.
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
        // The status pill is the start/stop button (v1.0.29): the action
        // matches what the pill shows — capturing states stop, idle /
        // stopped / dropped start. Same messages as the popup buttons.
        const stopping = (captureState === 'ready' || captureState === 'listening' || captureState === 'llm' || captureState === 'reconnecting' || captureState === 'waiting');
        chrome.runtime.sendMessage({ type: stopping ? 'popup-stop' : 'popup-start' }).catch(() => {});
      } else if (btn.id === 'tw-gear') {
        const panel = el.querySelector('#tw-settings');
        const slider = el.querySelector('#tw-dbslider');
        const val = el.querySelector('#tw-dbval');
        const show = panel.style.display === 'none';
        panel.style.display = show ? '' : 'none';
        if (show) {
          chrome.storage.local.get(['settings', 'captionStyle'], (stored) => {
            const cur = (stored.settings && typeof stored.settings.minDb === 'number') ? stored.settings.minDb : -40;
            slider.value = cur; val.textContent = cur;
            const chunk = el.querySelector('#tw-chunk');
            if (chunk) chunk.value = (stored.settings && typeof stored.settings.chunkSeconds === 'number') ? stored.settings.chunkSeconds : 10;
            const sk = el.querySelector('#tw-showskipped');
            if (sk) sk.checked = !(stored.settings && stored.settings.showSkipped === false);
            const llmBox = el.querySelector('#tw-llm');
            if (llmBox) llmBox.checked = !!(stored.settings && stored.settings.llmEnabled === true);
            const statsBox = el.querySelector('#tw-stats-toggle');
            if (statsBox) statsBox.checked = !!(stored.settings && stored.settings.showStats === true);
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
    // Drag by the header to move the overlay anywhere on the page.
    // Buttons don't start a drag — only the header bar itself.
    const header = el.querySelector('.tw-header');
    header.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      closeSnapMenu();
      // A manual drag overrides any saved snap (v1.0.28): the snap is
      // a starting position, not a lock — clear it so a rebuild doesn't
      // yank the overlay back after the user moved it by hand.
      try { chrome.storage.local.remove('snapPosition'); } catch (err) {}
      const rect = el.getBoundingClientRect();
      // Drop the centering transform once, so left/top are absolute.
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
    // Chunk length (v1.0.15): save on change, clamped 3–60s.
    const chunkInput = el.querySelector('#tw-chunk');
    if (chunkInput) {
      chunkInput.addEventListener('change', () => {
        const v = Math.max(3, Math.min(60, Number(chunkInput.value) || 10));
        chunkInput.value = v;
        chrome.storage.local.get('settings', (stored) => {
          const s = { ...(stored.settings || {}), chunkSeconds: v };
          chrome.storage.local.set({ settings: s });
        });
      });
    }
    const skipBox = el.querySelector('#tw-showskipped');
    if (skipBox) {
      skipBox.addEventListener('change', () => {
        chrome.storage.local.get('settings', (stored) => {
          const s = { ...(stored.settings || {}), showSkipped: skipBox.checked };
          chrome.storage.local.set({ settings: s });
        });
      });
    }
    // LLM toggle (v1.0.17): same pattern as showSkipped — popup checkbox
    // + overlay gear, default off, applies on next Start.
    const llmBox = el.querySelector('#tw-llm');
    if (llmBox) {
      llmBox.addEventListener('change', () => {
        chrome.storage.local.get('settings', (stored) => {
          const s = { ...(stored.settings || {}), llmEnabled: llmBox.checked };
          chrome.storage.local.set({ settings: s });
        });
        updateOverlayTitle(llmBox.checked);
      });
    }
    // Statistics toggle (v1.0.27): same pattern, but the bar itself
    // applies live — no restart needed, it just shows/hides.
    const statsBox = el.querySelector('#tw-stats-toggle');
    if (statsBox) {
      statsBox.addEventListener('change', () => {
        statsOn = statsBox.checked;
        chrome.storage.local.get('settings', (stored) => {
          const s = { ...(stored.settings || {}), showStats: statsBox.checked };
          chrome.storage.local.set({ settings: s });
        });
        renderStats();
        if (statsOn) {
          chrome.runtime.sendMessage({ type: 'stats-request' }, (res) => {
            if (res && res.stats) { lastStats = res.stats; renderStats(); }
          });
        }
      });
    }
    // Sensitivity slider (v1.0.15): live label on input, save on change.
    const slider = el.querySelector('#tw-dbslider');
    const dbval = el.querySelector('#tw-dbval');
    if (slider) {
      slider.addEventListener('input', () => { dbval.textContent = slider.value; });
      slider.addEventListener('change', () => {
        const v = Math.max(-60, Math.min(-10, Number(slider.value) || -40));
        chrome.storage.local.get('settings', (stored) => {
          const s = { ...(stored.settings || {}), minDb: v };
          chrome.storage.local.set({ settings: s });
        });
      });
    }
    // Caption colors (v1.0.31): one handler per swatch, live update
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
        chrome.storage.local.set({ captionStyle });
      });
    }
    const resetBtn = el.querySelector('#tw-c-reset');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        captionStyle = { ...DEFAULT_CAPTION_STYLE };
        chrome.storage.local.set({ captionStyle });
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
    const box = el.querySelector('#tw-lines');
    if (!box) return;
    // Only auto-scroll if the user was already at the bottom — if they
    // scrolled up to read, don't yank them back down on every new line.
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
    const last = lines[lines.length - 1];
    if (last && sameLine(last, line) && last.text === line.text) return; // already shown — dedup
    lines.push(line);
    if (lines.length > 50) lines.shift();
    build();
    render();
  }

  // LLM pass (v1.0.17): swap one line in place with its idiomatic
  // English version, matched by capture id (v1.0.38). If the line isn't
  // in the overlay yet (popup history only), there is nothing to swap.
  function updateLine(line) {
    const i = findLineIndex(lines, line);
    if (i < 0) return;
    const prev = lines[i];
    // Save Transcript (v1.0.30): keep the source language name — the
    // update overwrites languageName with the target (e.g. 'English
    // (LLM)'), and the file tags the original with its source language.
    lines[i] = { ...prev, ...line, originalLanguageName: prev.originalLanguageName || prev.languageName };
    render();
  }

  function showStatus(text) {
    const el = build();
    if (!el) return;
    const box = el.querySelector('#tw-lines');
    if (!box) return;
    const div = document.createElement('div');
    div.className = 'tw-line tw-empty';
    div.textContent = '» ' + text;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'transcript' && msg.line) {
      beat();
      showLine(msg.line);
    }
    if (msg.type === 'transcript-update' && msg.line) {
      beat();
      updateLine(msg.line);
    }
    if (msg.type === 'status' && msg.text) {
      beat();
      showStatus(msg.text);
    }
    if (msg.type === 'capture-state' && msg.state) {
      beat();
      if (msg.chunkSeconds) chunkMs = Math.max(3, Math.min(60, Number(msg.chunkSeconds) || 10)) * 1000;
      setCaptureState(msg.state, msg.detail || '');
    }
    if (msg.type === 'capture-heartbeat') {
      beat();
    }
    if (msg.type === 'stats' && msg.stats) {
      lastStats = msg.stats;
      renderStats();
    }
  });

  // v1.0.14: NO unconditional build on load. The old code built the
  // overlay on EVERY tab as soon as the content script was injected
  // (manifest matches <all_urls>), so every tab got an empty
  // "Listening…" box. The overlay is now built on demand only:
  // showLine()/showStatus() call build() when the first transcript or
  // status line arrives for THIS tab (the capturing tab).
})();
