#!/bin/sh
# voxclip-model — download the speech model (once, per user).
# Kept out of the .deb on purpose: ~488 MB tarball, user data, re-downloadable.
# Shell (not JS) on purpose: it is a packaging helper, runs before anything else
# exists on the machine, and must work with nothing but POSIX sh + curl + tar.
set -eu
umask 077 # tarball + extracted model: user-owned dirs AND 600 files, like everything voxclip writes

MODEL_NAME=sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
MODEL_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${MODEL_NAME}.tar.bz2"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/voxclip"
DEST="$DATA_DIR/models/$MODEL_NAME"
TMP="$DATA_DIR/cache/$MODEL_NAME.tar.bz2"

if [ -f "$DEST/tokens.txt" ]; then
  echo "voxclip-model: already present: $DEST"
  exit 0
fi
for c in curl tar bzip2; do
  command -v "$c" >/dev/null || { echo "voxclip-model: '$c' is required (apt install $c)" >&2; exit 1; }
done

mkdir -p "$DATA_DIR/models" "$DATA_DIR/cache"
echo "voxclip-model: downloading $MODEL_NAME (~488 MB)..."
curl -L --retry 3 --progress-bar -o "$TMP" "$MODEL_URL"
tar -xjf "$TMP" -C "$DATA_DIR/models/"
rm -f "$TMP"

# verify, never assume
if [ ! -f "$DEST/tokens.txt" ]; then
  echo "voxclip-model: extraction failed — $DEST/tokens.txt is missing" >&2
  exit 1
fi
echo "voxclip-model: installed to $DEST"
