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
    pill.title = detail ? ('Capture: ' + state + ' — ' + detail) : ('Capture: ' + state);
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

  function build() {
    let el = document.getElementById(OVERLAY_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = OVERLAY_ID;
    el.innerHTML =
      '<div class="tw-header">' +
        '<span class="tw-title">Tab Whisper — live English</span>' +
        '<span class="tw-status" id="tw-status" title="Capture: idle"><span class="tw-dot tw-dot-idle"></span><span class="tw-state-text">Idle</span></span>' +
        '<button type="button" class="tw-btn" id="tw-bottom" title="Jump to latest line">↓ Bottom</button>' +
        '<button type="button" class="tw-btn" id="tw-toggle" title="Hide/show transcript">Hide</button>' +
        '<button type="button" class="tw-btn" id="tw-gear" title="Sensitivity — ignore chunks quieter than (dB)">⚙</button>' +
        '<button type="button" class="tw-btn" id="tw-close" title="Remove overlay (capture keeps running)">×</button>' +
      '</div>' +
      '<div class="tw-lines" id="tw-lines"><div class="tw-line tw-empty">Listening… English transcript will appear here.</div></div>' +
      '<div class="tw-settings" id="tw-settings" style="display:none">' +
        '<label>Sensitivity — ignore chunks quieter than <span id="tw-dbval">-40</span> dB ' +
        '<input type="range" id="tw-dbslider" min="-60" max="-10" step="1" value="-40"></label> ' +
        '<span class="tw-note">Saved — applies on next Start.</span><br>' +
        '<label>Chunk (seconds) <input type="number" id="tw-chunk" min="3" max="60" step="1" value="10" style="width:52px"></label> ' +
        '<span class="tw-note">3–60s, 10s default. Shorter = faster lines, less accurate.</span>' +
        '<br><label><input type="checkbox" id="tw-showskipped" checked> Show skipped quiet chunk messages</label>' +
        '<br><label><input type="checkbox" id="tw-llm"> LLM idiomatic translation</label> <span class="tw-note">Applies on next Start.</span>' +
      '</div>';
    document.body.appendChild(el);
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
      if (btn.id === 'tw-bottom') {
        const box = el.querySelector('#tw-lines');
        if (box) box.scrollTop = box.scrollHeight;
      } else if (btn.id === 'tw-gear') {
        const panel = el.querySelector('#tw-settings');
        const slider = el.querySelector('#tw-dbslider');
        const val = el.querySelector('#tw-dbval');
        const show = panel.style.display === 'none';
        panel.style.display = show ? '' : 'none';
        if (show) {
          chrome.storage.local.get('settings', (stored) => {
            const cur = (stored.settings && typeof stored.settings.minDb === 'number') ? stored.settings.minDb : -40;
            slider.value = cur; val.textContent = cur;
            const chunk = el.querySelector('#tw-chunk');
            if (chunk) chunk.value = (stored.settings && typeof stored.settings.chunkSeconds === 'number') ? stored.settings.chunkSeconds : 10;
            const sk = el.querySelector('#tw-showskipped');
            if (sk) sk.checked = !(stored.settings && stored.settings.showSkipped === false);
            const llmBox = el.querySelector('#tw-llm');
            if (llmBox) llmBox.checked = !!(stored.settings && stored.settings.llmEnabled === true);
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
      const rect = el.getBoundingClientRect();
      // Drop the centering transform once, so left/top are absolute.
      el.style.transform = 'none';
      el.style.left = rect.left + 'px';
      el.style.top = rect.top + 'px';
      el.style.bottom = 'auto';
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
      const langTag = l.languageName ? '<span class="tw-lang">[' + String(l.languageName).replace(/&/g, '&amp;').replace(/</g, '&lt;') + ']</span> ' : '';
      return '<div class="tw-line"><span class="tw-time">' + time + '</span> ' + langTag + safe + '</div>';
    }).join('') || '<div class="tw-line tw-empty">Listening…</div>';
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  function showLine(line) {
    const last = lines[lines.length - 1];
    if (last && last.chunk === line.chunk && last.text === line.text) return; // already shown — dedup
    lines.push(line);
    if (lines.length > 50) lines.shift();
    build();
    render();
  }

  // LLM pass (v1.0.17): swap one line in place with its idiomatic
  // English version, matched by chunk index. If the line isn't in the
  // overlay yet (popup history only), there is nothing to swap.
  function updateLine(line) {
    const i = lines.findIndex((l) => l.chunk === line.chunk);
    if (i < 0) return;
    lines[i] = { ...lines[i], ...line };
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
  });

  // v1.0.14: NO unconditional build on load. The old code built the
  // overlay on EVERY tab as soon as the content script was injected
  // (manifest matches <all_urls>), so every tab got an empty
  // "Listening…" box. The overlay is now built on demand only:
  // showLine()/showStatus() call build() when the first transcript or
  // status line arrives for THIS tab (the capturing tab).
})();
