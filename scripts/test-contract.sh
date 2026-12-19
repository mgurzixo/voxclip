#!/usr/bin/env bash
# voxclip engine contract test (spec §4, acceptance card).
# Requires: make engine, make model. Exits non-zero on ANY failure.
set -u
cd "$(dirname "$0")/.."

ENGINE=bin/voxclip-engine-parakeet
MODEL="${VOXCLIP_MODEL_DIR:-$HOME/.local/share/voxclip/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8}"
EXPECT_FR="Ne vous demandez pas ce que votre pays peut faire pour vous, demandez-vous plutôt ce que vous pouvez faire pour lui."

test -x "$ENGINE" || { echo "FAIL: $ENGINE missing (run: make engine)"; exit 1; }
test -f "$MODEL/tokens.txt" || { echo "FAIL: model missing at $MODEL (run: make model)"; exit 1; }

OUT=$(printf '{"id":1,"type":"transcribe","wav":"%s","language":"fr"}\n{"id":2,"type":"transcribe","wav":"%s"}\n{"id":3,"type":"transcribe","wav":"/nonexistent/chunk.wav"}\n' \
  "$PWD/test/fixtures/fr-jfk-16k.wav" "$PWD/test/fixtures/silence-2s-16k.wav" \
  | "$ENGINE" --model-dir "$MODEL")

FAILS=0
check() { # name condition-description, evaluated by caller
  if [ "$1" = 0 ]; then echo "  PASS: $2"; else echo "  FAIL: $2"; FAILS=$((FAILS+1)); fi
}

echo "$OUT" | head -1 | grep -q '"contract":1' ; check $? "handshake contract version 1"
echo "$OUT" | head -1 | grep -q '"engine":"parakeet-tdt-0.6b-v3-int8"' ; check $? "handshake engine name"
echo "$OUT" | grep -F "\"id\":1" | grep -qF "$EXPECT_FR" ; check $? "fr fixture -> known French text (id 1)"
echo "$OUT" | grep -F '"id":2' | grep -q '"text":""' ; check $? "silence fixture -> empty text, no hallucination (id 2)"
echo "$OUT" | grep -F '"id":3' | grep -q '"error":"cannot open wav file"' ; check $? "missing wav -> loud error reply (id 3)"
echo "$OUT" | grep -c '"rtf":' | grep -q '^2$' ; check $? "rtf present on both successful replies"

if [ "$FAILS" -eq 0 ]; then echo "ALL CONTRACT TESTS PASSED"; else echo "$FAILS CONTRACT TEST(S) FAILED"; exit 1; fi
