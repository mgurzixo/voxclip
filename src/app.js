#!/usr/bin/env gjs
/*
 * voxclip — local voice dictation for Linux. Resident popup app.
 * Spec: doc/spec-voxclip.md. GPL-3.0-or-later.
 *
 * ONE resident process: GTK3 popup + engine child (JSONL contract §4) +
 * parec capture child per mic session. Global hotkey = Cinnamon shortcut
 * running `voxclip toggle`, which writes one line to the unix socket.
 * Pure logic (VAD reducer, token filter, WAV encoder) lives in src/lib/core.js,
 * shared with node --test (test/core.test.mjs).
 *
 * ── TABLE OF CONTENTS ────────────────────────────────────────────────────
 *   constants & config      APP_*, DEFAULTS, readJsonFile, loadConfig
 *   state                   S (session flags), module lets (audio, widgets)
 *   logging                 fail, showError
 *   WAV writing             writeWav (bytes from core.js)
 *   history                 scheduleSave, persistHistory, loadHistory, rebuildHistoryUI
 *   clipboard               getClipboard, setClipboard
 *   popup UI                buildUI, applyGeometry, scheduleGeomSave, showPopup,
 *                           focusPopup, requestMicStart, dismiss, loadEntryIntoEditor
 *   mic & capture           onMicToggled, setMicVisual, startMic, stopMic,
 *                           readCaptureChunk, processPcm (VAD from core.js), emitChunk
 *   startup                 showModelDialog (model missing → Abort/Download),
 *                           startHotkey (X11 grab child bin/voxclip-hotkey)
 *   re-decode & requests    redecodeSession, submitTranscribe, drainKeyQueue
 *   keyboard                onKeyPress, applyStoppingKey
 *   engine                  startEngine, readEngineLine, onEngineLine,
 *                           insertUtterance, resubmitAfterRestart, restartEngine
 *   inject & xdotool        inject, runXdo, pointerOverPopupFrame, runCmd
 *   socket & commands       startSocketServer, handleClientCmd
 *   about & docs            showAbout, showDoc
 *   lifecycle               ensureDirs, shutdown, main
 * ─────────────────────────────────────────────────────────────────────────
 */

import { vadStep, freshVadState, epsFor, tokenFilter, wavBytes } from './lib/core.js';

imports.gi.versions.Gtk = '3.0';
const { Gtk, Gio, GLib, Gdk } = imports.gi;
const GdkPixbuf = imports.gi.GdkPixbuf;
const GLibUnix = imports.gi.GLibUnix;
const System = imports.system;

/* ---------------- constants (spec §5, §6, §13) ---------------- */

const APP_NAME = 'voxclip';
const APP_VERSION = '0.3.3'; // single source of truth — the Makefile extracts it for the .deb
const APP_WEBSITE = 'https://github.com/mgurzixo/voxclip';
const CONTRACT_VERSION = 1;
const DEFAULT_GEOMETRY = { w: 420, h: 360 };
const DEFAULT_PANED_POS = 140; // initial editor height above the draggable divider
const AUTOSAVE_DEBOUNCE_MS = 300;
const GEOMETRY_DEBOUNCE_MS = 500;
const ENGINE_TIMEOUT_MS = 30000;
const TOGGLE_DEBOUNCE_MS = 1000; // owner: 350 ms was not enough; key-repeat + human double-tap
const REDECODE_AUTO_MAX_SEC = 90; // progressive re-decode cap: beyond this, decode time would stall the stream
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
// ESM (gjs -m) gives fileName as a file:// URL; classic mode gives a path.
const SCRIPT_FILE = new Error().fileName;
const SCRIPT_PATH = SCRIPT_FILE.startsWith('file://') ? GLib.filename_from_uri(SCRIPT_FILE)[0] : SCRIPT_FILE;
const SCRIPT_DIR = GLib.path_get_dirname(SCRIPT_PATH);
const REPO_BIN = GLib.build_filenamev([SCRIPT_DIR, '..', 'bin']);
const DEFAULTS = {
  engine: {
    command: GLib.build_filenamev([REPO_BIN, 'voxclip-engine-parakeet']),
    modelDir: GLib.build_filenamev([DATA_DIR, 'models', 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8']),
    threads: 4,
  },
  language: 'fr',
  vad: { silenceMs: 350, minChunkMs: 250, rmsFactor: 4.0, minRms: 0.002, speechMinBlocks: 10, leftContextSec: 6.0 }, // leftContextSec: audio sent BEFORE each chunk (NeMo buffered-inference technique) — decouples latency from accuracy; tokens before the context zone are dropped via timestamps
  hotkey: 'Ctrl+Escape', // grabbed on X11 by bin/voxclip-hotkey (WM-independent); "" = no grab, bind 'voxclip toggle' yourself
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
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue; // config.json must never touch the prototype chain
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
  sessionChunks: 0,       // chunks actually submitted this popup session
  gen: 0,                 // session generation — clear bumps it, stale replies are dropped
  sessionEdited: false,   // user corrected this session — auto re-decodes stop (corrections are gold)
  redecodeInFlight: 0,    // request id of the in-flight auto re-decode (coalesce)
  editSinceRedecode: false, // user typed during an in-flight auto re-decode → keep edits
  internalToggle: false,  // programmatic micToggle.active change — not a user stop
  chunkSeq: 0,
  fragSeq: 0,
  reqSeq: 0,
  pending: new Map(),     // engine request id -> {fragId, wav, timer, retried}
  shuttingDown: false,
};

let window, micToggle, micImages, textView, textBuf, listBox, infoBar, infoLabel, paned;
let engineProc = null, engineStdin = null, captureProc = null, captureStream = null;
let hotkeyProc = null;    // bin/voxclip-hotkey child (X11 grab)
let modelDialog = null;   // startup "download the model?" dialog (non-blocking)
let saveTimer = 0, geomTimer = 0;
let lastToggleMs = 0;
let pcmBuffer = new Int16Array(0);       // current utterance samples
let sessionBlocks = [];                  // rolling audio history for the left context
let chunkStartIdx = 0;                   // sessionBlocks index where the current chunk begins
let V = freshVadState();                 // VAD state — src/lib/core.js (unit-tested)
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

/* ALL app-written files are 0600 (owner rule: user-owned dir, user-owned
 * file, mode 600) — file_set_contents alone honours the umask (0644). The
 * same class of fix covers the voice wavs, the history and the geometry. */
function writePrivate(path, bytes) {
  GLib.file_set_contents(path, bytes);
  GLib.chmod(path, 0o600);
}

function writeWav(path, samples) {
  writePrivate(path, wavBytes(samples)); // encoding logic: src/lib/core.js (unit-tested)
}

/* Temp chunk wavs hold VOICE RECORDINGS: privacy requires they never outlive
 * their request. unlinkTmp fires when that request is FINISHED — reply handled
 * OR dropped (engine-down guard, timeout, second-failure resubmit drop). A
 * failed unlink leaves one stale file in the 0700 tmp dir — logged,
 * never fatal (the exposure risk is nil, only disk growth). */
function unlinkTmp(path) {
  // GJS trap: GLib.unlink returns ERRNO-STYLE (0 = success, -1 = failure),
  // NOT gboolean — verified live on gramx (probe: success ret=0, missing file -1).
  if (GLib.unlink(path) !== 0) logError(new Error(`voxclip: cannot remove stale wav ${path}`));
}

/* Any wav still in tmp from a previous run is stale (resubmits never span app
 * restarts) — purge the whole dir at startup. */
function purgeTmp() {
  try {
    const enumr = Gio.File.new_for_path(TMP_DIR).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = enumr.next_file(null))) unlinkTmp(GLib.build_filenamev([TMP_DIR, info.get_name()]));
    enumr.close(null);
  } catch (e) { logError(new Error(`voxclip: cannot purge ${TMP_DIR} — ${e.message}`)); }
}

/* ---------------- history (spec §8) ---------------- */

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, AUTOSAVE_DEBOUNCE_MS, () => {
    saveTimer = 0;
    persistHistory();
    rebuildHistoryUI(); // the live row mirrors the editor (typed text too, not only dictation)
    return false;
  });
}

function persistHistory() {
  try {
    writePrivate(HISTORY_FILE, JSON.stringify(S.history.slice(0, config.historyCap), null, 0));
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
      label: entry.text, // snapshot rows get the paste icon at left (the ⎘ glyph was tofu — font-dependent)
      xalign: 0, ellipsize: 3, margin_start: 4,
    });
    ev.add(label);
    const editBtn = new Gtk.Button({ label: '✎', relief: 2, tooltip_text: 'Load into the editor' });
    const copyBtn2 = new Gtk.Button({ label: '⧉', relief: 2, tooltip_text: 'Copy to clipboard' });
    editBtn.connect('clicked', () => loadEntryIntoEditor(entry));
    copyBtn2.connect('clicked', () => { setClipboard(entry.text); showError('Copied.'); });
    if (entry.kind === 'snapshot') { // the clipboard content captured when the popup opened
      const ic = new Gtk.Image({ icon_name: 'edit-paste-symbolic', icon_size: 2, tooltip_text: 'Clipboard snapshot', margin_start: 4 });
      box.pack_start(ic, false, false, 0);
    }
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

  const band = new Gtk.Box({ orientation: Gtk.Orientation.HORIZONTAL, spacing: 4, margin: 4 });
  // zontalk-brand round mic: yellow at rest, red+white-square while recording
  // (tokens from @zk/ui/tokens/_colors.scss: action hsl(58,100%,49%) +
  // hsl(267,40%,51%), error hsl(0,57%,42%) + white). Centered (owner rule).
  const imgIdle = Gtk.Image.new_from_file(GLib.build_filenamev([SCRIPT_DIR, '..', 'assets', 'mic-idle.svg']));
  const imgRec = Gtk.Image.new_from_file(GLib.build_filenamev([SCRIPT_DIR, '..', 'assets', 'mic-rec.svg']));
  micImages = { idle: imgIdle, rec: imgRec };
  micToggle = new Gtk.ToggleButton({ relief: 2, tooltip_text: 'micro' });
  micToggle.set_image(imgIdle);
  micToggle.set_always_show_image(true);
  micToggle.set_halign(Gtk.Align.CENTER);
  const css = new Gtk.CssProvider();
  css.load_from_data('button.vc-mic { border-radius: 50%; padding: 0; min-width: 56px; min-height: 56px; background: transparent; border: none; box-shadow: none; }');
  Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
  micToggle.get_style_context().add_class('vc-mic');
  band.pack_start(micToggle, true, true, 0);
  const clearBtn = new Gtk.Button({ relief: 2, tooltip_text: 'Clear — restart from scratch' });
  clearBtn.set_image(Gtk.Image.new_from_file(GLib.build_filenamev([SCRIPT_DIR, '..', 'assets', 'trash.svg'])));
  clearBtn.connect('clicked', () => clearSession());
  band.pack_end(clearBtn, false, false, 0);
  const aboutBtn = new Gtk.Button({ label: 'ⓘ', relief: 2, tooltip_text: 'About voxclip' });
  aboutBtn.connect('clicked', () => showAbout());
  band.pack_end(aboutBtn, false, false, 0);
  vbox.pack_start(band, false, false, 0);

  textBuf = new Gtk.TextBuffer();
  textView = new Gtk.TextView({ buffer: textBuf, wrap_mode: 2, margin: 4 });
  const sw = new Gtk.ScrolledWindow({ margin: 2 });
  sw.set_policy(1, 1);
  sw.add(textView);

  listBox = new Gtk.ListBox({ selection_mode: 0, margin: 2 });
  const sw2 = new Gtk.ScrolledWindow({ margin: 2 });
  sw2.set_policy(1, 1);
  sw2.add(listBox);

  // Draggable divider (owner rule 2026-12-19): vertical resize grows ONLY the
  // history; the editor keeps its height unless the user drags the separator.
  paned = new Gtk.Paned({ orientation: Gtk.Orientation.VERTICAL, margin: 2 });
  paned.pack1(sw, false, false); // editor: keep size
  paned.pack2(sw2, true, false); // history: absorbs all extra space
  paned.set_position(DEFAULT_PANED_POS);
  paned.connect('notify::position', () => scheduleGeomSave());
  vbox.pack_start(paned, true, true, 0);

  micToggle.connect('toggled', () => onMicToggled(micToggle.active));

  textBuf.connect('changed', () => {
    const f = liveFrag();
    if (f) f.text = textBuf.text;
    scheduleSave();
    // NO live clipboard sync (owner rule 2026-12-19): the clipboard keeps its
    // pre-session value while the popup is open — Ctrl+V inside the editor
    // pastes the OLD content, other apps are not clobbered mid-session.
    // Transfer happens at close only (dismiss).
  });

  textView.connect('key-press-event', (w, ev) => onKeyPress(ev));
  textView.connect('key-release-event', (w, ev) => {
    const [, keyval] = ev.get_keyval();
    if ((keyval === Gdk.KEY_Control_L || keyval === Gdk.KEY_Control_R) && ctrlTap) {
      const alone = ctrlTap.alone;
      ctrlTap = null;
      if (alone) onMicToggled(!S.micOn); // bare Ctrl tap = mic toggle
    }
    return false;
  });
  window.connect('key-press-event', (w, ev) => {
    const [, keyval] = ev.get_keyval();
    if (keyval === Gdk.KEY_Escape) { dismiss(); return true; } // Esc = close, same as F9 (owner rule)
    return false;
  });
  let focusOutTimer = 0;
  window.connect('focus-out-event', () => {
    // Deferred decision: frame interactions (title drag, resize corners, click
    // in the band) cause transient FocusOut/FocusIn churn — closing on the first
    // FocusOut made the window vanish mid-drag (and annoyed muffin badly).
    // Re-check after 250 ms: focused → keep; pointer over our frame → keep
    // (drag in progress); truly elsewhere → dismiss.
    if (focusOutTimer) return false;
    focusOutTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
      focusOutTimer = 0;
      if (!window.get_visible()) return false;
      const found = runXdo(['search', '--onlyvisible', '--name', '^voxclip$']);
      const xid = found ? found.trim().split('\n')[0] : '';
      if (!xid) return false;
      const active = runXdo(['getactivewindow']);
      if (active && active.trim() === xid) return false; // focus came back
      if (pointerOverPopupFrame(xid)) return false;      // frame drag: keep open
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
    if (Number.isFinite(g.panedPos)) paned.set_position(g.panedPos);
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
    try { writePrivate(GEOMETRY_FILE, JSON.stringify({ x, y, w, h, panedPos: paned.get_position() })); }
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
  sessionBlocks = [];
  chunkStartIdx = 0;
  S.sessionChunks = 0;
  S.sessionEdited = false;
  S.redecodeInFlight = 0;
  rebuildHistoryUI();
  window.present();
  textView.grab_focus(); // keys must reach the editor, not the mic button
  focusPopup(6);
  requestMicStart();
}

/* NOTE (2026-12-19): an X keyboard grab was tried here for the owner's "modal"
 * wish, but XGrabKeyboard is exclusive — muffin's interactive move/resize also
 * grabs the keyboard (to catch Esc mid-drag) and ABORTS when refused. Verified
 * focus (focusPopup) + editor focus + correct event reading deliver all keys
 * without the grab; click-elsewhere dismissal keeps the modal feel. */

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
    if (active && active.trim() === xid) { textView.grab_focus(); return; } // focused, verified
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
  if (S.micOn) stopMic(true); // flush tail
  const f = liveFrag();
  if (f) {
    f.text = textBuf.text;
    f.done = true;
    if (f.text.trim().length) setClipboard(f.text); // close = the ONE clipboard transfer; empty close preserves it
  }
  persistHistory();
  window.hide();
}

function loadEntryIntoEditor(entry) {
  S.liveFragId = entry.id;
  textBuf.set_text(entry.text, -1);
  window.present();
}

/* ---------------- mic + capture (spec §6) ---------------- */

function onMicToggled(active) {
  setMicVisual(active);
  if (active) startMic();
  else {
    stopMic(true);
    if (!S.internalToggle) redecodeSession(true); // deliberate stop (Ctrl tap / button): visible full-context pass
  }
}

function setMicVisual(recording) {
  if (micImages) micToggle.set_image(recording ? micImages.rec : micImages.idle);
}

function startMic() {
  if (S.micOn) return;
  if (!engineReady) { showError('Engine not ready.'); micToggle.active = false; return; }
  S.micOn = true;
  micToggle.active = true; // sync UI (F9-open path bypasses the button); the
  // toggled handler re-enters startMic, stopped by the micOn guard
  setMicVisual(true);
  S.flushing = false;
  pcmBuffer = new Int16Array(0);
  V = freshVadState();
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
  S.internalToggle = true; // the active=false below fires 'toggled' — not a user stop
  micToggle.active = false;
  S.internalToggle = false;
  setMicVisual(false);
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
  // rolling history bound: full session for re-decode (Ctrl+R), capped at 10 min
  const historyCapBlocks = Math.ceil(10 * 60 * 50);
  for (let i = 0; i + block <= s16.length; i += block) {
    sessionBlocks.push(s16.slice(i, i + block));
    if (sessionBlocks.length > historyCapBlocks) {
      const drop = sessionBlocks.length - historyCapBlocks;
      sessionBlocks.splice(0, drop);
      chunkStartIdx = Math.max(0, chunkStartIdx - drop);
    }
    let sum = 0;
    for (let j = i; j < i + block; j++) { const v = s16[j] / 32768; sum += v * v; }
    const rms = Math.sqrt(sum / block);
    captured += blockMs;
    const step = vadStep(V, rms, captured, config.vad);
    // accumulate samples; before speech starts keep only a 300 ms pre-roll
    const cur = pcmBuffer;
    const merged = new Int16Array(cur.length + block);
    merged.set(cur, 0);
    merged.set(s16.subarray(i, i + block), cur.length);
    pcmBuffer = (!V.speechStartedAt && !step.speaking && merged.length > 4800)
      ? merged.slice(merged.length - 4800)
      : merged;
    if (step.emit) emitChunk(); // silence split
  }
}

function emitChunk() {
  // VAD gate: a buffer with no detected speech is dropped, never transcribed —
  // silence-only chunks make Parakeet hallucinate filler ("yeah", "thank you").
  if (!V.hadSpeech) {
    pcmBuffer = new Int16Array(0);
    V.speechStartedAt = 0;
    V.silenceSince = 0;
    chunkStartIdx = sessionBlocks.length;
    return;
  }
  if (pcmBuffer.length < config.vad.minChunkMs * 16) { pcmBuffer = new Int16Array(0); V.speechStartedAt = 0; V.silenceSince = 0; V.hadSpeech = false; chunkStartIdx = sessionBlocks.length; return; }
  S.chunkSeq += 1;
  const name = `chunk-${String(S.chunkSeq).padStart(6, '0')}.wav`;
  const path = GLib.build_filenamev([TMP_DIR, name]);
  // LEFT CONTEXT (NeMo buffered-inference technique): prepend the previous
  // leftContextSec of session audio so the model sees a coherent stretch —
  // decouples chunk length (latency) from accuracy. Only tokens PAST the
  // context zone are kept (timestamps). WYSIWYP-safe: the improvement is in
  // what gets transcribed live, nothing mutates after.
  const ctxBlocks = Math.max(0, Math.min(chunkStartIdx, Math.round(config.vad.leftContextSec * 50)));
  let leftSamples = 0;
  for (let b = chunkStartIdx - ctxBlocks; b < chunkStartIdx; b++) leftSamples += sessionBlocks[b].length;
  const wav = new Int16Array(leftSamples + pcmBuffer.length);
  let off = 0;
  for (let b = chunkStartIdx - ctxBlocks; b < chunkStartIdx; b++) { wav.set(sessionBlocks[b], off); off += sessionBlocks[b].length; }
  wav.set(pcmBuffer, off);
  writeWav(path, wav);
  const leftSec = leftSamples / 16000;
  S.sessionChunks += 1;
  log(`voxclip: chunk ${S.chunkSeq} ${Math.round(pcmBuffer.length / 16)} ms (+${Math.round(leftSec * 10) / 10}s ctx)`); // kept in prod: VAD-tuning diagnostic
  pcmBuffer = new Int16Array(0);
  V.hadSpeech = false;
  V.speechStartedAt = 0;
  V.silenceSince = 0;
  chunkStartIdx = sessionBlocks.length;
  submitTranscribe(path, { leftSec });
  // Progressive full-context re-decode (owner design 2026-12-19): at every VAD
  // pause, re-decode the WHOLE session so far and replace the editor text —
  // chunks give the streaming feel, the full pass gives the accuracy. Chunks
  // emitted while the pass computes queue behind it in the serial engine.
  if (S.sessionChunks >= 2) redecodeSession(true);
}

/* Clear — "recommencer du début" (owner 2026-12-19: 'parfois le texte est mal
 * embouché'). Wipes the editor text AND the session audio, as if the popup had
 * just opened (mic keeps its state). Stale replies must not resurrect the old
 * text: every request carries the generation it was submitted under. */
function clearSession() {
  S.gen += 1;
  textBuf.set_text('', -1);
  sessionBlocks = [];
  chunkStartIdx = 0;
  S.sessionChunks = 0;
  S.sessionEdited = false;
  S.redecodeInFlight = 0;
  pcmBuffer = new Int16Array(0);
  V = freshVadState();
  const f = liveFrag();
  if (f) { f.text = ''; scheduleSave(); }
  showError('Cleared — start over.'); // visible confirmation, no silent wipe
}

/* Model missing at startup: ask. "Download" is the DEFAULT button (owner:
 * 'on s'adresse à des fainéants — tout doit être prémâché'). Non-blocking
 * (signal-driven, not run()) so the socket/hotkey keep serving. */
function showModelDialog() {
  if (modelDialog) { modelDialog.present(); return; }
  const dlg = new Gtk.MessageDialog({
    title: 'voxclip', message_type: Gtk.MessageType.QUESTION, buttons: Gtk.ButtonsType.NONE,
    text: 'voxclip needs its speech model (one-time download)',
    secondary_text: 'About 488 MB (NVIDIA Parakeet TDT 0.6B v3) into\n' + GLib.path_get_dirname(config.engine.modelDir).replace(HOME, '~') + '.\nA few minutes, depending on your connection.',
  });
  dlg.add_button('Abort', 1);
  dlg.add_button('Download', 0);
  dlg.set_default_response(0); // Enter = Download
  dlg.set_keep_above(true);
  modelDialog = dlg;
  let proc = null;
  dlg.connect('response', (d, resp) => {
    if (resp === 1 || resp === -4) { log('voxclip: model download declined — exiting'); shutdown(); return; } // Abort or window close
    if (resp !== 0) return;
    const setup = GLib.build_filenamev([REPO_BIN, 'voxclip-model']);
    if (!GLib.file_test(setup, GLib.FileTest.EXISTS)) {
      fail(`model setup script not found: ${setup}\n  -> source checkout: run 'make engine model'`);
      return;
    }
    d.get_action_area().set_sensitive(false); // no double click
    const spinner = new Gtk.Spinner({ active: true });
    const box = d.get_message_area();
    const row = new Gtk.Box({ orientation: Gtk.Orientation.HORIZONTAL, spacing: 8 });
    const status = new Gtk.Label({ label: 'Downloading… several minutes. Leave this window open.', xalign: 0, wrap: true });
    row.pack_start(spinner, false, false, 0);
    row.pack_start(status, true, true, 0);
    box.pack_start(row, false, false, 0);
    box.show_all();
    const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.STDERR_PIPE });
    try { proc = launcher.spawnv([setup]); } catch (e) { fail('cannot spawn ' + setup, e); return; }
    const errPipe = proc.get_stderr_pipe();
    const readErr = () => errPipe.read_bytes_async(2048, GLib.PRIORITY_DEFAULT, null, (src, res) => {
      try {
        const b = src.read_bytes_finish(res);
        if (b && b.get_size() > 0) { // curl progress-bar lives on stderr
          const chunk = new TextDecoder().decode(b.get_data());
          status.label = 'Downloading… ' + chunk.trim().split(/[\r\n]+/).pop();
          readErr();
        }
      } catch (e) { /* pipe closed = process ended; wait_check decides */ }
    });
    readErr();
    proc.wait_check_async(null, (p, res) => {
      let ok = false;
      try { ok = p.wait_check_finish(res); } catch (e) { ok = false; }
      if (ok) { modelDialog = null; dlg.close(); startEngine(); return; }
      fail('model download failed (see the lines above) — run \'' + setup + '\' in a terminal to retry');
    });
  });
  dlg.show_all();
}

/* X11 global hotkey — bin/voxclip-hotkey (XGrabKey on the root window),
 * WM-independent; dies with the app (PR_SET_PDEATHSIG). "" = disabled. */
function startHotkey() {
  if (!config.hotkey) { log('voxclip: hotkey grab disabled (config hotkey "") — bind \'voxclip toggle\' yourself'); return; }
  const cmd = GLib.build_filenamev([REPO_BIN, 'voxclip-hotkey']);
  if (!GLib.file_test(cmd, GLib.FileTest.EXISTS)) {
    showError(`Hotkey helper not found: ${cmd} — run 'make engine' (source) or reinstall the package; or bind 'voxclip toggle' yourself.`);
    return;
  }
  const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.STDERR_PIPE });
  try { hotkeyProc = launcher.spawnv([cmd, '--key', config.hotkey, '--socket', SOCK_PATH]); } catch (e) { fail('cannot spawn hotkey helper', e); return; }
  const errPipe = hotkeyProc.get_stderr_pipe();
  let errText = '';
  const readErr = () => errPipe.read_bytes_async(1024, GLib.PRIORITY_DEFAULT, null, (src, res) => {
    try {
      const b = src.read_bytes_finish(res);
      if (b && b.get_size() > 0) { errText += new TextDecoder().decode(b.get_data()); readErr(); }
    } catch (e) { /* closed */ }
  });
  readErr();
  hotkeyProc.wait_check_async(null, (p, res) => {
    let ok = false;
    try { ok = p.wait_check_finish(res); } catch (e) { ok = false; }
    if (S.shuttingDown) return;
    if (ok) return; // normal end (app exit path)
    logError(new Error('[hotkey] ' + errText.trim()));
    showError('Hotkey ' + config.hotkey + ' not grabbed: ' + errText.trim().split('\n')[0]);
  });
  log(`voxclip: hotkey ${config.hotkey} grabbed (${cmd})`);
}

/* Visible whole-session re-decode (owner: "pourquoi pas redecoder quand on coupe
 * le micro par Ctrl?" — data-backed: the full pass recovers words short chunks
 * drop, measured "Si tu as un moyen" vs chunked "Tu as un moyen"). WYSIWYP-safe:
 * runs while the popup is OPEN, replaces the EDITOR text under the user's eyes;
 * close still transfers exactly what is seen. auto=true (deliberate mic stop):
 * silent skip when nothing was said; user edits during the in-flight pass win. */
function redecodeSession(auto) {
  const f = liveFrag();
  if (!f) return;
  if (S.sessionChunks === 0) { // silence-only sessions hallucinate
    if (!auto) showError('Nothing to re-decode (no speech recorded yet).');
    return;
  }
  if (auto && S.sessionEdited) return; // user corrections are gold — freeze the text
  if (auto && S.redecodeInFlight) return; // coalesce: next pause re-decodes anyway
  let total = 0;
  for (const b of sessionBlocks) total += b.length;
  if (total < 16000) { if (!auto) showError('Nothing to re-decode (no speech recorded yet).'); return; }
  if (auto && total > REDECODE_AUTO_MAX_SEC * 16000) return; // long sessions: decode time would stall the stream
  const pcm = new Int16Array(total);
  let off = 0;
  for (const b of sessionBlocks) { pcm.set(b, off); off += b.length; }
  S.chunkSeq += 1;
  const path = GLib.build_filenamev([TMP_DIR, `redecode-${String(S.chunkSeq).padStart(6, '0')}.wav`]);
  writeWav(path, pcm);
  if (!auto) showError('Re-décodage de la session…');
  S.editSinceRedecode = false;
  const reqId = submitTranscribe(path, { redecode: true, fragId: f.id, autoRedecode: !!auto });
  if (auto) S.redecodeInFlight = reqId;
}

function submitTranscribe(path, opts = {}) {
  if (!engineReady || !engineStdin) { // manual Ctrl+R can arrive while the engine is down/loading
    unlinkTmp(path); // the caller already wrote the wav — a dropped request must not leave voice audio on disk
    showError('Engine not ready — try again in a moment.');
    return 0;
  }
  S.reqSeq += 1;
  const id = S.reqSeq;
  const req = { id, type: 'transcribe', wav: path, language: config.language };
  const line = JSON.stringify(req) + '\n';
  const f = liveFrag();
  const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ENGINE_TIMEOUT_MS, () => {
    onError(`engine gave no reply for chunk ${id} within ${ENGINE_TIMEOUT_MS / 1000}s`);
    if (S.redecodeInFlight === id) S.redecodeInFlight = 0; // never wedge the coalescing guard
    S.pending.delete(id); // timed out = dropped, NOT resubmitted (pending no longer holds it)
    unlinkTmp(path); // no reply will ever arrive for this wav
    restartEngine();
    return false;
  });
  S.pending.set(id, { fragId: opts.fragId !== undefined ? opts.fragId : (f ? f.id : null), wav: path, timer, retried: false, leftSec: opts.leftSec || 0, redecode: !!opts.redecode, autoRedecode: !!opts.autoRedecode, gen: S.gen });
  engineStdin.write_all(new TextEncoder().encode(line), null);
  return id;
}

function drainKeyQueue() {
  if (S.pending.size > 0 || S.micOn) return;
  S.flushing = false;
  while (S.keyQueue.length) {
    const k = S.keyQueue.shift();
    applyStoppingKey(k.keyval, k.state);
  }
}

let ctrlTap = null; // bare-Ctrl mic toggle (owner rule 2026-12-19): armed on Ctrl press

function onKeyPress(ev) {
  const [, keyval] = ev.get_keyval();
  const [, state] = ev.get_state();
  if (keyval === Gdk.KEY_Escape) { dismiss(); return true; } // Esc = close, even from inside the editor
  if (keyval === Gdk.KEY_Control_L || keyval === Gdk.KEY_Control_R) {
    ctrlTap = { alone: true }; // arm: a bare Ctrl tap toggles the mic on release
    return false;
  }
  if (ctrlTap) ctrlTap.alone = false; // another key while Ctrl held → not a bare tap
  const ctrl = (state & Gdk.ModifierType.CONTROL_MASK) !== 0;
  const isPaste = ctrl && (keyval === Gdk.KEY_v || keyval === Gdk.KEY_V);
  const isCut = ctrl && (keyval === Gdk.KEY_x || keyval === Gdk.KEY_X);
  const isRedecode = ctrl && (keyval === Gdk.KEY_r || keyval === Gdk.KEY_R);
  const ch = Gdk.keyval_to_unicode(keyval);
  // Stopping keys = anything that modifies the buffer: printable chars,
  // Backspace, Delete, and the paste/cut combos (owner rule: typing stops the
  // mic — paste REPLACES a selection, so late engine replies must land BEFORE it).
  // ch !== 127: keyval_to_unicode(KEY_Delete) = 0x7F (DEL control char) — must
  // never be treated as printable (inserted a weird glyph before the owner's
  // Del press got properly handled, 2026-12-19).
  const stopping = keyval === Gdk.KEY_Backspace || keyval === Gdk.KEY_Delete || isPaste || isCut || isRedecode ||
    (ch !== 0 && ch >= 32 && ch !== 127 && !ctrl);
  if (!S.micOn) {
    if (isRedecode) { redecodeSession(false); return true; } // manual Ctrl+R, mic off
    if (stopping && S.flushing) { S.keyQueue.push({ keyval, state }); return true; }
    return false;
  }
  if (!stopping) return false; // arrows/modifiers/select-all/copy pass through
  // stopping key: consume, stop mic + flush, THEN apply (spec §6)
  S.keyQueue.push({ keyval, state });
  stopMic(true);
  return true;
}

function applyStoppingKey(keyval, state) {
  S.editSinceRedecode = true; // user edits beat an in-flight auto re-decode
  S.sessionEdited = true;     // …and freeze the text against future auto passes
  const ctrl = (state & Gdk.ModifierType.CONTROL_MASK) !== 0;
  if (keyval === Gdk.KEY_Backspace || keyval === Gdk.KEY_Delete) {
    const sel = textBuf.get_selection_bounds();
    if (sel[0]) textBuf.delete(sel[0], sel[1]);
    else {
      const iter = textBuf.get_iter_at_mark(textBuf.get_insert());
      if (keyval === Gdk.KEY_Backspace) {
        if (iter.get_offset() > 0) {
          const prev = textBuf.get_iter_at_offset(iter.get_offset() - 1);
          textBuf.delete(prev, iter);
        }
      } else if (iter.get_offset() < textBuf.get_char_count()) { // Delete: forward
        const next = textBuf.get_iter_at_offset(iter.get_offset() + 1);
        textBuf.delete(iter, next);
      }
    }
  } else if (ctrl && (keyval === Gdk.KEY_r || keyval === Gdk.KEY_R)) {
    redecodeSession(false); // manual Ctrl+R queued path
  } else if (ctrl && (keyval === Gdk.KEY_v || keyval === Gdk.KEY_V)) {
    // manual paste: paste_clipboard() is not exposed in this GJS binding
    const text = getClipboard().wait_for_text();
    const sel = textBuf.get_selection_bounds();
    if (sel[0]) textBuf.delete(sel[0], sel[1]); // paste replaces the selection
    if (typeof text === 'string' && text.length) textBuf.insert_at_cursor(text, -1);
  } else if (ctrl && (keyval === Gdk.KEY_x || keyval === Gdk.KEY_X)) {
    const sel = textBuf.get_selection_bounds();
    if (sel[0]) {
      setClipboard(textBuf.get_text(sel[0], sel[1], false));
      textBuf.delete(sel[0], sel[1]);
    }
  } else if (Gdk.keyval_to_unicode(keyval) >= 32) {
    textBuf.insert_at_cursor(String.fromCodePoint(Gdk.keyval_to_unicode(keyval)), -1);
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
  const modelTokens = GLib.build_filenamev([config.engine.modelDir, 'tokens.txt']);
  if (!GLib.file_test(modelTokens, GLib.FileTest.EXISTS)) { showModelDialog(); return; } // pre-chewed: ask, Download is the default button
  const launcher = new Gio.SubprocessLauncher({
    flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
  });
  try {
    engineProc = launcher.spawnv([cmd, ...args]);
  } catch (e) { fail('cannot spawn engine', e); return; }
  engineStdin = engineProc.get_stdin_pipe();
  const stderrPipe = engineProc.get_stderr_pipe();
  const readEngineStderr = () => stderrPipe.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, (src, res) => {
    try {
      const b = src.read_bytes_finish(res);
      if (b && b.get_size() > 0) {
        logError(new Error('[engine stderr] ' + new TextDecoder().decode(b.get_data())));
        readEngineStderr();
      }
    } catch (e) { /* expected: engine exit closes the pipe — not an error path */ }
  });
  readEngineStderr();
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
      unlinkTmp(r.wav); // reply handled below — the voice wav has served its purpose
      if (r.gen !== S.gen) return; // stale — the session was cleared since submission
      if (msg.error) { showError('Engine error: ' + msg.error); drainKeyQueue(); return; }
      if (r.redecode) {
        if (r.autoRedecode && S.redecodeInFlight === msg.id) S.redecodeInFlight = 0;
        // visible re-decode: replace the EDITOR text (what is seen is what is pasted).
        // Auto pass loses to user edits made while it was in flight.
        if (r.autoRedecode && S.editSinceRedecode) { drainKeyQueue(); return; }
        if (S.liveFragId === r.fragId && window.get_visible()) {
          textBuf.set_text(msg.text || '', -1);
          if (!r.autoRedecode) showError('Session re-décodée.');
        } else {
          const f = S.history.find(h => h.id === r.fragId);
          if (f) f.text = msg.text || '';
          rebuildHistoryUI();
          scheduleSave();
        }
        drainKeyQueue();
        return;
      }
      let text = msg.text || '';
      if (r.leftSec > 0) {
        // keep only tokens PAST the left-context zone — src/lib/core.js (unit-tested)
        const filtered = tokenFilter(msg.tokens, msg.timestamps, r.leftSec, epsFor(config.vad.silenceMs));
        if (filtered === null) {
          showError('Engine reply lacks tokens/timestamps — cannot strip the left context (reply dropped).');
          drainKeyQueue();
          return;
        }
        text = filtered;
      }
      insertUtterance(r.fragId, text);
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
    else unlinkTmp(r.wav); // second failure in a row: dropped for good — its wav must not linger
  }
  for (const r of resubmitQueue) {
    const newId = submitTranscribe(r.wav, { leftSec: r.leftSec, redecode: r.redecode, fragId: r.fragId });
    if (r.autoRedecode) S.redecodeInFlight = newId; // follow the pass to its new request id
  }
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
  return runCmd(['xdotool', ...args]);
}

/* True when the pointer sits over the popup or its WM frame — the signature of
 * an interactive move/resize in progress. Blind on failure (keep open): never
 * close a window on a guess. */
function pointerOverPopupFrame(xid) {
  const loc = runXdo(['getmouselocation', '--shell']);
  const geom = runXdo(['getwindowgeometry', '--shell', xid]);
  const ext = runCmd(['xprop', '-id', xid, '_NET_FRAME_EXTENTS']);
  if (!loc || !geom || !ext) return true;
  const parseShell = s => {
    const o = {};
    for (const line of String(s).split('\n')) {
      const m = line.match(/^([A-Z]+)=(-?\d+)/);
      if (m) o[m[1]] = parseInt(m[2], 10);
    }
    return o;
  };
  const mouse = parseShell(loc);
  const g = parseShell(geom);
  const em = ext.match(/=\s*(-?\d+),\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)/);
  if (!em || !Number.isFinite(mouse.X) || !Number.isFinite(g.X)) return true;
  const [fl, fr, ft, fb] = em.slice(1).map(Number);
  return mouse.X >= g.X - fl && mouse.X <= g.X + g.WIDTH + fr &&
         mouse.Y >= g.Y - ft && mouse.Y <= g.Y + g.HEIGHT + fb;
}

/* Run a short command synchronously, return stdout or null (failure is loud). */
function runCmd(argv) {
  // Synchronous on purpose: these round-trips are milliseconds and the
  // popup paths need the answer immediately.
  try {
    const proc = Gio.Subprocess.new(argv,
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    const [ok, out, err] = proc.communicate_utf8(null, null);
    if (!ok) throw new Error((err || '').trim() || 'non-zero exit');
    return out || '';
  } catch (e) {
    fail(argv.join(' ') + ': ' + e.message);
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
      handleClientCmd(cmd, conn);
      try { conn.close(); } catch (e) {}
    });
    return true;
  });
}

function handleClientCmd(cmd, conn) {
  if (cmd === 'version') {
    // the only command with a reply — package/user diagnostics
    conn.get_output_stream().write_all(new TextEncoder().encode(APP_VERSION + '\n'), null); // sync: the caller closes the conn right after
    return;
  }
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
  } else if (cmd === 'clear') {
    clearSession();
  } else if (cmd === 'about') {
    showAbout();
  }
  else showError('Unknown client command: ' + cmd);
}

function showAbout() {
  const dlg = new Gtk.AboutDialog({
    program_name: APP_NAME,
    version: APP_VERSION,
    comments: 'Local voice dictation. Engine: Parakeet TDT 0.6B v3 via sherpa-onnx (JSONL contract). Fully offline.',
    copyright: 'Copyright © 2026 Michel Gouget',
    license_type: Gtk.License.GPL_3_0,
    website: APP_WEBSITE,
    website_label: 'github.com/mgurzixo/voxclip',
    transient_for: window,
  });
  try {
    const logo = GdkPixbuf.Pixbuf.new_from_file(GLib.build_filenamev([SCRIPT_DIR, '..', 'assets', 'mic-idle.svg']));
    dlg.set_logo(logo);
  } catch (e) { fail('about logo', e); }
  // Documentation button (owner: no Credits button — copyright line only)
  const docBtn = dlg.add_button('Documentation', 0);
  docBtn.connect('clicked', () => showDoc());
  dlg.connect('response', (_, id) => { if (id !== 0) dlg.destroy(); });
  dlg.show_all();
}

/* In-app documentation viewer: doc/USAGE.md in a read-only text window. */
function showDoc() {
  const path = GLib.build_filenamev([SCRIPT_DIR, '..', 'doc', 'USAGE.md']);
  if (!GLib.file_test(path, GLib.FileTest.EXISTS)) { showError('Documentation file missing: ' + path); return; }
  const [, raw] = GLib.file_get_contents(path);
  const dw = new Gtk.Window({ title: 'voxclip — documentation', transient_for: window, default_width: 600, default_height: 500 });
  const sw = new Gtk.ScrolledWindow({ margin: 8 });
  sw.set_policy(1, 1);
  const tv = new Gtk.TextView({ editable: false, cursor_visible: false, wrap_mode: 2, left_margin: 8, right_margin: 8 });
  tv.buffer.set_text(new TextDecoder().decode(raw), -1);
  sw.add(tv);
  dw.add(sw);
  dw.connect('key-press-event', (w, ev) => {
    const [, keyval] = ev.get_keyval();
    if (keyval === Gdk.KEY_Escape) { dw.destroy(); return true; }
    return false;
  });
  dw.show_all();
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
  if (engineProc) { try { engineProc.force_exit(); } catch (e) {} }
  if (hotkeyProc) { try { hotkeyProc.force_exit(); } catch (e) {} } // PR_SET_PDEATHSIG also covers it
  if (captureProc) { try { captureProc.force_exit(); } catch (e) {} }
  try { Gio.File.new_for_path(SOCK_PATH).delete(null); } catch (e) {}
  Gtk.main_quit();
}

Gtk.init(null);
ensureDirs();
purgeTmp(); // voice wavs left by a previous run: gone
loadConfig();
loadHistory();
buildUI();
startEngine();
startSocketServer();
startHotkey(); // after the socket: the helper writes "toggle" to it
GLibUnix.signal_add_full(GLib.PRIORITY_DEFAULT, 15, () => { shutdown(); return false; });
log('voxclip resident started (socket ' + SOCK_PATH + ')');
Gtk.main();
