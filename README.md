# TabScribe

Focused live meeting transcription from the current Chrome tab. Copy a passage
into your chosen AI chat, then download the full transcript when the meeting ends.
Use the side panel or move it into a separate window.
The tab stays audible; no microphone is needed. Chrome 150+ is required for
on-device recognition. The product's scope and the founder's verbatim goal are
recorded in [`PRODUCT.md`](PRODUCT.md).

## Install and start

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select this repository's `extension/` directory.
3. Pin TabScribe and open your meeting tab.
4. Click TabScribe's **toolbar icon** on that tab, then press **Record**.

The toolbar click grants access to that tab. Opening the extension page directly
or through Chrome's generic side-panel menu does not grant audio capture access.
After changing the source, reload the extension at `chrome://extensions` and
reopen its panel. Save any transcript before reloading.

Chrome can keep the **old background worker running** after a reload, so the
panel from the new files ends up talking to a worker from the old ones. TabScribe
detects that and says *"TabScribe was updated but Chrome is still running the
old version"* in the status line. If you see it, reload once more at
`chrome://extensions`, or restart Chrome.

## Reading and controls

The panel has a capture row at the top, **Transcript** and **Settings** tabs,
and the transcript with its own bar of actions. Each control has a tooltip and an
accessible name; none carries its meaning in colour alone.

- **Capture row:** **Record**, the title of the tab being transcribed, and
  **Window**. While speech recognition is listening, a red **LIVE** badge sits
  above the title. A long title is shortened; its tooltip has it whole.

- **Source tab:** while the transcript is empty, a bordered box identifies the
  captured tab and its site. It distinguishes connected capture, detected audio,
  silence, and paused or disconnected audio. Detected audio is not proof of speech.
  Once recognition is listening, it adds a workaround for speech that plays without
  producing text: try closing TabScribe, reloading the tab, and then opening
  TabScribe again. The box disappears once text arrives.
- **Record:** one toggle. Press to start, press again to stop. Stopping keeps the
  text for copying or saving, and starting again appends a new session instead of
  overwriting the previous one.
- **Clear screen:** empties what is on screen **without removing anything from the
  transcript**. A line above the transcript reports how much is hidden and offers
  **Show** to bring it back; **Download still writes everything**. This is the
  opposite of **Delete transcript**, the red control at the far right, which does
  remove the text from the saved file.
- **Microphone status:** whether your own voice is being saved — off, ready,
  recording, blocked, or not yet permitted. In that last state it is a button, and
  pressing it opens the page that can ask for permission.
- **Window:** moves the transcript into a pop-out and closes the sidebar.
  If recognition was running, it resumes there. Window size is remembered.
- **Settings:** a tab of its own. It replaces the transcript while open rather
  than squeezing it, and scrolls in a short window. The **Transcript** tab or
  Escape returns to the transcript; TabScribe always opens on the transcript.
  The arrow keys move between the tabs. Each row of controls stays on one line
  down to 280px.
- The bar above the transcript shows the recognition status, the microphone
  status, Download, Clear screen and Delete. There is no footer. Cloud
  recognition, when enabled, says so on its own line under the capture row.
- **Auto-scroll:** follows new text only while you are at the bottom. Scroll up to
  read history; **Back to live** returns you without covering transcript text or
  changing your auto-scroll preference.
- **Copying:** selecting a passage copies it by default; native **Ctrl+C** also
  works. There is no separate Copy button. The independent **Copy toast** toggle
  controls the brief “Copied” confirmation for select-to-copy. Copying does not
  replace recognition status. Paste the passage into your own AI chat;
  TabScribe does not send transcripts to an AI provider.
- **Download:** always downloads the entire transcript as a plain-text `.txt` file,
  even with text selected, with timestamps if enabled. Downloading also clears the
  transcript, so one press ends a meeting: the file is requested and the panel is
  ready for the next one. The file is named by local date and time, for example
  `transcript-2026-10-03-14-05-09.txt`. **Undo** appears afterwards with that
  requested name and restores the text until the view is closed — TabScribe
  cannot verify the file reached disk, so check Chrome’s downloads before closing.
- **Your transcript survives closing either view.** It is saved continuously and
  restored the next time you open TabScribe, so closing the side panel, closing
  the pop-out window, or closing the browser does not lose the meeting. It is
  kept in browser session storage, not written to disk, and is discarded when
  Chrome fully exits, so **download before you quit Chrome**.
- **One control switches between the two views.** In the sidebar it reads
  **Window** and pops out; in the window it reads **Sidebar** and moves back,
  closing the window as it goes. Recording, the microphone, and the transcript
  are handed to the receiving view, which acknowledges the restored transcript
  before the source closes. Recognition restarts there, so a brief gap is possible.
  On failure, the source stays open and attempts to resume; if that also fails,
  it keeps the text and reports the reason.
  Closing the pop-out with the window's own close button does *not* reopen the
  sidebar — Chrome only allows that from a click — so use **Sidebar** to switch
  back, or the toolbar icon to reopen the panel. There is no close prompt in
  either direction. Autosave is a recovery aid, not a disk backup. The Download
  control stays highlighted while text has no independently verified saved copy.
- **Include my microphone in the saved file** (on by default): also transcribes
  your own speech and merges it into the **downloaded file only**. It is never
  shown in the live transcript and never included in copied passages. See below.
- **Delete transcript** (the red control at the far right, separated from Clear
  screen by a divider): asks before deleting text that is not on disk.
  **Download first** saves the file and clears the transcript in one action, which
  answers the question. Or choose **Delete** to discard it without saving.
  TabScribe does not have downloads permission and cannot verify file completion
  or cancellation, so check Chrome’s downloads before closing the view — **Undo**
  is the only way back. Delete removes the text, including the current utterance,
  and keeps listening. Undo restores the cleared text before anything received
  since.
  Only the most recent clear is recoverable; recovery is held in this view's memory
  until used, dismissed, replaced by another clear, or the view is closed.

Settings include spoken language, on-device mode, timestamps, auto-scroll,
select-to-copy, copy toast, System/Light/Dark appearance (Dark by default), and
transcript text size: Very small (11px), Small (13px), Medium (15px, the default),
Large (17px), and Very large (19px). Existing saved text-size choices are preserved
on update. A saved System appearance from an earlier version, which was the old
default, becomes Dark once; System chosen afterwards is kept.
Speech retains its punctuation and line breaks, with white text in dark mode and
dark text in light mode. Each recognition segment keeps its own line and spacing;
incoming speech has the same color as finalized text. Speech keeps arriving
while you select, even with the mouse button held: press at the start of a
sentence, wait for the speaker to finish, then drag to its end. While the
button is held, the view follows new speech without scrolling the start of
your selection out of view. Corrections to lines before the selection wait
until it clears.
On Chrome 151 or later, native automatic punctuation is enabled for both meeting
and microphone speech. Punctuation follows the speech engine's interpretation of
the selected language; it is not guaranteed to be perfect. It uses the same
on-device setting as recognition, without a separate AI service. Older Chrome
versions still transcribe, but do not gain automatic punctuation from this update.
Preferences and the pop-out size are stored on this device, not synced to other
machines. Language and recognition mode apply to the next Start; a microphone
added during a recording uses that recording's settings. While listening, the
status names the language only when it is not English. A Cloud badge
appears only when recognition is not on-device.

## Privacy and first-run download

### Your own microphone (optional)

The tab carries every voice except yours. Turning on **Include my microphone in
the saved file** transcribes your microphone in parallel and merges it into the
file written by **Download**, labelled `You:` against `Meeting:`.

- It is **on by default**, and needs a one-time permission. A side panel cannot
  show Chrome's microphone prompt at all, so TabScribe uses a normal tab, which
  can. **That tab opens by itself the first time the extension is installed** —
  allow it once and the panel uses the microphone from then on, in every meeting,
  with no further prompts.
- The tab opens **once**, on first install only. It does not come back when Chrome
  restarts, when the extension updates or is reloaded, or if the microphone was
  already allowed or blocked. If you dismissed it, **Allow microphone…** in
  Settings opens it again on demand.
- Until that grant exists, TabScribe simply does not use the microphone. It never
  asks in the panel, because a request there is refused without ever showing you
  a prompt — which would look like a refusal you never made.
- Popping out into a window resumes the **meeting** transcript immediately but
  not the microphone: that resume is automatic, not a click. Press Stop then
  Start in the window to include your microphone there.
- If you say no, or dismiss the prompt, or have no microphone, **the meeting
  transcript is completely unaffected** — same live text, same saved file. The
  reason is reported next to the option, never as a recognition error, and the
  option stays ticked so a one-off problem does not disable it forever.
- Untick it if you would rather not be asked at all.
- It **never appears in the live transcript** and is never part of Copy. Two
  independent recognizers give no reliable relative ordering, so showing them
  interleaved live would imply an accuracy this cannot deliver. In the file the
  turns are ordered by each segment's elapsed time from the start of the session,
  which is good enough to read but is not sample-accurate turn-taking.
- Your microphone is **never played back** through the speakers, and echo
  cancellation is on so the meeting's own audio is not transcribed twice.
- If the microphone is refused, missing, busy, or fails at any point, the panel
  says which of those happened and stops retrying for that session; **the meeting
  transcript is unaffected**. Nothing about tab capture, recognition, or the live
  view depends on this feature.
- **Clear** discards captured microphone text along with the transcript, and
  **Undo** does not bring it back: restoring text you cannot see on screen into a
  file would be worse than losing it.
- With the option on but nothing heard, the saved file is byte-for-byte the
  meeting transcript.

**On-device only** is enabled by default. Chrome may need a one-time speech-model
download, roughly 300 MB per language. The first-run notice offers **Download now**,
which fetches the model on its own so a meeting does not start behind a
several-minute install; pressing Record downloads it automatically too. The notice
shows elapsed time and an indeterminate bar because Chrome does not expose a
download percentage. Once the model is ready, the notice disappears—there is no
“Done” banner.

Turning off **On-device only** uses Chrome's cloud recognition and sends audio to
Google's speech service. It applies at the next recording; no cloud fallback
happens automatically, and nothing switches you to the cloud on your behalf.
The extension UI has no remote fonts, analytics, or scripts.
Transcripts are kept in memory; pop-out handoff temporarily uses session storage.
Use Download before closing the view. Preferences persist; transcript history does not.

## Chrome version and failures

The manifest declares **Chrome 139** as the API-level minimum, based on the
on-device speech APIs. This is not an end-to-end certification of every Chrome
139+ build or platform. The current Linux regression environment uses Chrome
151.0.7922.137. On-device recognition also needs a supported language model.
`sidePanel.close()` is optional (Chrome 141+); failure leaves the old view open.

The reported “Stopped right after start” on Chrome 150 was not diagnosed: both
Chrome’s version and its running process changed before it worked. A bare
“Stopped” could hide several different errors. TabScribe now preserves the
actual recognition code, the failed attempt’s language/mode, and a suggested
next step. `language-not-supported` alone does **not** prove a missing model.

If TabScribe reports a panel/background version mismatch, download and verify
any transcript before reloading the extension at `chrome://extensions` or
restarting Chrome. Neither action is a substitute for saving important text.

See [error handling and verification](docs/error-handling.md) for the audited
failure boundaries, test coverage, recovery behavior, and remaining limits.

## Development and verification

`main` preserves the pre-redesign source; `uiux` is the focused compact UI.
These are local branches. This task did not publish a repository or update the rd
fleet. Fleet tooling is documented separately in [`deploy/README.md`](deploy/README.md).

Run Chrome tests only on a private virtual display and isolated test profiles:

```bash
DISPLAY=:191 python3 probe/run_regressions.py
```

The runner starts with the Node unit tests (no display needed), then the browser
suites. To run just the unit tests:

```bash
cd probe && node --test *.test.mjs
```

Start your own Xvfb on that display first; the runner deliberately refuses common
user-display numbers. It runs tests serially because audio fixtures share port 8899.
Full logs and exact exit codes go to `artifacts/uiux/`. The known audio scripts
are scored by word error rate, not by visual inspection. UI fixture tests are
separate from real speech-recognition tests. `probe/focus_test.py` tests the core
meeting-to-copy-to-download flow against real clipboard and file contents.

### What the accuracy numbers do and do not cover

The suite scores **96.3%** and **100.0%** word accuracy. Those numbers come from
two synthesised single-speaker clips: clean speech, one voice, no crosstalk, no
call-codec compression, no packet loss.

**TabScribe has never been scored on a real meeting.** Multiple speakers talking
over each other, compressed conference audio, and varying microphone quality are
all harder than the fixtures, and none of them are represented here. Treat the
numbers as a regression signal — they catch the transcription pipeline breaking —
not as a prediction of what a live Zoom or Meet call will produce.

Closing that gap needs real multi-speaker audio with a known reference script;
`probe/wer.py` will score anything you point it at.

## Versioned releases and Web Store updates

1. Increase `version` in `extension/manifest.json` above the version currently
   published in the Chrome Web Store, and record the changes in `CHANGELOG.md`.
2. Run the regression suite and `python3 probe/package_test.py`.
3. Run `python3 make-package.py` from verified, committed source. It creates
   `artifacts/releases/<version>/` containing:
   - `tabscribe-webstore-<version>.zip`: upload this file to the **existing** Web
     Store listing. `manifest.json` and the runtime files are at the archive root.
   - `tabscribe-extension-<version>.zip`: a wrapped folder for Load unpacked.
   - `tabscribe-source-<version>.zip`: the source and tests for that release.
   - `package-report.json`: version, Git state, file counts, and SHA-256 hashes.
4. Upload the Web Store ZIP as a new package, submit it for review, and publish
   when approved. The Web Store handles updates for Store-installed copies;
   unpacked copies still require manual replacement and reload. No custom update
   server or additional extension permissions are needed.

Builds compare every archive entry against the source snapshot. Identical input
produces identical ZIP bytes. A release cannot be overwritten with different
content; use a new version instead. Earlier packages remain intact.

For a reviewed working-tree build without a commit, pass `--allow-dirty`. The
report records that it contains uncommitted changes. Only tracked files are
included by default; add `--include path/to/new-file` for each new source file
that has not been staged. Unrelated untracked files are not swept into a release.

See [`probe/README.md`](probe/README.md) for the older probes and invocation
constraints, and [`docs/uiux.md`](docs/uiux.md) for this branch's changes.
