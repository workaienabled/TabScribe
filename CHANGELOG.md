# Changelog

## Unreleased

- With TabScribe open in two windows, one window writes each recording: the
  one that shows it. TabScribe opened in a second window starts empty rather
  than take the recording over from its recovery copy, and a session in
  History can be deleted only in the window that shows it, or once that window
  is closed. A second window could otherwise overwrite newer text in History,
  or write back a session deleted in the other.
- Pressing Stop while someone is speaking no longer cuts the last line down to
  its first few words. Chrome 159 answers that Stop with a shortened final
  result; the text already shown is now kept.
- A recording continued after switching between the side panel and the window,
  or after reopening the panel, keeps its order in the saved file. With your
  microphone included, the lines recorded after the switch were mixed in among
  the earlier ones, and timestamps started again at 00:00.
- Keep the transcript updating while text is selected, including while the mouse
  button is held, so a selection can be extended to the end of a sentence that is
  still being spoken. The start of the selection stays where it was pressed.
- Dark is the default appearance, in near-black tones that are easier on the eye,
  with wider side margins. Transcript text size and line spacing are unchanged.
  A saved System appearance, the previous default, becomes Dark once; Light and
  System remain available.
- Each recording, from Record to Stop, is saved as a session in History, which
  a new button at the right of the toolbar opens in place of the transcript.
  History is kept in this browser until you delete it; it is never synced or
  uploaded. Each session has Download and Delete, with Undo. The toolbar no
  longer has Download or Delete, Download no longer clears the screen, and
  Delete no longer asks first. Record after Stop starts a new session on an
  empty screen. The extension now requests `unlimitedStorage`, which adds no
  install warning, so long meetings fit in History.
- A **You** toggle beside Clear screen shows your own speech live, each line
  labelled `You:` or `Meeting:`, so a copied passage says who spoke. It is off by
  default and remembered, and turning it on also turns on the microphone setting.
  The saved file is the same either way.

## 1.0.2

- Restore the original line-by-line transcript layout and spacing between speech
  segments, including embedded newlines when selecting and copying a passage.
- Enable Chrome's native automatic punctuation for meeting and microphone speech
  when supported (Chrome 151+), without changing the on-device privacy setting.
  Older versions continue transcribing without this option.
- Retain the Medium default, white text in dark mode, and selection-safe updates
  from 1.0.1.

## 1.0.1

- Make Medium (15px) the default transcript size, with Very small (11px), Small
  (13px), Large (17px), and Very large (19px) alternatives. Preserve existing
  saved size choices.
- Display speech as one continuous text block. Incoming and finalized speech use
  the same color: white in dark mode and dark text in light mode.
- Hold text corrections that would move a selected passage, and pause rendering
  during pointer selection without pausing recognition or autosave.
- Explain tab-audio capture conflicts with recovery steps and retry briefly during
  a view handoff while the previous capture is being released.
- Produce versioned Web Store, unpacked-extension, and source packages with
  checksums. Keep prior release files rather than replacing them.
