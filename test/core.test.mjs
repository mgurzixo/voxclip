/*
 * voxclip core unit tests (node --test test/core.test.mjs).
 * The "déplacer" cases are the real 2026-12-19 boundary bugs as regressions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vadStep, freshVadState, epsFor, tokenFilter, wavBytes, SAMPLE_RATE } from '../src/lib/core.js';

const CFG = { silenceMs: 350, rmsFactor: 4.0, minRms: 0.002, speechMinBlocks: 10 };

test('tokenFilter: mid-word manual stop — the straddling word survives whole', () => {
  // real engine reply for [chunk25 | chunk26]; chunk26 = the new audio (leftSec 0.88)
  const tokens = [' pou', 'voir', ' la', ' dé', 'pla', 'cer', '.'];
  const ts = [0.16, 0.24, 0.40, 0.56, 0.72, 0.88, 1.04];
  assert.equal(tokenFilter(tokens, ts, 0.88, epsFor(350)), 'déplacer.');
});

test('tokenFilter: VAD split — the previous chunk words are dropped (no duplication)', () => {
  // ≥ silenceMs of silence before the boundary → previous word ends well before it
  const tokens = [' pre', 'vious', '.', ' new', ' word', '.'];
  const ts = [0.10, 0.30, 0.50, 1.60, 1.90, 2.10]; // boundary at 1.0 (0.5s gap)
  assert.equal(tokenFilter(tokens, ts, 1.0, epsFor(350)), 'new word.');
});

test('tokenFilter: first chunk (no context) keeps everything', () => {
  const tokens = [' bon', 'jour', '.'];
  const ts = [0.16, 0.40, 0.60];
  assert.equal(tokenFilter(tokens, ts, 0, epsFor(350)), 'bonjour.');
});

test('tokenFilter: missing arrays → null (caller fails loudly)', () => {
  assert.equal(tokenFilter(null, [], 1, 0.35), null);
  assert.equal(tokenFilter(['a'], null, 1, 0.35), null);
});

test('epsFor: silence-bound word tolerance, clamped', () => {
  assert.equal(epsFor(350), 0.35);
  assert.equal(epsFor(650), 0.35); // capped
  assert.equal(epsFor(100), 0.1);
  assert.equal(epsFor(0), 0.05);   // floor (single-utterance mode)
});

test('vadStep: a noise burst shorter than speechMinBlocks never opens the gate', () => {
  const st = freshVadState();
  for (let i = 0; i < 9; i++) vadStep(st, 0.5, i * 20, CFG); // 9 loud blocks
  assert.equal(st.hadSpeech, false);
  assert.equal(st.speechStartedAt, 0);
});

test('vadStep: sustained speech opens the gate; trailing silence emits once', () => {
  const st = freshVadState();
  let now = 0;
  for (let i = 0; i < 15; i++) { now += 20; vadStep(st, 0.5, now, CFG); }
  assert.equal(st.hadSpeech, true);
  assert.equal(st.speechStartedAt, 200); // opened at the 10th block (now = 10 × 20 ms)
  let emitted = 0;
  for (let i = 0; i < 30; i++) { // 600 ms of silence
    now += 20;
    const r = vadStep(st, 0.0, now, CFG);
    if (r.emit) emitted++;
  }
  assert.equal(emitted, 12); // fires from 360 ms of silence to the end (680..900 ms)
});

test('vadStep: silenceMs 0 (zontalk mode) never auto-emits', () => {
  const st = freshVadState();
  let now = 0;
  for (let i = 0; i < 15; i++) { now += 20; vadStep(st, 0.5, now, { ...CFG, silenceMs: 0 }); }
  for (let i = 0; i < 50; i++) { now += 20; assert.equal(vadStep(st, 0.0, now, { ...CFG, silenceMs: 0 }).emit, false); }
});

test('vadStep: noise floor adapts downward only', () => {
  const st = freshVadState();
  const before = st.noiseFloor;
  vadStep(st, 0.9, 20, CFG); // loud: floor untouched
  assert.equal(st.noiseFloor, before);
  vadStep(st, 0.01, 40, CFG); // quiet: floor decays toward it
  assert.ok(st.noiseFloor < before && st.noiseFloor > 0.01);
});

test('wavBytes: canonical 16 kHz mono s16 header', () => {
  const samples = new Int16Array([0, 1000, -1000]);
  const b = wavBytes(samples);
  assert.equal(b.length, 44 + 6);
  const dv = new DataView(b.buffer);
  assert.equal(String.fromCharCode(...b.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...b.slice(8, 12)), 'WAVE');
  assert.equal(dv.getUint32(4, true), 36 + 6);
  assert.equal(dv.getUint16(20, true), 1);          // PCM
  assert.equal(dv.getUint16(22, true), 1);          // mono
  assert.equal(dv.getUint32(24, true), SAMPLE_RATE); // 16 kHz
  assert.equal(dv.getUint32(28, true), SAMPLE_RATE * 2);
  assert.equal(dv.getUint16(34, true), 16);          // s16
  assert.equal(dv.getInt16(46, true), 1000);
  assert.equal(dv.getInt16(48, true), -1000);
});
