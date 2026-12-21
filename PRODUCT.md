# TabScribe product goal

## Founder request (verbatim)

> Let me give you more context about the product's goal, and keep it in the repo for reference as well: The goal of the product is a focused and minimal live transcript extension that people can use to copy text from current tab meeting transcript and ask AI about it, and also download the whole transcript at the end.
>
> So with this in mind, for example the find feature is not useful. Considering this, make UI/UX adjustments

## Core workflow

1. Open TabScribe on the current meeting tab and start live transcription.
2. Read the incoming text without interrupting the meeting or losing a selection.
3. Select a relevant passage, copy it, and paste it into the user's chosen AI chat.
4. Each recording is saved in History, in the user's browser. Download a whole
   session's transcript as a text file from there.

## Design decisions derived from that goal

- Keep the live transcript dominant, with Medium (15px) text by default and a
  compact 13px control panel. Visible controls must support capture, selection/copy, or
  full-transcript download—not a general document-reading app.
- Use the same color for incoming and finalized speech: white transcript text in
  dark mode and dark text in light mode. Preserve punctuation, embedded newlines,
  and the original line-by-line layout with spacing between recognition results.
  A consistent text color does not mean flattening the transcript into one paragraph.
  Keep speech arriving while text is selected, including while the mouse button is
  still held, so a user can press at the start of a sentence, wait for the speaker
  to finish it, and drag to its end. Never move the start of the user's selection:
  edit changed lines in place, keep that line in view while following new speech,
  and hold corrections to earlier lines until the selection clears.
- Enable native automatic punctuation when the browser supports it. Keep the
  recognition privacy setting unchanged, and do not add guessed punctuation or
  a separate cloud-processing step. Older browsers must still transcribe.
- Do not include Find, transcript search, or document-management controls. Their
  absence is intentional, not a missing roadmap feature. History, which the
  founder asked for after this request, lists recorded sessions with Download and
  Delete only; it is not a library with search, renaming or folders.
- Show the user's own speech live only behind an on-screen **You** toggle, off
  by default. The founder: “have a toggle on the screen that shows/hides the
  transcript of what the user is saying to the microphone real time as well, and
  keep it off by default”. Lines are labelled `You:` and `Meeting:`, the labels
  the saved file already uses. The toggle changes the screen only; the saved file
  is the same either way.
- Keep History local. The founder: “I want the history to be local on the user's
  browser”. Sessions stay in the browser profile's extension storage, are never
  synced or uploaded, and are removed when TabScribe is uninstalled.
- Do not add an embedded AI client, provider picker, API-key setup, automatic upload,
  or an “Ask AI” button unless the founder separately requests an integration.
- Copying uses text selection, with default-on select-to-copy and native Ctrl+C;
  there is no separate Copy button. Download, in History, always means a whole
  session's transcript, even while a passage is selected, and clears nothing.
  Because an anchor click cannot prove the file reached disk, its feedback says the
  download was requested rather than claiming the file is safe.
- Keep default-on select-to-copy and the separate optional short “Copied” toast.
  Copy confirmation must not replace recognition status or flash the transcript.
- Keep occasional settings behind the gear. Theme, reading size, language, and
  ergonomic preferences must not clutter the main view. Keep one row of
  controls: capture at the left; You, screen-only Clear and History at the
  right. After trying a separate capture row with tabs, the founder kept this
  layout: “Seeing it in action, I like our minimal layout better for our
  usecase.” History takes the transcript's place while open rather than
  squeezing it. Download and Delete live on each session in History: Delete
  acts at once and is backed by Undo, and the session being recorded cannot be
  deleted until Stop.
- Before any transcript exists, show the source tab's title and site in a visible
  box, with independent capture-connection and audio-activity status. Audio activity
  does not prove that speech was detected. Include the close-TabScribe, reload-tab,
  reopen-TabScribe workaround when speech is playing but no text appears. Hide the
  box once text arrives; clearing the view alone must not suggest capture failed.
- Preserve selection-safe updates, audible tab playback, remembered window size,
  and the on-device-only default. No model-ready/Done banner.
- Keep the Window/Sidebar text label at every supported width. Do not hide that
  word to fit the toolbar; reduce spacing or hide the decorative icon instead.
- Keep a quiet way back to the live end after selecting or reviewing older text,
  without covering the words the user is trying to copy.

## Acceptance criteria for future UI changes

A change should make starting, reading, copying a useful passage, or downloading the
whole meeting simpler or more reliable. If it does not, leave it out. Verify real
clipboard and downloaded-file contents, not only labels or button clicks. Preserve
privacy and audio-capture behavior unless a change is explicitly scoped and tested.
