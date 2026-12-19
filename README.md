# voxclip

Local voice dictation for Linux. Press a hotkey, speak, correct, paste.

- Fully local: no cloud, no account, no telemetry. NVIDIA Parakeet TDT 0.6B v3
  (25 European languages, French WER ~5%) on your CPU via sherpa-onnx.
- Hotkey popup with editable text (the correction buffer) + history.
- The clipboard is the transport: paste with Ctrl+V anywhere.
- STT engines are swappable subprocesses behind a simple JSONL contract
  (doc/spec-voxclip.md §4). Engine #1: Parakeet via sherpa-onnx (C wrapper).
- GPL-3.0-or-later.

Status: v1 implemented. Engine contract-tested (`make test`: known French
fixture transcribed exactly, silence → no hallucination, loud error replies).
App side (GJS+GTK3 popup) written; first live run needs `apt install gjs xdotool`.

## Stack

GJS + GTK3 (the JS engine + widget set already resident in a Cinnamon session),
PulseAudio/PipeWire capture (parec), xdotool for the explicit inject action.
One resident app + one resident engine child (Parakeet via sherpa-onnx).
No HTTP, no ports, no Electron.

## Layout

    Makefile          build options (make help)
    doc/              all documentation (.md), spec is the SSOT
    src/app.js        the resident GJS popup app
    src/client.js     hotkey client (~/.local/bin/voxclip toggle)
    src/engine-parakeet.c  engine #1: JSONL contract wrapper over sherpa-onnx
    engines/parakeet/ sherpa-onnx shared lib (fetched by make engine, not committed)
    scripts/          test-contract.sh (spec §12 acceptance)
    test/fixtures/    deterministic WAV fixtures (French sentence + silence)

## Build

    make deps        # checks gcc, gjs, parec, xdotool
    make test        # engine + model + contract test
    make client      # installs ~/.local/bin/voxclip
    make run         # the resident app

Then bind Cinnamon Settings > Keyboard > Shortcuts > Custom: `voxclip toggle` to F9.
