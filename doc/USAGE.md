# voxclip — usage

Local voice dictation for Linux. Press a hotkey, speak, correct, paste.
Everything runs on your machine: no cloud, no account, no telemetry.

## The flow

1. Press the hotkey (default: whatever you bound in Cinnamon Settings >
   Keyboard > Shortcuts > Custom, command `voxclip toggle`). The popup opens
   and the microphone starts — the mic button turns red.
2. Speak. Text appears as you pause (each pause of ~0.35 s sends the fragment
   to the engine). French accents and punctuation come from the model.
3. Correct typos directly: typing any character stops the mic first, lets the
   last fragment land, then applies your keystroke.
4. Close: hotkey again, Esc, the window close button, or click anywhere else.
   The popup text goes to the clipboard. Empty popups leave the clipboard alone.
5. Paste with Ctrl+V in the app you were working in.

## Keys

- Bare Ctrl tap (press and release, no other key): mic on/off.
- Esc: close (content kept, clipboard updated).
- Any typed character, Backspace, Delete, Ctrl+V, Ctrl+X: stops the mic, then
  applies. Ctrl+V pastes the clipboard into the editor and replaces the
  selection (the clipboard is untouched while the popup is open).
- Ctrl+A / Ctrl+C / arrows: normal editing, mic unaffected.

## History

Below the editor: every closed popup is a fragment, newest first, 100 kept.

- Click a row: inject that fragment at the cursor of the app you were in
  (in a terminal it pastes instead, for safety).
- ✎ loads the fragment back into the editor; ⧉ copies it to the clipboard.

## About

ⓘ in the popup's top-right corner, or `voxclip about`. The Documentation
button shows this file.

## Tuning (~/.config/voxclip/config.json)

All optional — defaults shown:

    {
      "language": "fr",
      "vad": { "silenceMs": 350, "minChunkMs": 300, "rmsFactor": 4.0,
               "minRms": 0.002, "speechMinBlocks": 10 },
      "historyCap": 100
    }

- silenceMs: pause length that ends a fragment. 0 = one fragment per mic
  session (speak, stop, done). Higher = longer fragments.
- rmsFactor / speechMinBlocks: noise gate. Raise rmsFactor (e.g. 5.0) or
  speechMinBlocks (e.g. 14) if the model still hears phantom words in silence;
  lower them if it clips the first word of your sentences.
- The `voxclip: chunk N …ms` lines in the app's terminal output show exactly
  what was sent to the engine — use them when tuning.

## Troubleshooting

- Nothing on the hotkey: is the app running (`make run`, or installed as
  autostart)? `voxclip toggle` in a terminal prints the reason.
- "Engine not found": run `make engine model`.
- Poor recognition: check the chunk lines (chunks under ~300 ms carry no
  context); raise silenceMs.
