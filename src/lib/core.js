/*
 * voxclip core — PURE logic, no GLib/GTK imports.
 *
 * Importable by BOTH gjs (ESM, `gjs -m`) and node — this is where the
 * testable brain lives: the VAD reducer, the left-context token filter,
 * the WAV encoder. unit tests: test/core.test.mjs (node --test).
 *
 * GPL-3.0-or-later.
 */

export const SAMPLE_RATE = 16000;

/** Initial VAD state for a mic session. */
export function freshVadState() {
  return {
    noiseFloor: 0.05,      // decaying minimum-energy estimate
    speakingBlocks: 0,     // consecutive above-threshold 20 ms blocks
    speechStartedAt: 0,    // captured-ms when sustained speech began (0 = none)
    silenceSince: 0,       // captured-ms when silence began (0 = speaking/none)
    hadSpeech: false,      // sustained speech seen in the current buffer
  };
}

/**
 * One 20 ms VAD step. MUTATES st (reducer style, hot path — no per-block
 * allocation) and returns the block's flags.
 *
 * Speech must be SUSTAINED (cfg.speechMinBlocks consecutive above-threshold
 * blocks) — noise bursts must not open the gate: silence-ish chunks make
 * Parakeet hallucinate filler ("yeah", "thank you").
 *
 * emit = the silence timer fired: the current buffer is a finished utterance.
 */
export function vadStep(st, rms, nowMs, cfg) {
  if (rms < st.noiseFloor) st.noiseFloor = st.noiseFloor * 0.999 + rms * 0.001;
  const thresh = Math.max(st.noiseFloor * cfg.rmsFactor, cfg.minRms);
  const speaking = rms > thresh;
  if (speaking) {
    st.speakingBlocks += 1;
    if (st.speakingBlocks >= cfg.speechMinBlocks) { // sustained, not a spike
      if (!st.speechStartedAt) st.speechStartedAt = nowMs;
      st.silenceSince = 0;
      st.hadSpeech = true;
    }
  } else {
    st.speakingBlocks = 0;
    if (!st.silenceSince) st.silenceSince = nowMs;
  }
  const emit = cfg.silenceMs > 0 && st.speechStartedAt > 0 && st.silenceSince > 0 &&
    (nowMs - st.silenceSince) >= cfg.silenceMs;
  return { speaking, emit };
}

/** Boundary tolerance for the left-context cut, in seconds. */
export function epsFor(silenceMs) {
  return Math.min(0.35, Math.max(0.05, silenceMs / 1000));
}

/**
 * Keep only the tokens PAST the left-context zone (timestamps = token START
 * times, in seconds, relative to the submitted wav).
 *
 * eps ≈ one word: a token starting just before the boundary belongs to a word
 * straddling it (mid-word manual mic stops). VAD splits have ≥ silenceMs of
 * silence before the boundary, so no duplication there.
 */
export function tokenFilter(tokens, timestamps, leftSec, eps) {
  if (!Array.isArray(tokens) || !Array.isArray(timestamps)) return null;
  return tokens
    .filter((_, i) => timestamps[i] >= leftSec - eps)
    .join('')
    .trim();
}

/** Canonical 16 kHz mono s16 WAV bytes (44-byte RIFF header + PCM data). */
export function wavBytes(samples) {
  const n = samples.length;
  const buf = new Uint8Array(44 + n * 2);
  const dv = new DataView(buf.buffer);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i); };
  wstr(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true); dv.setUint32(24, SAMPLE_RATE, true); dv.setUint32(28, SAMPLE_RATE * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  wstr(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, samples[i], true);
  return buf;
}
