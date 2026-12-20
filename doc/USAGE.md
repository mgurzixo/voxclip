# voxclip — usage

Local voice dictation for Linux. Press a hotkey, speak, correct, paste.
Everything runs on your machine: no cloud, no account, no telemetry.

## The flow

1. Press the hotkey (Ctrl+Esc by default — voxclip grabs it itself on X11,
   nothing to configure). The popup opens and the microphone starts — the
   mic button turns red.
2. Speak. Text appears as you pause (each pause of ~0.35 s sends the fragment
   to the engine). French accents and punctuation come from the model.
3. Watch the text settle: every fragment is sent with the last 6 s of audio
   as context, and at each pause the whole session is re-transcribed in one
   pass and replaces the text under your eyes (the first second can look
   rough; it converges). Nothing changes after the popup is closed — what
   you see is what you paste.
4. Correct typos directly: typing any character stops the mic first, lets the
   last fragment land, then applies your keystroke. Your corrections are
   kept: automatic re-transcription stops for the rest of the session.
5. Close: hotkey again, Esc, the window close button, or click anywhere else.
   The popup text goes to the clipboard. Empty popups leave the clipboard alone.
6. Paste with Ctrl+V in the app you were working in.

## Keys

- Bare Ctrl tap (press and release, no other key): mic on/off. Stopping the
  mic this way also triggers a full re-transcription of the session.
- Ctrl+R: re-transcribe the whole session on demand (replaces the editor text).
- Esc: close (content kept, clipboard updated).
- Any typed character, Backspace, Delete, Ctrl+V, Ctrl+X: stops the mic, then
  applies. Ctrl+V pastes the clipboard into the editor and replaces the
  selection (the clipboard is untouched while the popup is open).
- Ctrl+A / Ctrl+C / arrows: normal editing, mic unaffected.

## Buttons

- 🎤 (center of the top band): mic on/off.
- 🗑 (right of the band, next to ⓘ): clear — start over from scratch. Wipes
  the text and the session audio as if the popup had just opened; the mic
  keeps its state. Also `voxclip clear`.

## History

Below the editor: every closed popup is a fragment, newest first, 100 kept.

- Click a row: inject that fragment at the cursor of the app you were in
  (in a terminal it pastes instead, for safety).
- ✎ loads the fragment back into the editor; ⧉ copies it to the clipboard.

## Privacy

Everything stays on your machine. The dictation text lives in the history
file (`~/.local/share/voxclip/history.json`); the audio chunks sent to the
engine are deleted as soon as their transcription lands, and any file left
over from a previous run is wiped at startup. Nothing is ever uploaded.

## About

ⓘ in the popup's top-right corner, or `voxclip about`. The Documentation
button shows this file.

## Tuning (~/.config/voxclip/config.json)

All optional — defaults shown:

    {
      "language": "fr",
      "hotkey": "Ctrl+Escape",
      "vad": { "silenceMs": 350, "minChunkMs": 250, "rmsFactor": 4.0,
               "minRms": 0.002, "speechMinBlocks": 10, "leftContextSec": 6.0 },
      "historyCap": 100
    }

- hotkey: grabbed by voxclip itself on X11 (WM-independent), e.g. "Ctrl+Alt+V",
  "Super+F9", "Shift+F10". "" = no grab (then bind `voxclip toggle` in your
  desktop's shortcuts yourself). If the key is already taken by another
  program, the popup says so — remove that shortcut or pick another key.
  Needs a restart to apply.
- silenceMs: pause length that ends a fragment. 0 = one fragment per mic
  session (speak, stop, done). Fragments can be short: accuracy comes from
  the left context and the full-session re-transcription, not from fragment
  length — lower it (250) for faster text, raise it for fewer fragments.
- leftContextSec: how much previous audio rides along with each fragment.
- rmsFactor / speechMinBlocks: noise gate. Raise rmsFactor (e.g. 5.0) or
  speechMinBlocks (e.g. 14) if the model still hears phantom words in silence;
  lower them if it clips the first word of your sentences.
- The `voxclip: chunk N …ms (+Xs ctx)` lines in the app's terminal output show
  exactly what was sent to the engine — use them when tuning.

## First run

Without the speech model, voxclip starts anyway and asks: "needs its speech
model (one-time download)". **Download** is the default button (Enter);
about 488 MB into `~/.local/share/voxclip/models`, a few minutes, progress
shown in the dialog. Abort (or closing the dialog) quits voxclip; it will
ask again next time.

## Troubleshooting

- Nothing on the hotkey: is the app running (`make run`, or installed as
  autostart)? `voxclip toggle` in a terminal prints the reason.
- "Hotkey … not grabbed": another program owns that key. Remove its shortcut
  or set another `"hotkey"` in the config (restart voxclip after).
- "Engine not found": run `make engine model`.
- Rough text at the very start of a dictation: normal — the first fragment has
  no context yet; the re-transcription at the first pause fixes it. If the
  text never settles, press Ctrl+R to force a full pass.
- A wrong fragment you do not want to fix: 🗑 clears the session and you
  start over.
