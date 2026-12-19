# voxclip — local voice dictation for Linux

Spec v1.1 — 2026-12-19 (utalk → voxclip). Upstream: github.com/mgurzixo/voxclip
(public). License: GPL-3.0-or-later. Owner review by section/decision number.
No code before "go".

## 1. Problem

Gramx (Mint 22.2 Cinnamon, X11, Intel iGPU) has no practical local dictation. Goal: press a
global hotkey, speak, get punctuated French text into an editable popup that owns the
clipboard; paste anywhere with Ctrl+V. Fully local (FUTO philosophy): no cloud, no account,
no telemetry. Engine-independent by contract: whisper is engine #1, others will follow.

## 2. Non-goals

- No wake word, no streaming TTS, no translation (zontalk's job), no model answer.
- No automatic keystroke injection. Injection exists ONLY as an explicit action.
- No cloud fallback. Engine failure = visible error, never a silent engine swap.
- No Wayland promise. Works where GTK3 + PipeWire + xdotool work (X11 today).
- No cross-platform. This is a Linux desktop utility.

## 3. Architecture

One resident process (the app) + one resident engine subprocess + per-mic-session capture
subprocess. No HTTP, no ports. All inter-process wire formats are owned by voxclip.

    [Cinnamon F9 custom shortcut]
        -> `voxclip toggle` (client: writes 1 line to the app's unix socket)
    [app: GJS + GTK3, resident since login, popup window hidden/shown]
        - popup: Gtk.Window, movable/resizable, geometry persisted
        - capture: spawns `parec --format=s16le --rate=16000 --channels=1`
          per mic session (pw-cat on Mint 22 has no --raw; probe 2026-12-19)
        - VAD: energy-based, in-app JS on the PCM arrays (pure array math)
        - chunks -> 16 kHz mono s16 WAV files in a tmp dir
        - engine I/O: JSONL over the engine child's stdio
        - clipboard: Gtk.Clipboard (app is resident, so it owns the X clipboard)
        - inject: xdotool spawned on explicit action only
    [engine: resident child, contract below; #1 = Parakeet TDT 0.6B v3 int8
     via sherpa-onnx C API, C wrapper in src/engine-parakeet.c]

Why GJS: JavaScript (not Python), GTK3 already resident in the Cinnamon session
(~30-40 MB marginal RSS), zero download deadweight. No npm ecosystem — every helper
(WAV writer, VAD, socket client) is hand-rolled and owned.

## 4. Engine contract (THE boundary)

Engine = resident subprocess speaking newline-delimited JSON over stdio.
Implementable in any language; C for engine #1.

Handshake (engine -> app, once at spawn):
    {"event":"ready","contract":1,"engine":"parakeet-tdt-0.6b-v3-int8",
     "languages":["fr","en",... 25 European],"modes":["batch"],"model_load_s":1.5}

App checks contract version; mismatch = refuse to start, loud error banner.

Request (app -> engine):
    {"id":12,"type":"transcribe","wav":"/tmp/voxclip/chunk-000012.wav","language":"fr"}

Reply (engine -> app), exactly one per request id:
    {"id":12,"text":"Bonjour, c'est un test.","rtf":0.42}
    {"id":12,"error":"<reason>"}                      # NEVER silent

Optional, streaming-class engines only (batch engines never emit):
    {"event":"partial","id":12,"text":"…"}            # partial update for the live popup

Rules:
- Audio format pinned: 16 kHz, mono, s16, WAV file by absolute path. Path-based on
  purpose: chunks are replayable and debuggable; a bad recognition can be re-run
  against another engine.
- ids: app may have several requests in flight; engine may answer serially.
- Engine owns model load + warm residency; loads at spawn (app autostarts at login,
  so F9 never pays the model load).
- Engine registry: config lists engines {name, command}. Switch = setting change ->
  app kills child, spawns new engine. Restart IS the switch; no hot-swap.
- Failure policy (fail loudly, no fallback): engine crash or 30 s no-reply ->
  visible error in the popup, app restarts the engine, resubmits the in-flight chunk
  once; a second consecutive failure stays on screen until a human acts.
- The engine never sees: popup state, history, clipboard, VAD, anything but a WAV
  path and a language. The app never sees: model internals.

## 5. Popup

Vertical layout, top to bottom:
- button band: [mic toggle — THE ONLY button; owner KISS rule 2026-12-19:
  abort/copy/inject removed — WM close button closes, clipboard self-updates,
  Ctrl+V pastes natively in the editor, history rows keep click=inject + edit/copy]
- growing text: Gtk.TextView, editable — the correction buffer
- history: Gtk.ListBox below

Window: movable and resizable (native GTK), geometry saved on configure-event,
restored at startup. Content grows with text, scrolls past N lines.

States: `hidden` -> `listening` (mic on) -> `flushing` (mic stopped, whisper pending)
-> `editing` (mic off, text editable). Also `error` overlay (engine failure).

Events and actions:
- TOGGLE (hotkey): hidden -> listening (show popup, mic ON at open — deferred
  until engine ready if loading). Popup visible -> dismiss (second F9 closes;
  owner UX rule 2026-12-19). Mic control during display = the mic buttons.
  Toggle commands are debounced 1000 ms (owner: 350 ms was not enough; held
  F9 = key-repeat = several toggles: close-then-reopen flicker otherwise).
- ESC: close, same as the hotkey / close button (owner rule 2026-12-19: keep
  content). Abort was removed entirely (section 7).
- MIC_BUTTON: mic on/off while displayed (the only BUTTON control during display).
- BARE CTRL TAP (owner rule 2026-12-19): Ctrl pressed and released with NO other
  key during the hold = mic toggle. Ctrl+V/Ctrl+X do not toggle (the second key
  disarms the tap). The keyboard-only mic control — no mouse needed.
  Owner's hotkey lives in Cinnamon: Ctrl+Esc (recommended default, owner
  2026-12-19 "il vaut mieux Ctrl Esc que F9"; F9 collides with apps).
  OS-side config — "F9" in this spec means "the hotkey".
- HOTKEY GRAB (v0.3.0, owner: "on s'adresse à des fainéants — tout doit être
  prémâché" + "peut-on en créer une par défaut?"): the app itself grabs the
  key on X11 through bin/voxclip-hotkey (XGrabKey on the root window, all
  lock-mask variants, Ctrl+Esc default, config "hotkey", "" = disabled). The
  helper is a child (PR_SET_PDEATHSIG → dies with the app), writes "toggle"
  to the socket on each press (the app's toggle debounce absorbs double
  delivery if the desktop also reacts). Already-grabbed key → BadAccess →
  exit 3 → the popup's InfoBar names the fix. Wayland: no grab by design.
- FIRST-RUN MODEL DIALOG (v0.3.0): model missing at startup → non-blocking
  dialog "needs its speech model (one-time download)", Abort / Download with
  Download the DEFAULT button (owner: pre-chewed). Download runs
  bin/voxclip-model with live progress, then startEngine(); Abort or window
  close = quit (asks again next start).
- ABOUT: tiny ⓘ at the band's right edge, or `voxclip about` (client command).
  Gtk.AboutDialog: version, engine line, copyright © 2026 Michel Gouget, GPL-3.0,
  repo URL, mic logo, NO Credits button (owner rule — copyright line instead),
  plus a Documentation button opening doc/USAGE.md in an in-app read-only
  viewer (owner: "le luxe et l'opulence").
- KEY (see section 6): only when listening.
- FOCUS_OUT: see section 6.

## 6. Dictation flow — edge rules

Typed-key flush (mic on):
- STOPPING keys = anything that MODIFIES the buffer: printable characters,
  Backspace, DELETE (forward), and Ctrl+V / Ctrl+X (owner rule extended
  2026-12-19: a paste REPLACES a selection, so late engine replies must land
  BEFORE it). NB: keyval_to_unicode(KEY_Delete) = 0x7F — a control char that
  must never count as printable (it inserted a weird glyph before the fix).
- Modifiers, arrows, Ctrl+A/Ctrl+C pass through untouched (arrowing into
  position to fix a word must not kill the mic; a bare Shift must not).
- On a stopping key: consume the event, stop mic + cut capture (audio ends at
  keypress), await engine reply, insert utterance text at the cursor, THEN apply the
  key (printable: insert char; Backspace: delete before cursor). The block is paid
  once per dictation segment, bounded by one utterance (~0.5-1.5 s on CPU).
- Accepted tradeoff (zontalk model): no review gate on flush — a garbage recognition
  lands in the text and is corrected by hand. The popup editability IS the gate.
- Cursor moved by mouse mid-utterance is legal: text inserts at the cursor at flush
  time.

Chunking: silence timer in config (default 800 ms; 0 = OFF = zontalk single-utterance
mode — one utterance per mic session, text appears at flush). With VAD ON, ~silence-ms
below threshold ends an utterance; minimum chunk length guards against clicks.
Manual stop (mic button, stopping key, dismissal) is a forced utterance boundary.
A buffer with NO detected speech is never submitted (owner bug 2026-12-19:
silence-only chunks made Parakeet hallucinate filler — "yeah", "thank you").
Audio cut mid-word may clip the final word of a segment — physics, bounded, accepted.

LEFT CONTEXT (owner-sighted in the NeMo chunked-inference example, 2026-12-19;
their config: "left context: larger value improves quality without affecting
theoretical latency"): each chunk is sent to the engine PREPENDED with the
previous leftContextSec (default 6 s) of session audio, so the model transcribes
a coherent stretch instead of an isolated fragment. The engine reply carries
tokens + timestamps (contract v1 extension); the app keeps ONLY tokens past the
context zone (eps ≈ one word, so a word straddling a mid-word manual mic stop
survives whole). This decouples chunk length (latency) from accuracy — proven
on the owner's own audio: chunk alone = "" or "See?" (garbage), with context =
"pouvoir la déplacer." (correct). WYSIWYP-safe: better text lands live in the
editor; nothing mutates after close. Cost: each fragment decodes ~6 s of audio
(≈0.4-0.5 s on gramx). silenceMs can now go LOWER for faster streaming without
the accuracy penalty.

VISIBLE RE-DECODE (owner: "pourquoi pas redecoder quand on coupe le micro par
Ctrl?"): on a DELIBERATE mic stop (bare Ctrl tap or the button — never on the
typed-key flush, which would disrupt the correction being typed), the whole
session audio is re-transcribed in one pass and REPLACES the editor text while
the popup is open — the user sees the improvement, can still correct, then
closes (close transfers exactly what is seen). Measured on owner audio: the
full pass recovers words short chunks drop ("Si tu as un moyen" vs "Tu as un
moyen") and fixes sentence capitalization. Guards: silent skip when no chunk
was ever submitted (silence-only sessions hallucinate); user edits made while
the pass is in flight WIN (autoRedecode + editSinceRedecode); manual Ctrl+R
always available (with progress/result InfoBars). The post-close variant was
rejected — WYSIWYP.

PROGRESSIVE RE-DECODE (owner design 2026-12-19, after measuring "chunké = plein
d'erreurs, re-décodé = nickel"): the same full-context pass now fires at EVERY
VAD pause (from the 2nd chunk on), not only at deliberate stops — the editor
text visibly converges to the full-context version while dictating. The
chunks keep the streaming feel; the serial engine IS the "pile" the owner
described: speech chunks emitted while a pass computes queue behind it and
append after the replacement (correct order, no lost speech). Guards:
sessionEdited freezes ALL auto passes for the session (a correction must never
be stomped by the next pause); in-flight passes coalesce (one at a time —
the next pause covers the gap); sessions > REDECODE_AUTO_MAX_SEC (90 s) stop
auto passes (decode time would grow with session length and stall the stream —
left-context chunks keep quality, Ctrl+R remains for a manual full pass).

Focus-out dismissal:
- On FOCUS_OUT: deferred decision — re-check after 250 ms; if the popup is
  still the active window (frame interaction: title drag, resize corners, click
  in the band — all cause transient FocusOut/FocusIn churn), keep open; if focus
  truly left (click elsewhere), stop mic, flush pending audio, autosave, hide
  (hide, never destroy — geometry and scroll survive, no show latency).
- The mic NEVER survives hiding: recording with no visible UI is a trust violation.
- Cinnamon is expected to return focus to the previous window when the popup hides;
  the spec carries an acceptance test; if not, force with xdotool windowactivate.

Modal keyboard (owner rule 2026-12-19):
- On open: keyboard GRAB (XGrabKeyboard via Gdk.Device) — the popup receives ALL
  key events by server decree; no WM focus negotiation. Grab status checked,
  failure = loud InfoBar. Grab only AFTER the window is viewable+active
  (NOT_VIEWABLE otherwise).
- Mouse is NOT grabbed: owner's click-elsewhere-to-dismiss spec stays intact,
  and a hung process can never lock the pointer (crash releases the keyboard
  grab automatically — X server behavior).
- The editor (TextView) takes widget focus on open: keys must reach the
  correction buffer, not the mic button.

Clipboard:
- Delivery = user presses Ctrl+V in the target window. No synthetic keystrokes.
- NO live clipboard sync (owner rule 2026-12-19): while the popup is open the
  clipboard keeps its PRE-SESSION value — Ctrl+V inside the editor pastes the
  old content (composition!), other apps are not clobbered mid-session. The ONE
  transfer happens at CLOSE: popup text -> clipboard. Closing on empty content
  preserves the clipboard (no empty clobber).
- At popup OPEN, the current clipboard is snapshotted (text only) as an
  auto-fragment in the history — the record of what the close-transfer replaces.
- Late transcriptions arriving after close update the clipboard too (Ctrl+V
  right after F9 never misses the final sentence).
- X clipboard ownership: the resident app owns the clipboard after setting it.

## 7. Abort — REMOVED (owner KISS rule 2026-12-19)

No discard path. The WM close button / Esc / F9 all close-and-keep; a bad
fragment simply sits in the history (fragments are tiny; the cap trims).
Esc used to abort; abort used to be a button — both deleted with the band
simplification. The clipboard snapshot fragment remains in history for
[edit] + re-dictation composition.

## 8. History

- Storage: JSON, ~/.local/share/voxclip/history.json. Live fragment = top entry,
  updated by BOTH the mic path and manual edits, autosaved (debounced 300 ms).
  Dismissal and crash cost nothing — the fragment always exists on disk.
- Any non-abort close finalizes the fragment (immutable history entry).
- One popup session = one fragment; mic toggles append inside it (section 8 rule).
- Cap: 100 entries (zontalk number), oldest dropped.
- Row actions: click = INJECT at cursor (primary action, one-gesture rule; edges:
  terminal target -> paste mode, no previous window -> copy + visible note, inject
  closes the popup). Small trailing buttons [edit] (load into the live editor) and
  [copy] (fragment -> clipboard). Rows are unselectable (copyable doctrine).

## 9. Inject at cursor (explicit action)

Close popup -> focus returns to previous window -> `xdotool type` the fragment.
- Terminals: if the previous window's WM_CLASS is a terminal, inject by clipboard
  paste instead (bracketed paste protects) — or refuse loudly. NEVER type multiline
  text into a terminal (that executes lines).
- Non-text fragment: action disabled.
- xdotool absent: action present, click = loud error (fail at use, not at boot —
  the clipboard path stays fully functional without xdotool).

## 10. Settings

~/.config/voxclip/config.json: engine selection, model name/path, language (default
fr), VAD threshold/silence ms, history cap, hotkey hint. Hotkey itself = Cinnamon
custom shortcut (the OS panel IS the settings UI for the key; the spec documents the
bind). Every added/changed setting follows the zontalk settings-version + migrate
rule if a GUI appears later; v1 settings are file-only.

## 11. Build / install

- gjs (apt), parec (PipeWire pulseaudio-utils, stock), xdotool (apt).
- Engine #1: Parakeet TDT 0.6B v3 int8 (NVIDIA, CC-BY-4.0) via sherpa-onnx
  v2.0.4 (prebuilt shared lib + c-api.h, fetched by `make engine`) + voxclip's
  C wrapper src/engine-parakeet.c (~420 lines: JSONL loop, WAV reader,
  SherpaOnnx C API). `make model` downloads the model once (~488 MB).
- Model: ~/.local/share/voxclip/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
  (encoder 653 MB int8, decoder 12 MB, joiner 6 MB, tokens). Warm RSS ~1-2 GB,
  mmap-able. Measured on gramx (i7-1360P, 4 threads): model load 1.5 s,
  rtf 0.064 on a 4.5 s French sentence (~0.3 s decode).
- Autostart: .desktop launching the app at login; engine spawns and warms at login.

## 12. Acceptance card

- Geometry (position+size) survives hide/show, restart, reboot.
- Crash survival: kill -9 the app mid-dictation -> live fragment intact on disk.
- Engine kill -9 mid-request -> error visible, engine restarted, chunk resubmitted
  once, second failure stays on screen.
- Key-flush ordering: type during dictation -> text lands BEFORE the typed char, at
  the cursor position; arrows/modifiers never stop the mic.
- Focus-loss dismissal: mic stops, fragment saved, clipboard intact, paste works in
  the previously focused app.
- Abort: fragment gone, pre-session clipboard restored, focus returned.
- Inject: works in an editor; refuses/pastes in a terminal; loud error without
  xdotool.
- Latency budget measured and printed (per-run counters, doctrine rule 7):
  F9->mic ready, utterance end -> text in popup (target < 1.5 s for small-q5).
- Whisper contract test: a fixed WAV fixture transcribed against a pinned model ->
  known text (self-compatibility is verified, not remembered).

## 13. Decisions

SETTLED (owner, 2026-12-19):
1. LICENSE: GPL-3.0-or-later.
2. NAME: voxclip. Repo ~/dev/voxclip, public upstream github.com/mgurzixo/voxclip.
   All registries clean (.org free, npm free, apt free, no GitHub collision).
3. Clipboard snapshot: text only. Flow confirmed: [edit] the snapshot fragment +
   dictate (insertion at cursor) composes old clipboard text with new dictation.
4. History row click = inject at cursor ([edit]/[copy] as small trailing buttons).
5. VAD: config silence timer, default 800 ms, 0 = OFF (zontalk single-utterance mode).
6. Default geometry: ~420x360 px, centered first run.
7. ENGINE #1: Parakeet TDT 0.6B v3 int8 via sherpa-onnx ("go for parakeet",
   2026-12-19). Benchmark-grounded: French WER ~5% vs whisper-small 13-16%;
   transducer reads audio at real length (short-utterance latency regime),
   punctuation/capitalization built in, CC-BY-4.0. Whisper demoted to engine #2
   (accuracy cross-check), Qwen3-ASR engine #3 (vroum's 5950X class CPU).
   gramx GPU check: Iris Xe present (Vulkan ICD installed) but irrelevant —
   sherpa-onnx GPU = CUDA only; CPU int8 already 15x realtime.
8. Capture command: parec --format=s16le (pw-cat has no --raw on Mint 22;
   found by probe, spec fixed). Mic on gramx verified working (5.0 s capture,
   peak 0.38). vroum: NO mic (Dummy Output only) — full voxclip instance only
   makes sense there with a USB mic; driving vroum via x11vnc = voxclip stays
   on gramx, paste into the viewer.

IMPLEMENTED (v1, 2026-12-19): engine side complete and contract-tested
(make test: 6/6 — handshake, JFK French fixture exact match, silence → no
hallucination, missing file → loud error, rtf sane). App side written
(src/app.js resident GJS+GTK3, src/client.js hotkey client, Makefile, desktop
autostart), pending gjs install for live smoke test.

OPEN (owner):
9. Terminal inject: paste mode (implemented default — set clipboard + simulate
   Ctrl+V so inject is never more dangerous than the user's own paste; bracketed
   paste inserts into the readline buffer instead of executing lines) vs refuse
   loudly. Flip = one branch in inject().
