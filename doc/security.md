# voxclip — security & privacy audit

Full audit of the codebase at v0.3.0 + review fixes (2026-12-20). Method:
read every source file (`src/app.js`, `src/lib/core.js`, `src/client.js`,
`src/engine-parakeet.c`, `src/hotkey.c`, `bin/*`, `scripts/*`, `Makefile`,
`packaging/*`), greps for network/exec surface, live checks of on-disk state.

## Summary

| # | Area | Finding | Severity | Status |
|---|------|---------|----------|--------|
| 1 | Temp files | Voice WAV chunks persisted forever in `~/.local/share/voxclip/tmp` (278 MB observed live) — audio of everything ever dictated stayed on disk | Medium (privacy + disk) | **FIXED**: each wav unlinked when its request finishes — reply handled OR dropped (engine-down guard, request timeout, second-failure resubmit drop); startup wipes leftovers |
| 2 | Supply chain | Model (488 MB) and sherpa-onnx libs downloaded over HTTPS from GitHub releases with NO checksum pinning — a hijacked release or TLS-broken mirror feeds code (`libsherpa-onnx-c-api.so` is linked at startup) or data to the app | Medium | Accepted for now (HTTPS + official repos); checksum pinning would break on any upstream re-upload — owner decision, not implemented |
| 3 | Config parsing | `deepMerge` iterated `for (const k in src)`: a `__proto__` / `constructor` key in `~/.config/voxclip/config.json` could reach the prototype chain | Low (file is user-owned, 0700 dir) | **FIXED**: the three dangerous keys are skipped |
| 4 | Robustness | Manual Ctrl+R while the engine is down/loading crashed on `null engineStdin` (the exception propagated into GTK's default handler — the masking trap from the review skill) | Low | **FIXED**: loud guard, InfoBar message, request dropped |
| 5 | `make install` autostart | Installed to `~/.local/.config/autostart` — not a directory any desktop scans (XDG user autostart is `~/.config/autostart`) AND `Exec=gjs -m %h/...` used `%h`, which is not a desktop-entry field code: the entry could never launch. Security angle: the user believes a local autostart service exists when it does not | Low (functional, trust) | **FIXED**: installed to `$HOME/.config/autostart`, `%h` sed-replaced at install |
| 6 | Inject | `inject()` types fragment text via `xdotool type` into the previously focused non-terminal app. A newline inside a fragment is delivered as Enter — in a chat client that can SEND a message | Medium (by design) | Known tradeoff (spec §9: terminals deliberately use paste-mode instead). Mitigation for now: dictate without raw newlines; proper fix (always paste-mode outside terminals) is an owner decision |
| 7 | IPC | Unix socket at `$XDG_RUNTIME_DIR/voxclip.sock`; runtime dir is 0700 → only the owning user can connect; commands are a fixed whitelist (toggle/show/hide/clear/about/version), no parsing risk | — | Not a concern |

## Verified clean

- **No secrets in the repo**: 26 tracked files, no tokens/keys/passwords (checked `.env`-style files, gitignore covers `models/`, `bin/`, `cache/`, `dist/`).
- **No telemetry, no account, no runtime network**: the ONLY network traffic is the one-time HTTPS download of the model and sherpa libs (grepped: `curl` appears in the model script and Makefile fetch targets only). The app and engine never open sockets beyond the local unix socket.
- **No shell injection**: no `system()` / `popen()` / `exec*()` in the C code; all subprocess spawning goes through `Gio.Subprocess.spawnv` / `Subprocess.new` with argv arrays — no shell, no string interpolation.
- **Engine JSON parser**: hand-rolled but bounded — `snprintf` with 4096-byte buffers for paths, malloc'd growable strings for values, full escape decoding incl. surrogate pairs; input comes only from our own app (newline-delimited, one JSON object per line).
- **WAV reader**: rejects wrong format/mono/rate loudly, bounds-checked chunk walk (`off + 8 + clen <= size`), odd-chunk padding handled.
- **File permissions**: config/data/tmp dirs created 0700, and EVERY file the app writes (voice wavs, history.json, window.json) is forced to 0600 via `writePrivate` (`file_set_contents` alone honours the umask → 0644). The model downloader runs with `umask 077`, so the tarball and extracted model are user-only too. Socket inside the 0700 runtime dir.
- **Mic trust rule**: capture runs only while the popup is visible — focus-out stops the mic; recording with no visible UI is impossible by construction.
- **Clipboard**: dictation text replaces the clipboard only at close (and on late post-close tails) — the pre-session clipboard is snapshotted and never silently mutated mid-session (WYSIWYP).
- **Prototype pollution surface**: only `config.json` (see #3) — history file is loaded as a plain array, never merged.
- **Web checklist (CSP, XSS/innerHTML, service worker, IDB, source maps)**: N/A — this is a native GTK desktop app; all UI strings go through plain Gtk labels, no markup rendering of dynamic content.

## Residual risks (accepted, documented)

1. **Upstream supply chain** (#2): model and shared libraries are trusted to HTTPS + GitHub. If the threat model ever includes targeted compromise of sherpa-onnx or the model release, add sha256 pinning to `Makefile` and `scripts/voxclip-model.sh`.
2. **Newline injection via inject** (#6): typing mode delivers Enter. Single-user desktop, user-initiated action, clipboard fallback exists — accepted until the owner rules otherwise.
3. **Dictation text in plaintext** at `~/.local/share/voxclip/history.json` (cap 100 fragments): local-only, 0700-backed; documented here so nobody re-investigates.
