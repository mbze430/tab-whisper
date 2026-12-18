# Tab Whisper — Local Tab Audio to Whisper

A Chrome MV3 extension that captures the **active tab's audio** and feeds it,
in chunks, to **your own local Whisper server**. No cloud transcription,
no account, no 20-minutes-a-month freemium timer.

Built for: watching a Russian-speaking live stream in desktop Chrome and
reading the English translation live, using a local Whisper (via OpenWebUI /
whisper.cpp / faster-whisper) that you already run.

## TRUE closed-loop privacy

Tab Whisper is a closed loop: tab audio goes to **your** Whisper server, the transcript goes to **your** LLM server, and the translation comes back to **your** screen. Nothing in the loop touches Google, Meta, Anthropic, or any datacenter — no cloud transcription, no cloud translation, no account, no telemetry, no analytics. Once a datacenter has your audio, it's high visibility and fair game for training or whatever else; here, nobody else ever gets it.

- The extension's only network calls are to the two server URLs you configure (Whisper transcriptions + LLM completions/models). It has no server of its own and phones home to nobody.
- Defaults are localhost placeholders — out of the box, nothing is sent anywhere until you enter a server and press Start.
- Transcript history lives in local extension storage on your machine, and Save Transcript is a local file download. Nothing is uploaded, ever.
- **Warning — cloud breaks the loop:** you *can* point the URLs at a cloud Whisper or LLM service — the extension won't stop you — but the moment you do, that service has your audio and your transcript, and the closed-loop privacy is gone. That is your choice, not ours. Keep both URLs on localhost or your own LAN to stay closed-loop.

## What it does

1. Click **Start capturing this tab** in the popup, or press **Ctrl+Shift+Y** (Mac: Cmd+Shift+Y) — the shortcut toggles capture on the active tab. The extension calls
   `chrome.tabCapture.capture()` on the active tab.
2. An offscreen document records the tab audio with `MediaRecorder`
   (WebM/Opus, default 10-second chunks — configurable 3–60 s).
3. Each chunk is POSTed as multipart/form-data to your configured
   Whisper endpoint, OpenAI-compatible:
   - Task **Transcribe** → `…/v1/audio/transcriptions`, source
     auto-detected per chunk (speech → same-language text, no translation).
     The optional Source language code forces a source; blank/auto detects.
   - Task **Translate** → speech → the **Translate to** target language.
     English target with the LLM pass off uses `…/v1/audio/translations`
     (that endpoint outputs English only); a non-English target — or the
     LLM pass on — transcribes native first, then the LLM translates.
4. The returned text appears live in:
   - a bottom overlay on the page (toggleable / dismissible), and
   - the popup's Transcript history (kept in `chrome.storage.local`, max 200 lines, Copy all / Clear).

## Install (Load unpacked)

1. Open Chrome (desktop only — Chrome on Android does not support extensions).
2. Go to `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder (`tab-whisper-extension/`).
4. Pin the extension (puzzle icon → pin “Tab Whisper”).

No build step, no npm, no remote code. The only network traffic is the
POSTs to the Whisper and LLM URLs you configure.

## Point it at your Whisper

Open the extension popup → **Whisper server** section. Nothing here is
pre-filled with a real server — the defaults are localhost placeholders.
Fill in yours:

| Setting | What to put |
|---|---|
| Endpoint URL | Your OpenAI-compatible transcriptions URL. Default: `http://localhost:8080/v1/audio/transcriptions` |
| API key | Blank for a local, no-auth server. If your server requires auth, paste the key (OpenWebUI: your OpenWebUI API key). |
| Model | The model name your server expects, e.g. `whisper-1`, or your local model name. |
| Source language | Blank/`auto` (default, detect per chunk) or a code like `ru` to force that source. Never the output language. |
| Task | **Transcribe** (native, no translation) or **Translate** (to the Translate-to target). |
| Translate to | Target/output language, code or name (`en`, `de`, `ru`, `zh`, `yue`, English, Chinese...). |
| Chunk (seconds) | 10 by default. Shorter = lower latency, more Whisper calls, worse context. Longer = better sentences, more lag. |
| Overlay | Show/hide the on-page live transcript. |

> **Warning:** you can point the Endpoint URL at a cloud Whisper service and it will work — but that service then hears your audio, and the closed-loop privacy in the section above is broken. Same for the LLM URL in the popup's LLM fieldset: a cloud LLM gets your transcript. Keep both on localhost or your own LAN to stay closed-loop.

### OpenWebUI

OpenWebUI's native STT endpoint is usually:

```
http://localhost:8080/api/v1/audio/transcriptions
```

— note the `/api/` segment. If you set the plain `/v1/…` URL and get
HTTP 404, switch to the `/api/v1/…` form (or vice versa for a plain
whisper.cpp / faster-whisper server, which uses `/v1/audio/transcriptions`).
The extension derives the `/translations` endpoint from whichever base
you enter, so you only need to get the transcriptions URL right.

If your OpenWebUI is on a different host/port, put that host/port in the URL.
The manifest allows `localhost` and `127.0.0.1` only. If your server is
on another LAN host, add it to `host_permissions` in `manifest.json`
and reload the extension.

### whisper.cpp / faster-whisper server

Point the URL at your server's OpenAI-compatible endpoint, e.g.:

```
http://localhost:8080/v1/audio/transcriptions
```

Set **Model** to whatever your server expects (some local servers ignore
the model field entirely; some require an exact local model name).

## Test it — in this order

1. **YouTube first (controlled test).** Open a Russian-language YouTube
   video in Chrome, make sure you can hear it, click the extension →
   **Start capturing this tab**. Within ~10 s + Whisper inference time
   you should see English lines in the overlay and in the popup history.
   If nothing appears, check the popup status line — it reports the
   Whisper HTTP error verbatim (404 = wrong URL, connection refused =
   server not running).
2. **Live stream next.** Open the live stream tab, start capture on
   *that* tab. Live speech is messier than a recorded video (music,
   overlapping talk, BRB screens) — expect occasional empty chunks
   (skipped automatically if < 1 KB) and imperfect sentences.
3. **Then the real room.** Same steps. Keep the captured tab active:
   tabCapture only works on the active tab in its window.

## v1.0.45 — Source/target language semantics fixed (Dec 17, 2026)

- Bug: the old Language field (default `ru`) was sent to Whisper as the forced source in Transcribe mode, so English speech came out Russian — and typing a target like `zh` there forced Chinese transcription. Source and target are now separate fields with separate names: **Source language** (blank/auto = detect per chunk; a code deliberately forces that source) vs **Translate to** (output, code or name: `en`/`de`/`ru`/`zh`/`yue`...). The target is never sent as Whisper's `language` parameter.
- Modes: Transcribe + LLM off = native only. Translate + English + LLM off = Whisper `/translations` (English-only endpoint, literal). LLM pass on (either Task) or Translate + non-English target = native transcribe, then LLM → target; a non-English target forces the LLM pass even with the checkbox unchecked, instead of silently returning English.
- One-time migration clears the polluted stored source (old `ru` default / target typed into it) back to auto; a source code set after this build persists. Target codes resolve to names for the prompt/tag (`zh` → Chinese) and the already-in-target skip gate. Capture-start status line now prints the effective mode.

## v1.0.42 — Validator rejects slash-separated alternative lists (Dec 3, 2026)

- **The LLM validator now rejects "A / B / C" alternative lists.** The Dec 3 transcript had the model return three translations of one line joined by " / " (17:55:55). An output is rejected when splitting on " / " yields 2+ segments of 3+ words each, with the same one retry, then the original stays. Token pairs like "and/or", "AC/DC" and "10 / 20", and short ranges like "5 / 6 pm", pass — they have a segment under 3 words.

## v1.0.41 — Save .txt downloads from the popup (Dec 3, 2026)

- **Save .txt now downloads from the popup, not the background.** The Save As dialogue only appears for a call made with a user gesture — the popup click has one, the background service worker does not, so the background route silently saved to Downloads (and the handler could die before replying, showing "Save failed" — most likely on a Chrome build loaded before v1.0.30, when the `downloads` permission was added). The popup now calls `chrome.downloads.download({ saveAs: true })` directly with a `data:` URL, so the dialogue appears and the download survives the popup closing. Real errors now surface as "Save failed" instead of a false "Saved".

## v1.0.40 — LLM validator rejects explanatory outputs (Dec 3, 2026)

The model sometimes annotates instead of translating — fluent meta-commentary like "(or: You were with Igor Negoda.) — the phrase is a sign-off, literally ..." (Dec 3, same sign-off translated twice 60s apart). The guard sentence and the junk checks can't catch fluent text, so the validator now also rejects parenthetical alternatives, dash-led explanations, "literally" + a quote, and single-word labels ("Song" for a song title). Rejected outputs get the same one retry as other degenerate output, then the original stays.

## v1.0.39 — Drop punctuation-only lines + guard against repeating earlier lines (Dec 3, 2026)

Two findings from the Dec 3 transcript (Firefox v1.0.40): silence comes back as a lone "." on many chunks, and the LLM re-translated the 12:49:56 line for the 12:51:55 fragment instead of translating the fragment — the model repeating an earlier context line, now that the unique line ids rule out a swap landing on the wrong line. Lines that normalize to empty are now dropped like any other hallucination, and the LLM instruction adds: translate only the line to translate, do not repeat or re-translate an earlier line from the context.

## v1.0.38 — Unique line id + LLM degenerate-output retry (Dec 2, 2026)

Two fixes from the Dec 2 transcript analysis (`tab-whisper-2026-12-02-1512.txt`):

- **Swaps now match by capture id, not chunk alone.** `chunk` resets to 0 on every Start while history persists across captures, so a swap could land on an earlier capture's same-index line — the smoking gun was [Japanese] "Секунду" → "__________", a Russian line wearing a Japanese tag inherited from an earlier capture. Every line is now stamped `id: captureId + ':' + chunk` (captureId fresh on every Start); all swap sites (background history + overlay) match by id, with chunk-only fallback only for legacy lines that have no id. Chunk numbering, stats, and save format are unchanged.
- **LLM degenerate output is rejected and retried once.** The v1.0.35/37 guard sentence didn't hold — the model still answered "?" (15:06:01), "(blank)" (15:06:10), and "__________" (14:58:27). Before swapping in, the client now rejects empty / punctuation-only / underscores-only / literal "(blank)" output and retries once with the same prompt and a fresh 15s budget. If the retry is also junk, the original line stays and it counts as failed (not lost, unless it was a timeout/truncation, as before). Legitimate short translations ("Yes.", "Hi!") still pass. No new prompt sentence.

## v1.0.37 — Scrollbar in the overlay settings panel (Dec 2, 2026)

The gear panel (sensitivity, chunk length, LLM toggle, stats toggle, caption colors) had grown taller than the overlay, and the overlay clips overflow — so the caption colors and Reset button at the bottom were unreachable. The panel is now a scrolling region like the transcript area: it shrinks to fit the overlay and scrolls internally, capped at 55vh, with the same thin scrollbar styling as the transcript list.

## v1.0.36 — Multilingual hallucination blocklist (Dec 2, 2026)

Whisper hallucinates "thank you for watching" on silence/music in every language it knows — the old blocklist was English + two Russian phrases only, so the Japanese/Korean/Spanish variants sailed through and even got sent to the LLM. The list now covers the outro family in 12 languages (EN/JA/KO/ES/PT/FR/DE/RU/UK/IT/TR + the Russian subtitle-credit lines), and the matcher now strips leading punctuation too (¡ ¿ « »), so "¡Gracias por ver!" matches. Still exact-match after normalizing — bare "thank you" / "gracias" are real speech and stay unblocked.

## v1.0.35 — LLM additional prompt + overlay title follows the mode (Dec 2, 2026)
- New popup field in the LLM section: "Additional instructions for the LLM" — free text, appended to every LLM call after the built-in instruction, so you can tune the translation for your own target language, keep a style, or fix a habit the model has. Empty by default, saved with the rest of the settings.
- The built-in instruction gained one guard sentence from the Dec 2 transcript analysis: always translate the line itself — never reply with only punctuation, and never describe or label the line instead of translating it (the model had answered "?" to a fragmented line and "Song" to a lyric).
- Overlay title no longer hardcodes a language: it reads "Live Translation" with the LLM pass off and "Transcript + LLM" with it on, updated live when the toggle changes. The "(Firefox)" suffix is gone too.

## v1.0.34 — Save Transcript removed from the overlay (Dec 2, 2026)
- The overlay header Save button and the gear-panel Whisper/LLM checkboxes are gone — bare "Save" read as saving settings, and the overlay is crowded enough. Save Transcript lives in the popup only now ("Save .txt" + the same two checkboxes, full stored history up to 200 lines). No behavior change to the popup save.

## v1.0.33 — Overlay Save button renamed (Dec 2, 2026)
- The overlay header button said just "Save", which reads as saving settings. It now says "Save .txt" — same as the popup button, same small button, and the tooltip already said what it does. No behavior change.

## v1.0.32 — Save Transcript in the popup (Dec 2, 2026)
- The popup's Transcript section now has its own "Save .txt" button (next to Copy all / Clear) plus the same Whisper / LLM checkboxes as the overlay gear. Same paired timestamp format and Save As dialogue — but it saves from the stored history (up to 200 lines) instead of the overlay's last 50, so it's the full session.
- The checkboxes share the overlay gear's storage keys, so changing one side updates the other; both off greys out both Save buttons. The background now preserves the source language name in the stored history too, so a saved file tags the original [Russian] even after the swap. History swapped before this build has no recorded source language, so those originals save as [Unknown].

## v1.0.31 — Caption colors in the gear panel (Dec 2, 2026)
- New "Caption colors" section in the overlay gear panel: per-part text color + background swatches for the timestamp, the language tag, the LLM tag, the original (Whisper) text, and the LLM text. First swatch in each row is the text color, second is the background. Picking a color updates the overlay live; a "Reset colors" button restores the defaults.
- Defaults are the current look (mint timestamp #9be7c4, blue language tag #8ecbff, #f2f2f2 text, transparent backgrounds), so nothing changes until you touch a swatch. LLM lines now get their own classes (`tw-llm-tag` / `tw-llm-text`) so they can be colored separately from the originals.
- Stored under the `captionStyle` key (like the snap position), so a popup save can't wipe it, and it sticks across reloads.

## v1.0.30 — Save Transcript button in the overlay (Dec 2, 2026)
- New "Save" button in the overlay header: downloads this session's transcript as a .txt file, original line first then the LLM translation under it, both with the original chunk's timestamp — `21:14:02 [Russian]` / original text, blank line, `21:14:02 [Russian (LLM)]` / translation. Lines that never swapped (target-language source, timeout, failed) save as original only.
- The download uses `saveAs: true`, so the OS Save As dialogue appears with a suggested name like `tab-whisper-2026-12-02-2136.txt` — nothing is silently saved to Downloads, and nothing auto-saves. Local only.
- Needs the new `downloads` permission in the manifest (the background does the download — `chrome.downloads` is not available in content scripts). The file holds the overlay's lines (last 50); the source language tag is preserved across the LLM swap so the file still says [Russian], not [English (LLM)].
- Two checkboxes in the overlay gear panel (both on by default) choose what gets saved: "Whisper — original transcript lines" and "LLM — LLM translation lines". Both on = paired format above; only Whisper = originals only; only LLM = translations only (lines that never swapped are skipped); both off greys out the Save button and nothing saves.

## v1.0.29 — Status pill is now the start/stop button (Dec 2, 2026)
- The header status pill (green Ready / blinking red Listening / red-blue LLM / grey Idle) is now a button: click it to stop while capturing, click it to start while idle, stopped, or dropped. The action always matches what the pill shows, and the hover tooltip says which way it goes ("Click to stop capture." / "Click to start capture.").
- It sends the same `popup-start` / `popup-stop` messages as the popup buttons, so the popup Start/Stop and Ctrl+Shift+Y keep working exactly as before. The pill keeps showing the live state — it just also controls it now.

## v1.0.28 — Quick snap: overlay position menu (Dec 2, 2026)
- The header's "↓ Bottom" button is now "Snap ▾" — a dropdown with Top / Right / Left / Bottom that parks the overlay at that screen position in one click. The old jump-to-latest-line action lives in the same menu as "↓ Jump to latest line", so nothing is lost.
- A snap is a starting position, not a lock: grabbing the header to drag still works right after a snap (the drag handler converts the snap's centering transform back to absolute left/top, and also clears `right`), and a manual drag clears the saved snap so a rebuild never yanks the overlay back after you moved it by hand. The snap choice is remembered across reloads until you drag it.
- Menu closes on select, on any other overlay button, on drag start, and on clicking outside the overlay.

## v1.0.27 — Statistics bar in the overlay (Dec 2, 2026)
- New toggle "Statistics" (popup + overlay gear, default off): a thin bar under the overlay header showing Whisper + LLM numbers live — last Whisper chunk round-trip, chunks sent / quiet-skipped / failed; last LLM call tok/s (from the response `timings`) and latency, lines swapped / failed / lost.
- "Lost" = LLM work that never produced a usable line: calls killed by the 15s timeout, and calls truncated by max_tokens (`finish_reason: length`). A timeout counts as both failed and lost; a truncation counts as lost but its partial text still swaps in.
- No slot polling in v1 — `/slots` stays a terminal watch; the bar only uses numbers already flowing through the extension.

## v1.0.26 — Closing the capturing tab left the popup stuck (Dec 1, 2026)

- Root cause: `capturing` / `capturingTabId` lived only in the service worker's memory. The worker is terminated when idle and restarts with both wiped, while `storage.local.state.capturing` — what the popup reads — still said `true`. Then `tabs.onRemoved` compared the closed tab against a wiped `capturingTabId` (null) and never matched, and `stopCapture()` early-returned on the wiped flag without ever clearing storage — so even pressing Stop couldn't recover it. Fix: storage is now the source of truth — the background rehydrates from it before acting, `stopCapture()` clears storage first (before the slow offscreen close, so a worker termination mid-cleanup can't re-stick it), and the offscreen doc got an independent 5s stream watchdog so a dead stream fatals even if the MediaRecorder stalls.

## v1.0.25 — LLM target language picker (Dec 1, 2026)

- New popup field "Translate to (LLM output language)": any language name your LLM knows — English (default), Russian, Spanish, Romanian, Chinese... The prompt, the trailing cue, and the overlay tag (`[Russian (LLM)]`) all follow it. The skip gate now compares the detected source code against the target code, so lines already in the target language are never sent (before it hardcoded English — an English source line would have been skipped even when the target was Russian).

## v1.0.24 — First Start died, second stayed solid (Dec 1, 2026)

- Root cause: the background stopped the capture on ANY URL change in the tab (`tabs.onUpdated` + `changeInfo.url`). Cam pages settle their URL (redirect, hash/state) shortly after load — the first Start died when the settle landed, the second Start (page settled) stayed solid. The listener is removed: a real navigation needs no stop here, the tabCapture stream ends and the offscreen liveness check fatals with solid red Dropped instead.
- Ruled out by the Chrome docs: the offscreen document is NOT auto-closed — only the `AUDIO_PLAYBACK` reason has a 30s lifetime limit; `USER_MEDIA` (what this uses) has none.

## v1.0.23 — Overlay capture-state dot (Dec 1, 2026)

- The overlay header now has a status dot: **green solid = Ready** (armed, hearing nothing right now), **blinking red = Listening** (audio above the dB gate, chunk sent to Whisper), **blinking red/blue = LLM** (a translation call is in flight), **solid red = Dropped**, grey = Stopped/Idle, amber = Waiting/Reconnecting. Hover the dot for the detail (e.g. the drop reason).
- A dead stream used to freeze the transcript with no notice at all. Two fixes: the offscreen doc now fails loud when the tabCapture stream has no live audio track (solid red Dropped with the reason, instead of spinning forever on empty blobs), and a heartbeat watchdog flips the dot to Dropped if no recorder cycle arrives for 3 chunk intervals.

## v1.0.22 — LLM switched to plain /v1/completions (Dec 1, 2026)

- Test B passed, Test A failed: the chat endpoint wraps the prompt in the model's think template and it reasons for the full 15s timeout on every call — `enable_thinking: false` is ignored both top-level and in `chat_template_kwargs`. Plain `/v1/completions` has no chat template, so the model just outputs the translation (first token " Lord"). `callLlm` now sends a raw `prompt` with `max_tokens: 256` and `stop: ['\n']`, and parses `choices[0].text`. A stored `/v1/chat/completions` URL is auto-rewritten to `/v1/completions`; the default is now `http://localhost:8080/v1/completions`.

## v1.0.21 — LLM model lookup timeout (Dec 1, 2026)

- `resolveLlmModel()` (GET /v1/models) had no timeout — a hung lookup stalled `callLlm` silently forever: no error, no status line, looked like the LLM was never called. Now 5s, then falls back to the configured model.

## v1.0.20 — Popup label (Dec 1, 2026)

- Whisper server fieldset now reads "Local Whisper Server (All Private)".

## v1.0.19 — LLM reasoning burn fix (Nov 30, 2026)

- The LLM pass never completed because a local 30B model generates at ~13 tok/s and its reasoning channel burned the whole 1024-token budget thinking: a test hit 30s with 315 tokens generated and no answer yet (a full budget is ~79s), so the extension's 15s timeout fired every time. The request now sends `enable_thinking: false` and the system prompt says to answer directly with no reasoning/thinking/`<think>` block. A one-line translation is ~30 tokens, ~5s total. If the server ignores the field, the prompt instruction is the fallback. Static checks only — test on your own setup.

## v1.0.18 — LLM language-detection fix (Nov 30, 2026)

- The v1.0.17 language lock is gone. It latched onto the first chunk — in a room playing English music that was `en` — then tagged every later line with the locked language, so Russian speech arrived as `[English]` and was never sent to the LLM, and it could never switch because speech/music alternate and every English music chunk reset the pending counter. Each line now uses its own chunk's Whisper detection, with a script veto: Cyrillic text Whisper called `en` is treated as Russian. Static checks only — test on your own setup.

## v1.0.17 — LLM idiom pass (Nov 30, 2026)

- New toggle, in the popup and in the overlay ⚙ panel: "LLM idiomatic English", off by default. When on, Whisper switches to Transcribe (auto-detect, same language it hears) and each original line + the last 8 lines as context is sent to your own LLM (`/v1/chat/completions`, URL and model editable in the popup exactly like the Whisper URL — defaults are localhost placeholders; the model id is auto-discovered via `GET /v1/models`). The overlay shows the original line first, then swaps in the LLM English in place ~1–2s later. LLM timeout/fail (15s) keeps the original line and never blocks. Language locked after the first detection and only switched after 2 confident chunks (lock removed in v1.0.18 — see above). Per-request temp 0.2, max_tokens 1024 (a reasoning model's channel eats small budgets). Clean translation prompt only — no persona prompt. Direct to your LLM, no proxy. Test on your own setup.

## v1.0.16 — Hide skipped-chunk messages (Nov 25, 2026)

- New checkbox, in the overlay ⚙ panel and in the popup: "Show skipped quiet chunk messages", on by default. Uncheck it and the `» Skipped quiet chunk (peak -40.3 dB < -37 dB) — not sent to Whisper.` lines stop appearing. Quiet chunks are still skipped — only the message is hidden. Applies on the next Start.

## v1.0.15 — Overlay ⚙ settings (Nov 25, 2026)

- New: a ⚙ button in the overlay header opens a settings panel right on the page — sensitivity (dB gate) slider, -60 to -10, and chunk length, 3–60s. No more going back to the extension popup. Both save to the same settings the popup uses, and both apply on the next Start (stop first if capturing).

## v1.0.14 — Overlay only on the capturing tab (Nov 25, 2026)

- Bug fix: the overlay was built on EVERY tab on page load, because the content script (injected into `<all_urls>`) built it unconditionally. Now it builds on demand only — when capture starts on that tab, or the first transcript/status line arrives for it. Other tabs get no overlay at all.

## v1.0.13 — Copy all keeps the language tag (Nov 25, 2026)

- Bug fix: Copy all was dropping the `[Language]` tag — the popup display showed it, but the copied text was built from `l.text` only. Now copied lines match the display: `3:51:02 PM [English] 🎵`.

## v1.0.12 — Auto-detect language (Nov 25, 2026)

- Whisper requests now use `response_format=verbose_json` (was `json`), which returns the auto-detected source language. Every overlay/popup line is tagged, e.g. **[Russian] Hello**, and the overlay shows `» Detected language: Russian (ru)` when it changes. Caveat: Whisper guesses from the first seconds of a chunk, so a short/noisy chunk can mis-detect — treat it as "possibly", not certain.

## v1.0.11 — Keyboard shortcut (Nov 25, 2026)

- **Ctrl+Shift+Y** (Mac: Cmd+Shift+Y) starts/stops capture on the active tab, no popup needed. Change it at `chrome://extensions/shortcuts`, or click **Change shortcut…** in the popup — pick any combination you want, or remove it entirely.

## v1.0.10 — Firefox parity (Nov 25, 2026)

Ported back from the Firefox fork (which diverged Nov 25):
- **dB gate (user-settable):** popup "Ignore chunks quieter than (dB)", default -40, range -60 to -10. Implemented in `offscreen.js` with an AnalyserNode tapped parallel to the audio passthrough (no sound change). Quiet chunks are skipped, overlay shows `» Skipped quiet chunk (peak X dB < -40 dB) — not sent to Whisper.` Music is loud and still passes — the blocklist below is what catches those.
- **Hallucination blocklist:** exact-match drop of "thanks for watching", "thank you for watching", "продолжение следует", "субтитры сделал dimatorzok".
- **Translate fallback on 500 too:** was 404/405 only; now also falls back to transcriptions once on a 500 (server language-detection crash / GPU OOM).
- **Overlay buttons:** capture-phase delegated listener + `type="button"` + `pointer-events:auto` — cam pages were swallowing Hide/X clicks. Plus dedup guard (chunk + text) and `» status` lines relayed to the overlay.
- **Default URL is localhost** `http://localhost:8080/v1/audio/transcriptions` — point it at your own Whisper server in the popup.
- **Not ported (Firefox-only, N/A on Chrome):** `captureStream()` media-element capture, storage `browser.*` shim, audio-only MediaStream fix (tabCapture is audio-only already), top-frame-only overlay (Chrome manifest already has no `all_frames`).

## Known limits

- **Desktop Chrome only.** No Android, no Firefox (MV3 + tabCapture differ).
- **Active tab only.** Switching tabs stops the audio feed for the
  captured tab; navigating the captured tab or closing it stops capture
  cleanly (the extension stops and reports it in the popup).
- **Latency ≈ chunk length + Whisper inference.** At 10 s chunks, expect
  roughly 12–20 s behind live speech on a local GPU box, longer on CPU.
  This is a live *translation* feed, not a real-time conversation — you
  will always be a chunk behind the speaker.
- **One capture at a time.** If another app/extension is already
  capturing the tab, `tabCapture` fails with a plain error in the popup
  (“tab already captured” / “no audio”). Close the other capturer,
  reload the tab, and try again.
- **One tab at a time (this extension).** Tab Whisper captures a single
  tab at a time — starting capture in a second tab is refused
  ("Already capturing. Stop first."). To move to another tab, stop
  capture in the current tab first, then start in the other one.
  (One offscreen document, one tabCapture stream, one shared history.)
- **No audio = no transcript.** A muted tab, a BRB/away screen, or a
  tab with no audio track produces no chunks. Unmute the tab/video first.
- **Whisper quality depends on your model.** Small/fast local models
  mistranslate slang, names, and music-over-speech. Larger models are
  slower. If output is garbage on a clean YouTube test, the problem is
  the model/settings, not the extension.
- **Privacy:** see [TRUE closed-loop privacy](#true-closed-loop-privacy) above — audio chunks go to the Whisper URL you configured and nowhere else.

## Disclaimers

- **Recording consent is your responsibility.** Tab Whisper transcribes live speech from other people — streamers, cam models, meeting participants, anyone on the captured tab. In many places, recording or transcribing someone without their consent is illegal (some jurisdictions require all parties to consent), and most platforms prohibit it in their terms. Get consent where required, follow the platform's rules, and know your local law. If you use this on someone who hasn't agreed, that's on you, not on us.
- **Transcripts and translations are not guaranteed accurate.** Whisper mishears — music, overlapping voices, accents, mumbling, background noise — and the LLM can mistranslate idioms or invent wording that was never said. Treat every line as a best-effort guess. Don't rely on it for legal, medical, financial, or any other decision where being wrong costs something.
- **Privacy holds only while the loop stays closed.** The closed-loop promise above applies when both server URLs point at your own local or LAN servers. A cloud Whisper service hears your audio; a cloud LLM reads your transcript. Transcript history is stored locally in your browser — anyone with access to your browser profile can read it, so clear it (popup → Clear) if that matters.
- **As-is, no warranty.** Tab Whisper is open-source software provided as-is under the MIT license, with no warranty of any kind. Use it at your own risk.

## Troubleshooting (popup status line tells you the truth)

| Symptom | Likely cause / fix |
|---|---|
| `Whisper unreachable … connection refused` | Local Whisper / OpenWebUI isn't running, or host/port is wrong. Start it, check the URL. |
| `Whisper HTTP 404` | Wrong endpoint path. OpenWebUI needs `/api/v1/audio/transcriptions`; plain servers need `/v1/audio/transcriptions`. |
| `Whisper HTTP 401 / 403` | Server requires an API key. Paste it in the popup (OpenWebUI API key). |
| `tabCapture returned no stream` / `already captured` | Another extension/app is capturing, or the tab was just reloaded. Reload the tab, stop other capturers, retry. |
| `Tab has no audio track` | Tab isn't playing sound. Unmute the tab / start the video first. |
| Transcript appears but is empty / `[silence]` | Chunk was silence/music only. Normal on BRB screens; the extension skips tiny chunks automatically. |
| Overlay doesn't appear | The page blocks content-script injection (e.g. `chrome://` pages, some store pages). Capture still works — read the transcript in the popup. |

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest: `tabCapture`, `activeTab`, `storage`, `scripting`, `offscreen` permissions; host permissions for localhost / LAN Whisper hosts. |
| `background.js` | Service worker: state, start/stop, offscreen lifecycle, transcript history (max 200), overlay injection, tab-close/navigation cleanup. |
| `offscreen.html` / `offscreen.js` | Offscreen document: `tabCapture.capture()` + `MediaRecorder` chunking + POST to Whisper. This is where audio is actually captured — a service worker cannot do MediaRecorder. |
| `popup.html` / `popup.js` / `popup.css` | Popup: Start/Stop, Whisper settings (URL, key, model, language, task, chunk seconds, overlay toggle), live status, transcript history with Copy all / Clear. |
| `content.js` / `content.css` | On-page overlay: bottom bar with the latest 3 English lines + timestamps, Hide/Show and close buttons. |
| `icon16.png` / `icon48.png` / `icon128.png` | Extension icons. |
| `README.md` | This file. |

## What was deliberately NOT built

- No cloud transcription fallback, no API key for any third-party service.
- No stream-URL scraping (`.m3u8` / HLS) — tabCapture makes that unnecessary.
- No auto-start on page load, no background capture of tabs you didn't choose.
