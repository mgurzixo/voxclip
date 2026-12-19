#!/usr/bin/env gjs
/*
 * voxclip — local voice dictation for Linux. Resident popup app.
 * Spec: doc/spec-voxclip.md. GPL-3.0-or-later.
 *
 * One resident process: GTK3 popup + engine child (JSONL contract §4) +
 * parec capture child per mic session. Global hotkey = Cinnamon shortcut
 * running `voxclip toggle`, which writes one line to the unix socket.
 */

imports.gi.versions.Gtk = '3.0';
const { Gtk, Gio, GLib, Gdk, GObject } = imports.gi;
const GLibUnix = imports.gi.GLibUnix;
const System = imports.system;

/* ---------------- constants (spec §5, §6, §13) ---------------- */

const APP_NAME = 'voxclip';
const CONTRACT_VERSION = 1;
const DEFAULT_GEOMETRY = { w: 420, h: 360 };
const AUTOSAVE_DEBOUNCE_MS = 300;
const CLIPBOARD_DEBOUNCE_MS = 300;
const GEOMETRY_DEBOUNCE_MS = 500;
const ENGINE_TIMEOUT_MS = 30000;
const TOGGLE_DEBOUNCE_MS = 1000; // owner: 350 ms was not enough; key-repeat + human double-tap
const HISTORY_CAP = 100;
const TERMINAL_WM_CLASSES = ['terminal', 'guake', 'terminator', 'konsole', 'alacritty', 'kitty', 'xterm', 'wezterm', 'tilix', 'xfce4-terminal'];

const HOME = GLib.get_home_dir();
const CONFIG_DIR = GLib.build_filenamev([HOME, '.config', APP_NAME]);
const CONFIG_FILE = GLib.build_filenamev([CONFIG_DIR, 'config.json']);
const DATA_DIR = GLib.build_filenamev([HOME, '.local', 'share', APP_NAME]);
const HISTORY_FILE = GLib.build_filenamev([DATA_DIR, 'history.json']);
const GEOMETRY_FILE = GLib.build_filenamev([CONFIG_DIR, 'window.json']);
const TMP_DIR = GLib.build_filenamev([DATA_DIR, 'tmp']);
const SOCK_PATH = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'voxclip.sock']);
const SCRIPT_DIR = GLib.path_get_dirname(new Error().fileName); // this file's dir, not cwd
const REPO_BIN = GLib.build_filenamev([SCRIPT_DIR, '..', 'bin']);
const DEFAULTS = {
  engine: {
    command: GLib.build_filenamev([REPO_BIN, 'voxclip-engine-parakeet']),
    modelDir: GLib.build_filenamev([DATA_DIR, 'models', 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8']),
    threads: 4,
  },
  language: 'fr',
  vad: { silenceMs: 350, minChunkMs: 250, rmsFactor: 3.0, minRms: 0.002, speechMinBlocks: 5 }, // speech needs 5 blocks (100 ms) sustained above threshold — noise spikes must not trigger chunks
  historyCap: HISTORY_CAP,
};

let config = null;

/* Read a JSON file. Returns null when the file does not exist (normal first-run
 * case). Corrupt JSON is NEVER swallowed: print + exit, because continuing would
 * risk overwriting user data (history) with defaults. */
function readJsonFile(path) {
  if (!GLib.file_test(path, GLib.FileTest.EXISTS)) return null;
  const [, raw] = GLib.file_get_contents(path);
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch (e) {
    printerr(`voxclip: ${path} is not valid JSON — fix or remove it (${e.message})\n`);
    System.exit(1);
  }
}

function loadConfig() {
  config = JSON.parse(JSON.stringify(DEFAULTS));
  const fileConfig = readJsonFile(CONFIG_FILE);
  if (fileConfig) deepMerge(config, fileConfig);
}

function deepMerge(target, src) {
  for (const k in src) {
    if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && target[k]) deepMerge(target[k], src[k]);
    else target[k] = src[k];
  }
}

/* ---------------- state ---------------- */

const S = {
  micOn: false,
  pendingMicStart: false,  // mic requested before engine ready
  flushing: false,
  history: [],            // newest first: {id, kind: 'dictation'|'snapshot', text, ts, done}
  liveFragId: null,
  snapshotText: null,     // clipboard text at popup open (restore on abort)
  prevWindowId: null,     // xdotool window id of the previously focused window
  prevWindowIsTerminal: false,
  keyQueue: [],           // stopping keys held during flush
  chunkSeq: 0,
  fragSeq: 0,
  reqSeq: 0,
  pending: new Map(),     // engine request id -> {fragId, wav, timer, retried}
  shuttingDown: false,
};

let window, micToggle, copyBtn, injectBtn, abortBtn, textView, textBuf, listBox, infoBar, infoLabel;
let engineProc = null, engineStdin = null, captureProc = null, captureStream = null;
let saveTimer = 0, clipTimer = 0, geomTimer = 0;
let lastToggleMs = 0;
let pcmBuffer = new Int16Array(0);       // current utterance samples
let pcmHadSpeech = false;                // VAD gate: silence-only buffers are never transcribed
let noiseFloor = 0.05;
let speakingBlocks = 0;                  // consecutive above-threshold 20 ms blocks
let silenceSince = 0, speechStartedAt = 0;
let captured = 0; // total ms captured in current mic session

/* ---------------- logging (fail loudly, never silent) ---------------- */

function fail(msg, err) {
  logError(new Error(`voxclip: ${msg}${err ? ' — ' + err.message : ''}`));
  showError(msg);
}

function showError(msg) {
  if (!window) return;
  infoLabel.text = msg;
  infoBar.show_all();
}

/* ---------------- WAV writing (contract §4: 16k mono s16) ---------------- */

function writeWav(path, samples) {
  const n = samples.length;
  const buf = new Uint8Array(44 + n * 2);
  const dv = new DataView(buf.buffer);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i); };
  wstr(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true); dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  wstr(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, samples[i], true);
  GLib.file_set_contents(path, buf);
}

/* ---------------- history (spec §8) ---------------- */

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, AUTOSAVE_DEBOUNCE_MS, () => {
    saveTimer = 0;
    persistHistory();
    return false;
  });
}

function persistHistory() {
  try {
    GLib.file_set_contents(HISTORY_FILE, JSON.stringify(S.history.slice(0, config.historyCap), null, 0));
  } catch (e) { fail('cannot write history', e); }
}

function loadHistory() {
  const arr = readJsonFile(HISTORY_FILE);
  if (arr !== null) {
    if (!Array.isArray(arr)) {
      printerr(`voxclip: ${HISTORY_FILE} must be a JSON array — fix or remove it\n`);
      System.exit(1);
    }
    S.history = arr;
  }
  if (S.history.length) {
    S.fragSeq = Math.max(...S.history.map(h => h.id || 0));
  }
}

function liveFrag() { return S.history.find(h => h.id === S.liveFragId) || null; }

function rebuildHistoryUI() {
  listBox.foreach(w => w.destroy());
  for (const entry of S.history.slice(0, config.historyCap)) {
    const row = new Gtk.ListBoxRow();
    const box = new Gtk.Box({ orientation: Gtk.Orientation.HORIZONTAL, spacing: 4, margin: 2 });
    const ev = new Gtk.EventBox();
    const label = new Gtk.Label({
      label: entry.kind === 'snapshot' ? '⎘ ' + entry.text : entry.text,
      xalign: 0, ellipsize: 3, margin_start: 4,
    });
    ev.add(label);
    const editBtn = new Gtk.Button({ label: '✎', relief: 2, tooltip_text: 'Load into the editor' });
    const copyBtn2 = new Gtk.Button({ label: '⧉', relief: 2, tooltip_text: 'Copy to clipboard' });
    editBtn.connect('clicked', () => loadEntryIntoEditor(entry));
    copyBtn2.connect('clicked', () => { setClipboard(entry.text); showError('Copied.'); });
    box.pack_start(ev, true, true, 0);
    box.pack_start(editBtn, false, false, 0);
    box.pack_start(copyBtn2, false, false, 0);
    ev.connect('button-press-event', () => { inject(entry.text); return true; });
    row.add(box);
    listBox.add(row);
  }
  listBox.show_all();
}

/* ---------------- clipboard (spec §6) ---------------- */

function getClipboard() {
  // Gdk.SELECTION_CLIPBOARD is not exposed in GJS — intern the atom directly
  return Gtk.Clipboard.get(Gdk.Atom.intern('CLIPBOARD', false));
}

function setClipboard(text) {
  getClipboard().set_text(text, -1);
}

function scheduleClipboard() {
  if (clipTimer) return;
  clipTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLIPBOARD_DEBOUNCE_MS, () => {
    clipTimer = 0;
    syncClipboardFromBuffer();
    return false;
  });
}

function syncClipboardFromBuffer() {
  const f = liveFrag();
  if (f) setClipboard(f.text);
}

/* ---------------- popup (spec §5) ---------------- */

function buildUI() {
  window = new Gtk.Window({ title: APP_NAME });
  window.set_skip_taskbar_hint(true);
  window.set_keep_above(true);
  window.set_default_size(DEFAULT_GEOMETRY.w, DEFAULT_GEOMETRY.h);

  const vbox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4, margin: 6, border_width: 4 });
  window.add(vbox);

  infoBar = new Gtk.InfoBar({ no_show_all: true, message_type: 2, spacing: 4 });
  infoLabel = new Gtk.Label({ xalign: 0 });
  infoBar.get_content_area().pack_start(infoLabel, true, true, 0);
  infoBar.connect('response', () => infoBar.hide());
  vbox.pack_start(infoBar, false, false, 0);

  const band = new Gtk.Box({ orientation: Gtk.Orientation.HORIZONTAL, spacing: 4 });
  micToggle = new Gtk.ToggleButton({ label: '● mic' });
  copyBtn = new Gtk.Button({ label: '⧉ copy' });
  injectBtn = new Gtk.Button({ label: '⤓ inject' });
  abortBtn = new Gtk.Button({ label: '✕ abort' });
  band.pack_start(micToggle, false, false, 0);
  band.pack_start(copyBtn, false, false, 0);
  band.pack_start(injectBtn, false, false, 0);
  band.pack_start(abortBtn, false, false, 0);
  vbox.pack_start(band, false, false, 0);

  textBuf = new Gtk.TextBuffer();
  textView = new Gtk.TextView({ buffer: textBuf, wrap_mode: 2, margin: 4 });
  const sw = new Gtk.ScrolledWindow({ margin: 2 });
  sw.set_policy(1, 1);
  sw.add(textView);
  vbox.pack_start(sw, true, true, 0);

  listBox = new Gtk.ListBox({ selection_mode: 0, margin: 2 });
  const sw2 = new Gtk.ScrolledWindow({ margin: 2 });
  sw2.set_policy(1, 1);
  sw2.add(listBox);
  vbox.pack_start(sw2, false, false, 0);

  micToggle.connect('toggled', () => onMicToggled(micToggle.active));
  copyBtn.connect('clicked', () => { const f = liveFrag(); if (f) { setClipboard(f.text); showError('Copied.'); } });
  injectBtn.connect('clicked', () => { const f = liveFrag(); if (f) inject(f.text); });
  abortBtn.connect('clicked', () => abortSession());

  textBuf.connect('changed', () => {
    const f = liveFrag();
    if (f) f.text = textBuf.text;
    scheduleSave();
    scheduleClipboard();
  });

  textView.connect('key-press-event', (w, ev) => onKeyPress(ev));
  window.connect('key-press-event', (w, ev) => {
    const [, keyval] = ev.get_keyval();
    if (keyval === Gdk.KEY_Escape) { dismiss(); return true; } // Esc = close, same as F9 (owner rule)
    return false;
  });
  let focusOutTimer = 0;
  window.connect('focus-out-event', () => {
    // Deferred decision: frame interactions (title drag, resize corners) cause a
    // transient FocusOut/FocusIn pair — closing on the first FocusOut made the
    // window vanish on any title-bar contact. Re-check after 250 ms: if focus
    // came back, keep open; if it truly left (click elsewhere), dismiss.
    if (focusOutTimer) return false;
    focusOutTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
      focusOutTimer = 0;
      if (!window.get_visible()) return false;
      const found = runXdo(['search', '--name', '^voxclip$']);
      const xid = found ? found.trim().split('\n')[0] : '';
      const active = runXdo(['getactivewindow']);
      if (xid && active && active.trim() === xid) return false; // focus came back
      dismiss();
      return false;
    });
    return false;
  });
  window.connect('configure-event', () => { scheduleGeomSave(); return false; });
  window.connect('delete-event', () => { dismiss(); return true; }); // hide, never destroy (spec §6)

  applyGeometry();
  rebuildHistoryUI();
  window.show_all();
  infoBar.hide();
  window.hide(); // resident: start hidden
}

function applyGeometry() {
  const g = readJsonFile(GEOMETRY_FILE);
  if (g && Number.isFinite(g.x) && Number.isFinite(g.y) && Number.isFinite(g.w) && Number.isFinite(g.h)) {
    window.resize(g.w, g.h);
    window.move(g.x, g.y);
    return;
  }
  window.set_position(Gtk.WindowPosition.CENTER);
}

function scheduleGeomSave() {
  if (geomTimer) return;
  geomTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GEOMETRY_DEBOUNCE_MS, () => {
    geomTimer = 0;
    const [x, y] = window.get_position();
    const [w, h] = window.get_size();
    try { GLib.file_set_contents(GEOMETRY_FILE, JSON.stringify({ x, y, w, h })); }
    catch (e) { fail('cannot save window geometry', e); }
    return false;
  });
}

/* ---------------- session (show/hide, snapshot, abort) ---------------- */

function showPopup() {
  // capture previous window BEFORE we take focus
  const out = runXdo(['getactivewindow']);
  if (out !== null) {
    S.prevWindowId = out.trim();
    S.prevWindowIsTerminal = false;
    if (S.prevWindowId && S.prevWindowId !== '0x0') {
      const cls = runXdo(['getwindowclassname', S.prevWindowId]);
      if (cls !== null) S.prevWindowIsTerminal = TERMINAL_WM_CLASSES.some(t => cls.toLowerCase().includes(t));
    }
  }

  S.fragSeq += 1;
  S.liveFragId = S.fragSeq;
  const frag = { id: S.liveFragId, kind: 'dictation', text: '', ts: Date.now(), done: false };
  S.history.unshift(frag);
  if (S.history.length > config.historyCap) S.history.length = config.historyCap;

  // clipboard snapshot (text only, spec §6 + decision 2)
  const snap = getClipboard().wait_for_text();
  S.snapshotText = (typeof snap === 'string' && snap.length) ? snap : null;
  if (S.snapshotText !== null) {
    S.fragSeq += 1;
    S.history.splice(1, 0, { id: S.fragSeq, kind: 'snapshot', text: S.snapshotText, ts: Date.now(), done: true });
    if (S.history.length > config.historyCap) S.history.length = config.historyCap;
  }

  textBuf.set_text('', -1);
  rebuildHistoryUI();
  window.present();
  textView.grab_focus(); // keys must reach the editor, not the mic button
  focusPopup(6);
  requestMicStart();
}

/* Modal keyboard (owner rule 2026-12-19): while the popup is open it receives
 * ALL key events by X server decree — no focus negotiation with the WM.
 * Crash-safe: the X server releases the grab if this process dies. Mouse is
 * NOT grabbed (owner's click-elsewhere-to-dismiss spec stays intact). */
let kbdDevice = null;

function grabKeyboard() {
  try {
    const seat = Gdk.Display.get_default().get_default_seat();
    kbdDevice = seat.get_keyboard();
    const ret = kbdDevice.grab(window.get_window(), Gdk.GrabOwnership.APPLICATION, false,
      Gdk.EventMask.KEY_PRESS_MASK | Gdk.EventMask.KEY_RELEASE_MASK, null, 0);
    if (ret !== Gdk.GrabStatus.SUCCESS) {
      showError('Keyboard grab failed (status ' + ret + ') — typing may go elsewhere.');
      kbdDevice = null;
    }
  } catch (e) {
    fail('keyboard grab', e);
    kbdDevice = null;
  }
}

function ungrabKeyboard() {
  if (kbdDevice) {
    try { kbdDevice.ungrab(0); }
    catch (e) { fail('keyboard ungrab', e); }
    kbdDevice = null;
  }
}

/* Make the popup the ACTIVE window, verified — Cinnamon's focus-stealing
 * prevention denies a background daemon's present(), and an un-focused popup
 * sends typed keys and Esc into the PREVIOUS window. The window maps
 * asynchronously, so search+activate is retried until getactivewindow agrees.
 * Loud failure: the user must click the popup once. */
function focusPopup(tries) {
  const found = runXdo(['search', '--name', '^voxclip$']);
  const xid = found ? found.trim().split('\n')[0] : '';
  if (xid) {
    runXdo(['windowactivate', xid]);        // polite WM path (no --sync: a denied
                                            // request must never block the main loop)
    runXdo(['windowfocus', '--sync', xid]); // X server path: works even if the WM denies
    runXdo(['windowraise', xid]);
    const active = runXdo(['getactivewindow']);
    if (active && active.trim() === xid) { grabKeyboard(); textView.grab_focus(); return; } // focused + viewable
  }
  if (tries > 0) {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => { focusPopup(tries - 1); return false; });
  } else {
    showError('Could not take keyboard focus — click the popup once.');
  }
}

/* Mic must be ON whenever the popup opens (owner rule). If the engine is
 * still loading, remember the request and start on the ready handshake. */
function requestMicStart() {
  if (engineReady) { startMic(); return; }
  S.pendingMicStart = true;
  showError('Engine loading — mic starts when ready.');
}

function dismiss() {
  S.pendingMicStart = false;
  if (!window.get_visible()) return;
  ungrabKeyboard();
  if (S.micOn) stopMic(true); // flush tail
  const f = liveFrag();
  if (f) {
    f.text = textBuf.text;
    f.done = true;
    setClipboard(f.text);
  }
  persistHistory();
  window.hide();
}

function abortSession() {
  if (S.micOn) stopMic(false); // discard tail
  ungrabKeyboard();
  // drop pending replies for this fragment
  for (const [id, r] of S.pending) {
    if (r.fragId === S.liveFragId) { GLib.source_remove(r.timer); S.pending.delete(id); }
  }
  // actively delete the live fragment (autosave would resurrect it)
  S.history = S.history.filter(h => h.id !== S.liveFragId);
  // also remove the snapshot entry created this session (restore clipboard instead)
  S.history = S.history.filter(h => !(h.kind === 'snapshot' && !h.done && h.text === S.snapshotText));
  S.history = S.history.filter(h => !(h.kind === 'snapshot' && h.done && h.ts > Date.now() - 60000 && h.text === S.snapshotText && S.snapshotText !== null));
  if (S.snapshotText !== null) setClipboard(S.snapshotText);
  rebuildHistoryUI();
  persistHistory();
  S.liveFragId = null;
  S.snapshotText = null;
  window.hide();
}

function loadEntryIntoEditor(entry) {
  S.liveFragId = entry.id;
  textBuf.set_text(entry.text, -1);
  window.present();
}

/* ---------------- mic + capture (spec §6) ---------------- */

function onMicToggled(active) {
  if (active) startMic();
  else stopMic(true);
}

function startMic() {
  if (S.micOn) return;
  if (!engineReady) { showError('Engine not ready.'); micToggle.active = false; return; }
  S.micOn = true;
  micToggle.active = true; // sync UI (F9-open path bypasses the button); the
  // toggled handler re-enters startMic, stopped by the micOn guard
  S.flushing = false;
  pcmBuffer = new Int16Array(0);
  pcmHadSpeech = false;
  noiseFloor = 0.05;
  silenceSince = 0;
  speechStartedAt = 0;
  captured = 0;
  const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.STDOUT_PIPE });
  try {
    captureProc = launcher.spawnv(['parec', '--format=s16le', '--rate=16000', '--channels=1']);
  } catch (e) { fail('cannot start parec (is PulseAudio/PipeWire running?)', e); S.micOn = false; micToggle.active = false; return; }
  captureStream = captureProc.get_stdout_pipe();
  readCaptureChunk();
}

function stopMic(flushTail) {
  if (!S.micOn) return;
  S.micOn = false;
  micToggle.active = false;
  const proc = captureProc;
  captureProc = null;
  if (proc) proc.force_exit();
  if (flushTail && pcmBuffer.length >= config.vad.minChunkMs * 16) emitChunk();
  S.flushing = S.pending.size > 0;
  if (flushTail && S.pending.size === 0) drainKeyQueue();
}

function readCaptureChunk() {
  if (!captureProc) return;
  captureStream.read_bytes_async(2048, GLib.PRIORITY_DEFAULT, null, (src, res) => {
    let bytes;
    try { bytes = src.read_bytes_finish(res); }
    catch (e) { if (S.micOn) fail('capture read failed', e); return; }
    if (!bytes || bytes.get_size() === 0) { if (S.micOn) fail('capture stream ended'); return; }
    const data = bytes.get_data();
    const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const s16 = new Int16Array(ab);
    processPcm(s16);
    if (S.micOn) readCaptureChunk();
  });
}

function processPcm(s16) {
  const blockMs = 20;
  const block = 16000 / 1000 * blockMs; // 320 samples
  for (let i = 0; i + block <= s16.length; i += block) {
    let sum = 0;
    for (let j = i; j < i + block; j++) { const v = s16[j] / 32768; sum += v * v; }
    const rms = Math.sqrt(sum / block);
    captured += blockMs;
    if (rms < noiseFloor) noiseFloor = noiseFloor * 0.999 + rms * 0.001;
    const thresh = Math.max(noiseFloor * config.vad.rmsFactor, config.vad.minRms);
    const speaking = rms > thresh;
    const now = captured;
    if (speaking) {
      speakingBlocks += 1;
      if (speakingBlocks >= config.vad.speechMinBlocks) { // sustained, not a spike
        if (!speechStartedAt) speechStartedAt = now;
        silenceSince = 0;
        pcmHadSpeech = true;
      }
    } else {
      speakingBlocks = 0;
      if (!silenceSince) silenceSince = now;
    }
    // accumulate samples; before speech starts keep only a 300 ms pre-roll
    const cur = pcmBuffer;
    const merged = new Int16Array(cur.length + block);
    merged.set(cur, 0);
    merged.set(s16.subarray(i, i + block), cur.length);
    pcmBuffer = (!speechStartedAt && !speaking && merged.length > 4800)
      ? merged.slice(merged.length - 4800)
      : merged;
    // silence split
    if (config.vad.silenceMs > 0 && speechStartedAt && silenceSince && now - silenceSince >= config.vad.silenceMs) {
      emitChunk();
    }
  }
}

function emitChunk() {
  // VAD gate: a buffer with no detected speech is dropped, never transcribed —
  // silence-only chunks make Parakeet hallucinate filler ("yeah", "thank you").
  if (!pcmHadSpeech) {
    pcmBuffer = new Int16Array(0);
    speechStartedAt = 0;
    silenceSince = 0;
    return;
  }
  if (pcmBuffer.length < config.vad.minChunkMs * 16) { pcmBuffer = new Int16Array(0); speechStartedAt = 0; silenceSince = 0; pcmHadSpeech = false; return; }
  S.chunkSeq += 1;
  const name = `chunk-${String(S.chunkSeq).padStart(6, '0')}.wav`;
  const path = GLib.build_filenamev([TMP_DIR, name]);
  writeWav(path, pcmBuffer);
  log(`voxclip: chunk ${S.chunkSeq} ${Math.round(pcmBuffer.length / 16)} ms`);
  pcmBuffer = new Int16Array(0);
  pcmHadSpeech = false;
  speechStartedAt = 0;
  silenceSince = 0;
  submitTranscribe(path);
}

function submitTranscribe(path) {
  S.reqSeq += 1;
  const id = S.reqSeq;
  const req = { id, type: 'transcribe', wav: path, language: config.language };
  const line = JSON.stringify(req) + '\n';
  const f = liveFrag();
  const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ENGINE_TIMEOUT_MS, () => {
    onError(`engine gave no reply for chunk ${id} within ${ENGINE_TIMEOUT_MS / 1000}s`);
    S.pending.delete(id);
    restartEngine();
    return false;
  });
  S.pending.set(id, { fragId: f ? f.id : null, wav: path, timer, retried: false });
  engineStdin.write_all(new TextEncoder().encode(line), null);
}

function drainKeyQueue() {
  if (S.pending.size > 0 || S.micOn) return;
  S.flushing = false;
  while (S.keyQueue.length) {
    const k = S.keyQueue.shift();
    applyStoppingKey(k.keyval, k.state);
  }
}

function onKeyPress(ev) {
  const [, keyval] = ev.get_keyval();
  const [, state] = ev.get_state();
  if (keyval === Gdk.KEY_Escape) { dismiss(); return true; } // Esc = close, even from inside the editor
  const ch = Gdk.keyval_to_unicode(keyval);
  const stopping = keyval === Gdk.KEY_Backspace || (ch !== 0 && ch >= 32 && !(state & Gdk.ModifierType.CONTROL_MASK));
  if (!S.micOn) {
    if (stopping && S.flushing) { S.keyQueue.push({ keyval, state }); return true; }
    return false;
  }
  if (!stopping) return false; // arrows/modifiers pass through
  // stopping key: consume, stop mic + flush, THEN apply (spec §6)
  S.keyQueue.push({ keyval, state });
  stopMic(true);
  return true;
}

function applyStoppingKey(keyval, state) {
  const ch = Gdk.keyval_to_unicode(keyval);
  if (keyval === Gdk.KEY_Backspace) {
    const sel = textBuf.get_selection_bounds();
    if (sel[0]) textBuf.delete(sel[0], sel[1]);
    else {
      const iter = textBuf.get_iter_at_mark(textBuf.get_insert());
      if (iter.get_offset() > 0) {
        const prev = textBuf.get_iter_at_offset(iter.get_offset() - 1);
        textBuf.delete(prev, iter);
      }
    }
  } else if (ch !== 0 && ch >= 32) {
    textBuf.insert_at_cursor(String.fromCodePoint(ch), -1);
  }
}

/* ---------------- engine (spec §4) ---------------- */

let engineReady = false;

function startEngine() {
  if (S.shuttingDown) return;
  engineReady = false;
  const cmd = config.engine.command;
  const args = ['--model-dir', config.engine.modelDir, '--threads', String(config.engine.threads)];
  if (!GLib.file_test(cmd, GLib.FileTest.EXISTS)) { fail(`engine not found: ${cmd}`); return; }
  const launcher = new Gio.SubprocessLauncher({
    flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
  });
  try {
    engineProc = launcher.spawnv([cmd, ...args]);
  } catch (e) { fail('cannot spawn engine', e); return; }
  engineStdin = engineProc.get_stdin_pipe();
  engineProc.get_stderr_pipe().read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, (src, res) => {
    try {
      const b = src.read_bytes_finish(res);
      if (b && b.get_size() > 0) { logError(new Error('[engine stderr] ' + new TextDecoder().decode(b.get_data()))); src.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, this); }
    } catch (e) { /* engine exit closes pipe */ }
  });
  const dstream = Gio.DataInputStream.new(engineProc.get_stdout_pipe());
  readEngineLine(dstream);
  engineProc.wait_async(null, (p, res) => {
    let ok = false;
    try { ok = p.wait_check_finish(res); } catch (e) { ok = false; }
    if (!S.shuttingDown) {
      showError('Engine exited unexpectedly. Restarting.');
      restartEngine();
    }
  });
}

function readEngineLine(dstream) {
  dstream.read_line_async(GLib.PRIORITY_DEFAULT, null, (src, res) => {
    let line;
    try { line = src.read_line_finish(res); }
    catch (e) { return; }
    if (line === null || (Array.isArray(line) && !line[0])) { if (!S.shuttingDown) showError('Engine closed its output.'); return; }
    const text = Array.isArray(line) ? new TextDecoder().decode(line[0]) : String(line);
    if (text.trim()) onEngineLine(text.trim());
    readEngineLine(dstream);
  });
}

function onEngineLine(text) {
  let msg;
  try { msg = JSON.parse(text); }
  catch (e) { fail('engine sent invalid JSON: ' + text.slice(0, 120), e); return; }
  if (msg.event === 'ready') {
    if (msg.contract !== CONTRACT_VERSION) {
      fail(`engine contract version ${msg.contract} != app ${CONTRACT_VERSION}`);
      return;
    }
    engineReady = true;
    showError(`Engine ready: ${msg.engine} (load ${msg.model_load_s || '?'}s)`);
    if (S.pendingMicStart && window.get_visible()) {
      S.pendingMicStart = false;
      startMic();
    }
    resubmitAfterRestart();
    return;
  }
  if (msg.id !== undefined) {
    const r = S.pending.get(msg.id);
    if (r) {
      if (r.timer) GLib.source_remove(r.timer);
      S.pending.delete(msg.id);
      if (msg.error) { showError('Engine error: ' + msg.error); drainKeyQueue(); return; }
      insertUtterance(r.fragId, msg.text || '');
    }
  }
}

function insertUtterance(fragId, text) {
  const f = S.history.find(h => h.id === fragId);
  if (!f) return; // aborted: drop late replies
  if (S.liveFragId === fragId && window.get_visible()) {
    const cur = textBuf.text;
    const needsSpace = cur.length && !/\s$/.test(cur) && text.length && !/^\s/.test(text);
    textBuf.insert_at_cursor((needsSpace ? ' ' : '') + text, -1);
  } else {
    const needsSpace = f.text.length && !/\s$/.test(f.text) && text.length;
    f.text += (needsSpace ? ' ' : '') + text;
    // popup already hidden: this is the tail of a dismissed session — the
    // clipboard MUST follow, or an immediate Ctrl+V misses the last sentence
    setClipboard(f.text);
    rebuildHistoryUI();
    scheduleSave();
  }
  drainKeyQueue();
}

function resubmitAfterRestart() {
  let n = 0;
  for (const [id, r] of [...S.pending]) {
    if (r.timer) GLib.source_remove(r.timer);
    S.pending.delete(id);
    if (!r.retried) { r.retried = true; resubmitQueue.push(r); n++; }
  }
  for (const r of resubmitQueue) { submitTranscribe(r.wav); }
  resubmitQueue = [];
  if (n) showError(`Engine restarted; resubmitted ${n} chunk(s).`);
}

let resubmitQueue = [];

function restartEngine() {
  if (engineProc) { try { engineProc.force_exit(); } catch (e) {} engineProc = null; }
  startEngine();
}

/* ---------------- inject (spec §9, paste mode in terminals) ---------------- */

function inject(text) {
  if (!text || !text.length) return;
  dismiss();
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
    if (S.prevWindowIsTerminal) {
      setClipboard(text);
      runXdo(['key', '--clearmodifiers', 'ctrl+v']);
    } else if (S.prevWindowId && S.prevWindowId !== '0x0') {
      // --delay 10: xdotool's unicode keysym remap silently drops chars (é…) at delay 0
      runXdo(['type', '--clearmodifiers', '--delay', '10', text]);
    } else {
      setClipboard(text);
      showError('No target window — copied to clipboard instead.');
    }
    return false;
  });
}

function runXdo(args) {
  // Synchronous on purpose: xdotool round-trips are milliseconds and the
  // popup show path needs the answer immediately. Returns stdout or null
  // (failure is loud via fail()).
  try {
    const proc = Gio.Subprocess.new(['xdotool', ...args],
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    const [ok, out, err] = proc.communicate_utf8(null, null);
    if (!ok) throw new Error((err || '').trim() || 'non-zero exit');
    return out || '';
  } catch (e) {
    fail('xdotool ' + args.join(' ') + ': ' + e.message);
    return null;
  }
}

/* ---------------- socket server (hotkey client) ---------------- */

function startSocketServer() {
  try { Gio.File.new_for_path(SOCK_PATH).delete(null); } catch (e) {}
  const svc = new Gio.SocketService();
  try {
    svc.add_address(Gio.UnixSocketAddress.new(SOCK_PATH), Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
  } catch (e) { fail('cannot listen on ' + SOCK_PATH, e); }
  svc.connect('incoming', (service, conn) => {
    conn.get_input_stream().read_bytes_async(256, GLib.PRIORITY_DEFAULT, null, (src, res) => {
      let b;
      try { b = src.read_bytes_finish(res); } catch (e) { return; }
      const cmd = b && b.get_size() ? new TextDecoder().decode(b.get_data()).trim() : '';
      handleClientCmd(cmd);
      try { conn.close(); } catch (e) {}
    });
    return true;
  });
}

function handleClientCmd(cmd) {
  if (cmd === 'toggle') {
    const now = Date.now();
    if (now - lastToggleMs < TOGGLE_DEBOUNCE_MS) return; // key-repeat: held F9 = several toggles
    lastToggleMs = now;
    if (window.get_visible()) {
      dismiss(); // second F9 closes (owner UX rule: F9 toggles the popup)
    } else {
      showPopup();
    }
  } else if (cmd === 'show') {
    if (!window.get_visible()) showPopup();
  } else if (cmd === 'hide') {
    dismiss();
  }
  else showError('Unknown client command: ' + cmd);
}

/* ---------------- lifecycle ---------------- */

function ensureDirs() {
  GLib.mkdir_with_parents(CONFIG_DIR, 0o700);
  GLib.mkdir_with_parents(DATA_DIR, 0o700);
  GLib.mkdir_with_parents(TMP_DIR, 0o700);
}

function shutdown() {
  S.shuttingDown = true;
  dismiss();
  ungrabKeyboard();
  if (engineProc) { try { engineProc.force_exit(); } catch (e) {} }
  if (captureProc) { try { captureProc.force_exit(); } catch (e) {} }
  try { Gio.File.new_for_path(SOCK_PATH).delete(null); } catch (e) {}
  Gtk.main_quit();
}

Gtk.init(null);
ensureDirs();
loadConfig();
loadHistory();
buildUI();
startEngine();
startSocketServer();
GLibUnix.signal_add_full(GLib.PRIORITY_DEFAULT, 15, () => { shutdown(); return false; });
log('voxclip resident started (socket ' + SOCK_PATH + ')');
Gtk.main();
