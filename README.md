# voxclip

Local voice dictation for Linux. Press a hotkey, speak, correct, paste.

![voxclip popup](docs/screenshot.png)

Everything runs on your machine: no cloud, no account, no telemetry, no
Electron. NVIDIA Parakeet TDT 0.6B v3 (25 European languages) decodes on the
CPU through sherpa-onnx; the popup is GJS/GTK3 — about 30 MB RSS, no HTTP,
no ports, one resident process.

## Why

Most dictation tools type the first transcription straight into whatever
window has focus. voxclip takes the opposite stance: the text is *reviewed
before it is pasted*. The popup is an editor — read it, fix it, close it —
and the clipboard receives exactly what you saw (**what you see is what you
paste**; nothing mutates after the popup is closed).

The second thing: dictation is chunked (text appears as you pause), and
short chunks are where speech models make mistakes. voxclip answers that
with a **progressive re-transcription**: every fragment is decoded with six
seconds of left context (the NeMo buffered-inference technique), and at
every pause the whole session is decoded again in one pass and replaces the
text *under your eyes* while the popup is still open. On the author's
recordings the chunked pass dropped words ("Tu as un moyen" instead of
"Si tu as un moyen") that the full pass restores. Your own corrections are
never overwritten: the first keystroke you type freezes the text for the
rest of the session.

## The flow

1. Hotkey (Ctrl+Esc by default — voxclip grabs it itself on X11, nothing to
   bind): the popup opens, the mic starts.
2. Speak. Text appears as you pause and visibly settles at each pause.
3. Correct typos directly; a typed key stops the mic first, lets the last
   fragment land, then applies. Bare Ctrl tap = mic on/off. Ctrl+R = force a
   full re-transcription. 🗑 = start over.
4. Close (hotkey again, Esc, or click elsewhere): the text goes to the
   clipboard. Paste with Ctrl+V where you were working.
5. Every closed popup is a fragment in the history: click a row to inject it
   at the cursor, ✎ to edit, ⧉ to copy.

Details: [doc/USAGE.md](doc/USAGE.md) (keys, tuning, troubleshooting) and
[doc/spec-voxclip.md](doc/spec-voxclip.md) (the living spec — the single
source of truth for every rule).

## Install

### From a release (no build)

    curl -LO https://github.com/mgurzixo/voxclip/releases/download/v0.3.2/voxclip_0.3.2_amd64.deb
    sudo apt install ./voxclip_0.3.2_amd64.deb

amd64 only. Each release carries its own deb (the file name holds the version):
check [github.com/mgurzixo/voxclip/releases](https://github.com/mgurzixo/voxclip/releases)
for the latest.

### Debian / Ubuntu / Mint (.deb from source)

Build the package from a checkout (needs `dpkg-deb`, a C compiler and the
sherpa-onnx prebuilt libraries fetched by `make engine`):

    make deb                       # -> dist/voxclip_<version>_amd64.deb
    sudo apt install ./dist/voxclip_<version>_amd64.deb

That is all. At the next login voxclip starts by itself
(`/etc/xdg/autostart`), grabs **Ctrl+Esc** (no desktop setting to touch),
and on first run asks — with **Download** as the default button — before
fetching its speech model (~488 MB, once, into `~/.local/share/voxclip/models`):

![first-run dialog](docs/model-dialog.png)

If another program already owns the key, the popup says so and names the fix
(remove that shortcut, or set `"hotkey"` in `~/.config/voxclip/config.json`
to another combination such as `Ctrl+Alt+V`; `"hotkey": ""` disables the
grab and you bind `voxclip toggle` yourself). Check the running version with
`voxclip version`. X11 only — Wayland forbids global grabs by design.

### From source

    make deps      # checks gcc, gjs, parec, xdotool, X11 headers
    make test      # engine contract test + unit tests
    make client    # installs ~/.local/bin/voxclip
    make run       # the resident app (grabs Ctrl+Esc, asks before downloading the model)
    make install   # autostart at login (user level)

Requirements: gjs ≥ 1.72, xdotool, parec (pulseaudio-utils or pipewire-pulse),
libx11 (libx11-dev to build), X11 session (xdotool is used for the explicit
inject action and popup focus). Tested on Linux Mint 22.2 Cinnamon, X11.

## Configuration

`~/.config/voxclip/config.json`, all optional:

    {
      "language": "fr",
      "hotkey": "Ctrl+Escape",
      "vad": { "silenceMs": 350, "minChunkMs": 250, "rmsFactor": 4.0,
               "minRms": 0.002, "speechMinBlocks": 10, "leftContextSec": 6.0 },
      "historyCap": 100
    }

`hotkey` is grabbed by voxclip itself on X11 (`Ctrl+Alt+V`, `Super+F9`, …);
`""` disables the grab. `silenceMs` is the pause that ends a fragment —
fragments can be short, accuracy comes from the left context and the full
re-transcription, not from fragment length. `rmsFactor` / `speechMinBlocks`
are the noise gate. More in [doc/USAGE.md](doc/USAGE.md#tuning-configvoxclipconfigjson).

## Development

    Makefile              build options (make help)
    doc/                  spec (SSOT), usage
    src/app.js            the resident GJS popup app (one file, table of contents at top)
    src/lib/core.js       pure logic: VAD reducer, left-context token filter, WAV encoder
    src/client.js         hotkey client (unix socket: toggle|show|hide|clear|about|version)
    src/engine-parakeet.c engine #1: JSONL contract wrapper over sherpa-onnx
    src/hotkey.c         X11 global hotkey grabber (XGrabKey) -> bin/voxclip-hotkey
    engines/parakeet/     sherpa-onnx prebuilt libs (fetched by make engine, not committed)
    test/                 node --test unit tests (core.js) + WAV fixtures
    scripts/              test-contract.sh, voxclip-model.sh (model downloader)
    packaging/            .deb control, copyright, autostart desktop entry

Engines are swappable subprocesses behind a one-line JSONL contract
(`{"id":N,"type":"transcribe","wav":"<path>","language":"fr"}` →
`{"id":N,"text":"...","tokens":[...],"timestamps":[...],"rtf":0.07}`) — see
spec §4. `make test` runs the contract test against the real engine and the
unit tests (`node --test`).

## Status

v0.3.2 — daily driver for its author. X11 only. French is the primary
target language (Parakeet's strongest). Known limits: the first second of a
dictation looks rough until the first full pass lands; sessions longer than
90 s stop the automatic re-transcription (Ctrl+R still forces one).

## License and credits

GPL-3.0-or-later, © 2026 Michel Gouget.

Speech model: NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0) via
[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0).
