# voxclip

Local voice dictation for Linux. Press a hotkey, speak, correct, paste.

- Fully local: no cloud, no account, no telemetry. Whisper-class STT on your CPU.
- Hotkey popup with editable text (the correction buffer) + history.
- The clipboard is the transport: paste with Ctrl+V anywhere.
- STT engines are swappable subprocesses behind a simple JSONL contract
  (doc/spec-voxclip.md §4). Engine #1: whisper.cpp linked as a library (C).
- GPL-3.0-or-later.

Status: SPEC PHASE. doc/spec-voxclip.md is the single source of truth; decisions
are reviewed by number, implementation follows owner "go".

## Stack

GJS + GTK3 (the JS engine + widget set already resident in a Cinnamon session),
PipeWire capture (pw-cat), xdotool for the explicit inject action. One resident
app + one resident engine child. No HTTP, no ports, no Electron.

## Layout

    Makefile          build options (make help)
    doc/              all documentation (.md), spec is the SSOT
    src/              the GJS app (later)
    engines/          STT engine adapters; whisper.cpp wrapper (later)
    scripts/          build/test scripts (later)

## Build

    make help

Requires: gjs, pw-cat (PipeWire), xdotool, a C toolchain; whisper.cpp is built
from source by `make engine`.
