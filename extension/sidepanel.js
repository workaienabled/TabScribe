/**
 * TabScribe side panel controller.
 *
 * The side panel is the right home for this: it survives tab switches, and it can
 * hold a live MediaStream, which a service worker cannot.
 *
 * Rendering is incremental, and that is load-bearing rather than an optimisation.
 * Recognition fires several events per second; rebuilding the transcript container on
 * each one destroys and recreates every DOM node, which silently drops whatever the
 * user had selected. So:
 *
 *   - each transcript segment owns one persistent DOM node, reused for its lifetime;
 *   - a node is touched only when its own text actually changed, which means
 *     finalised text is never mutated again;
 *   - a changed line is edited word by word in place (text-edit.js), so a
 *     selection that starts or ends inside it keeps its characters;
 *   - speech keeps arriving while text is selected, even with the mouse button
 *     still held, so a selection can be extended to the end of a sentence that
 *     is still being spoken. Only corrections to lines before the selection
 *     wait until it clears, because they would move the selected passage.
 */
import { Transcriber, TranscriptStore, buildAudioGraph, formatClock } from './transcriber.js';
import { applyText } from './text-edit.js';
import * as prefs from './prefs.js';
import { MicTranscriber, mergeTranscripts, MIC_MESSAGES, MIC_LABEL, TAB_LABEL, stopStream } from './mic.js';
import { CaptureInfo } from './capture-info.js';
import * as history from './history.js';

const el = {
  record: document.getElementById('recordBtn'),
  clearScreen: document.getElementById('clearScreenBtn'),
  hiddenNotice: document.getElementById('hiddenNotice'),
  hiddenCount: document.getElementById('hiddenCount'),
  showHidden: document.getElementById('showHiddenBtn'),
  micStatus: document.getElementById('micStatusBtn'),
  you: document.getElementById('youBtn'),
  cloudWarning: document.getElementById('cloudWarning'),
  undoBar: document.getElementById('undoBar'),
  undoLabel: document.getElementById('undoLabel'),
  undoClear: document.getElementById('undoClearBtn'),
  undoDismiss: document.getElementById('undoDismiss'),
  popout: document.getElementById('popoutBtn'),
  lang: document.getElementById('langSel'),
  localOnly: document.getElementById('localOnly'),
  timestamps: document.getElementById('tsToggle'),
  autoscroll: document.getElementById('autoscroll'),
  selectToCopy: document.getElementById('selectToCopy'),
  copyToast: document.getElementById('copyToast'),
  includeMic: document.getElementById('includeMic'),
  micHint: document.getElementById('micHint'),
  micGrant: document.getElementById('micGrantBtn'),
  prefsBtn: document.getElementById('prefsBtn'),
  historyBtn: document.getElementById('historyBtn'),
  transcriptView: document.getElementById('transcriptView'),
  historyView: document.getElementById('historyView'),
  historyList: document.getElementById('historyList'),
  historyEmpty: document.getElementById('historyEmpty'),
  historyItem: document.getElementById('historyItemTemplate'),
  theme: document.getElementById('themeSel'),
  fontSize: document.getElementById('fontSizeSel'),
  prefsPanel: document.getElementById('prefsPanel'),
  toast: document.getElementById('toast'),
  actionLog: document.getElementById('actionLog'),
  transcript: document.getElementById('transcript'),
  jumpLatest: document.getElementById('jumpLatestBtn'),
  empty: document.getElementById('emptyHint'),
  captureHelp: document.getElementById('captureHelp'),
  status: document.getElementById('status'),
  issues: document.getElementById('issues'),
  dot: document.getElementById('dot'),
  target: document.getElementById('target'),
  modelPanel: document.getElementById('modelPanel'),
  modelIcon: document.getElementById('modelIcon'),
  modelTitle: document.getElementById('modelTitle'),
  modelBody: document.getElementById('modelBody'),
  modelState: document.getElementById('modelState'),
  modelElapsed: document.getElementById('modelElapsed'),
  modelHint: document.getElementById('modelHint'),
  modelActions: document.getElementById('modelActions'),
  downloadModel: document.getElementById('downloadModelBtn'),
  retryModel: document.getElementById('retryModelBtn'),
};

const captureInfo = new CaptureInfo({
  box: el.empty,
  title: document.getElementById('captureTabTitle'),
  site: document.getElementById('captureTabSite'),
  audio: document.getElementById('captureAudio'),
});

// This same document serves both the side panel and the pop-out window; ?view=window
// marks the latter. Only one capture per tab is possible (verified: a second
// getMediaStreamId on an already-captured tab fails with "Cannot capture a tab with
// an active stream"), so popping out is a handoff rather than a second view.
const IS_WINDOW = new URLSearchParams(location.search).get('view') === 'window';
if (IS_WINDOW) {
  document.body.classList.add('view-window');
  document.title = 'TabScribe';

  // Remember how the user sized this window, so the next pop-out matches.
  // Debounced: a resize drag fires continuously, and each write would hit
  // storage and broadcast an onChanged to the other view.
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      // Ignore a minimised or collapsed window; restoring those dimensions
      // later would open an unusable sliver.
      if (window.outerWidth < 200 || window.outerHeight < 200) return;
      prefs.set({ windowWidth: window.outerWidth, windowHeight: window.outerHeight });
    }, 600);
  });
}

let transcriber = null;
// Optional (on by default) and deliberately isolated: see mic.js. Constructed on
// the first Start that requests a stream, so the instance can own the in-flight
// request and release it if the user changes their mind.
let mic = null;
// Set when the microphone failed this session, so Start does not re-prompt on
// every press. Cleared when the user toggles the option or reloads the panel.
let micBlocked = false;
// Whether the microphone grant already exists for this extension's origin. The
// panel cannot create it — see mic-permission.html — so it only reads it.
let micGranted = false;
let graph = null;
let stream = null;
let targetTabId = null;
// Capture is armed as soon as the panel opens, not when Start is pressed.
//
// Two reasons, both measured:
//  - The activeTab grant that authorises tabCapture comes from the user's click on
//    the toolbar action. It does not survive slow work in between.
//  - chrome.tabCapture.getMediaStreamId() returns a short-lived, single-use id. On a
//    first run the on-device model download takes minutes, by which time a stream id
//    minted earlier has expired.
// Opening the stream immediately sidesteps both. Start/Stop then only control
// recognition, and the audio graph keeps the tab audible the whole time.
let armed = false;
// Set once this document has handed the tab over to the pop-out window. Recognition
// shutdown is asynchronous: stop() resolves before the recognizer's own 'end' event
// arrives, and that late event would otherwise overwrite the hand-off message with
// "Stopped." and re-enable controls this document no longer owns.
let handedOff = false;

/**
 * The message protocol this document was built against. Must match the
 * worker's PROTOCOL_VERSION in background.js; bump both together.
 *
 * Chrome can keep an old service worker alive across an unpacked reload, so a
 * panel from the new files may be talking to a worker from the old ones. That
 * worker answers the messages it knows and returns undefined for the rest, and
 * nothing errors: the failure shows up later, somewhere else, looking like a
 * different bug. A stale worker stopped a live meeting mid-switch this way,
 * through four fixes to the switch itself. So the mismatch is detected once,
 * at startup, and said out loud.
 */
const PROTOCOL_VERSION = 5;
const receiverId = crypto.randomUUID();
window.PROTOCOL_VERSION = PROTOCOL_VERSION;
let workerStale = false;

/** True when a reply came from a worker that predates this document. */
function replyIsStale(reply) {
  return !reply || typeof reply !== 'object' || reply.workerVersion !== PROTOCOL_VERSION;
}

/** A dead message channel must not leave a control disabled forever. */
async function workerRequest(message) {
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`TabScribe's background service did not answer ${message.type}. Keep this view open and retry.`)), 25000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

const STALE_WORKER_MESSAGE =
  'TabScribe was updated but Chrome is still running the old version. '
  + 'Reload the extension at chrome://extensions, or restart Chrome.';

function noteStaleWorker(where, reply) {
  workerStale = true;
  switchLog('STALE WORKER detected', {
    at: where,
    expected: PROTOCOL_VERSION,
    got: reply && typeof reply === 'object' ? (reply.workerVersion ?? 'unversioned') : String(reply),
  });
}

// How long the side panel will wait for a hand-off the window has ANNOUNCED.
// This is a ceiling on a wait that normally ends the moment the snapshot lands,
// not a guess at how long a teardown takes — it only has to outlast the slowest
// plausible recognizer flush.
const SWITCH_HANDOFF_WAIT_MS = 20000;

/**
 * A step-by-step record of the last view switch, kept in session storage so it
 * survives the document swap the switch itself causes. Four attempts at fixing
 * "recording stops when I switch back" each fixed a cause the harness could
 * reproduce and missed the one the user hit; this exists so the next report can
 * carry facts. Read from the gear panel, under "Last view switch".
 */
const SWITCH_LOG_KEY = 'switchLog';
const SWITCH_LOG_MAX = 40;
const docTag = IS_WINDOW ? 'window' : `panel:${Math.random().toString(36).slice(2, 6)}`;

async function switchLog(step, detail) {
  const line = `${new Date().toISOString().slice(11, 23)} ${docTag} ${step}`
    + (detail ? ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '');
  try {
    const stored = await chrome.storage.session.get(SWITCH_LOG_KEY);
    const lines = Array.isArray(stored[SWITCH_LOG_KEY]) ? stored[SWITCH_LOG_KEY] : [];
    lines.push(line);
    await chrome.storage.session.set({ [SWITCH_LOG_KEY]: lines.slice(-SWITCH_LOG_MAX) });
  } catch (e) { /* logging must never break the thing it logs */ }
}

async function switchLogReset(step) {
  try { await chrome.storage.session.set({ [SWITCH_LOG_KEY]: [] }); } catch (e) { /* ignore */ }
  await switchLog(step);
}

// Deliberately no on-screen renderer. The record below is kept — it costs one
// session-storage write per step and is what the regression suites read — but
// it is developer output, and this panel is meant to be minimal. Read it with:
//   chrome.storage.session.get('switchLog')
// from the panel's devtools console.

let armingPromise = null;
function armCapture(options = {}) {
  if (!armingPromise) armingPromise = armCaptureAttempt(options).finally(() => { armingPromise = null; });
  return armingPromise;
}

async function armCaptureAttempt({ retries = 0 } = {}) {
  if (armed && stream?.getAudioTracks().some(t => t.readyState === 'live') && graph?.track.readyState === 'live') return { ok: true };
  await teardown();
  try {
    const res = await workerRequest({ type: 'GET_STREAM_ID', tabId: targetTabId });
    // The worker returns Chrome failures as replies, not rejected promises.
    // Route this conflict through the same retry and recovery message as a
    // getUserMedia exception; leave other reply flags (needsInvocation) intact.
    if (!res?.ok && /active stream/i.test(res?.error || '')) throw new Error(res.error);
    if (!res?.ok) return res || { ok: false, error: 'no response from background' };

    targetTabId = res.tabId;
    targetTitle = res.title || `tab ${res.tabId}`;
    refreshRecordTitle();
    void captureInfo.setTarget(targetTabId, targetTitle);

    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: res.streamId,
        },
      },
    });

    const tracks = stream.getAudioTracks();
    if (tracks.length === 0) {
      throw new Error('That tab is not producing audio.');
    }

    // Route through an AudioContext: restores tab playback (tabCapture mutes it)
    // and keeps frames flowing so the recognizer can flush trailing segments.
    graph = buildAudioGraph(stream, { monitor: true });

    const capturedStream = stream;
    tracks[0].addEventListener('ended', () => {
      if (stream !== capturedStream || switching || handedOff) return;
      armed = false;
      void stop({ reason: 'Tab audio ended (the tab closed, navigated, or stopped sharing). The transcript is kept. Click the toolbar icon on the meeting tab, then press Record.' });
    });

    armed = true;
    captureInfo.connect(stream, graph.ctx);
    return { ok: true };
  } catch (e) {
    const message = String(e && e.message ? e.message : e);
    const captureBusy = /active stream/i.test(message);
    // Chrome permits only one tab capture, including other extensions. During
    // our own handoff the old view may still be releasing it, so callers on
    // that path request a brief, bounded retry. Do not stop somebody else's
    // capture or tell the user which view owns it: this error cannot identify it.
    if (retries > 0 && captureBusy) {
      await new Promise((r) => setTimeout(r, 400));
      return armCaptureAttempt({ retries: retries - 1 });
    }
    await teardown();
    if (captureBusy) console.warn('TabScribe tab capture:', message);
    return { ok: false, captureBusy, error: captureBusy
      ? "Error: This tab's audio is already being captured by another process. "
        + 'Try closing the extension, reloading the page, and reopening the extension.'
      : message };
  }
}

// Independent failures stay visible until that operation succeeds. Recognition
// events must not erase an unsaved-data warning, nor should Copy erase a speech error.
const issues = new Map();
function showIssue(key, message = '') {
  if (message) issues.set(key, message);
  else issues.delete(key);
  el.issues.replaceChildren(...Array.from(issues, ([source, text]) => {
    const p = document.createElement('p');
    p.dataset.source = source;
    p.textContent = text;
    return p;
  }));
  el.issues.hidden = issues.size === 0;
}

function reportUnexpected(error) {
  showIssue('unexpected', `An unexpected extension error occurred: ${error?.message || error || 'unknown error'}. The transcript is kept. Select text and press Ctrl+C, or download it from History before reopening TabScribe.`);
}
// Last resort for an unanticipated browser callback, not a substitute for the
// operation-specific handlers below. Leave the original error in DevTools too.
window.addEventListener('unhandledrejection', event => reportUnexpected(event.reason));
window.addEventListener('error', event => reportUnexpected(event.error || event.message));

function setStatus(text, isError = false) {
  // Once handed off, this document's story is fixed: it no longer owns the tab, and
  // late asynchronous events must not rewrite the message explaining that.
  if (handedOff && !isError) return;
  el.status.textContent = text || '';
  el.status.classList.toggle('error', !!isError);
}

function setState(state) {
  el.dot.dataset.state = state;
  // The dot rides in the control row now, and only appears when it says
  // something: an always-grey dot next to an idle Record button is noise.
  el.dot.hidden = (state === 'idle');
  // The reload workaround is for recognition that is listening yet produces no
  // text. Before Record, and while a model is still preparing, missing text is
  // expected, so the advice would send people to reload for nothing.
  el.captureHelp.hidden = state !== 'listening';
  updateModeSummary();
  refreshRecordTitle();
}

/**
 * The Record tooltip keeps the source name available after the empty-state
 * capture information disappears. The separate warning discloses cloud mode.
 */
let targetTitle = '';

function refreshRecordTitle() {
  const recording = el.record.getAttribute('aria-pressed') === 'true';
  const what = targetTitle ? ` “${targetTitle}”` : ' this tab';
  el.record.title = recording
    ? `Stop transcribing${what}`
    : `Start transcribing${what}`;
}

function updateModeSummary() {
  const active = !!transcriber?.active;
  const local = active ? transcriber.options.processLocally : el.localOnly.checked;
  const lang = active ? transcriber.options.lang : el.lang.value;
  // Cloud recognition uploads audio. The badge that said so lived in the removed
  // title bar, so it becomes its own line rather than disappearing with it.
  el.cloudWarning.hidden = local;
  el.cloudWarning.textContent = active
    ? `Cloud recognition (${langName(lang)}): this tab's audio is sent to Google.`
    : `Cloud recognition (${langName(lang)}): audio will be sent to Google from the next recording.`;
}

/* ---------------------------------------------------------------- selection */

/** The live selection, but only if it actually lies inside the transcript. */
function transcriptSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const anchor = range.commonAncestorContainer;
  if (!el.transcript.contains(anchor) && anchor !== el.transcript) return null;
  return sel;
}

function selectionDependsOn(sel, node) {
  for (let i = 0; i < sel.rangeCount; i += 1) {
    try {
      const range = sel.getRangeAt(i);
      // Earlier text can change row heights and move the selected passage.
      if (range.intersectsNode(node) || range.comparePoint(node, 0) === -1) return true;
    } catch (e) { /* detached node */ }
  }
  return false;
}

/** A row that ends before the selection starts: changing it moves the passage. */
function rowBeforeSelection(sel, node) {
  for (let i = 0; i < sel.rangeCount; i += 1) {
    try {
      const range = sel.getRangeAt(i);
      if (!range.intersectsNode(node) && range.comparePoint(node, 0) === -1) return true;
    } catch (e) { /* detached node */ }
  }
  return false;
}

/**
 * A drag that extends forward, from where the button went down towards newer
 * speech. Following the live end suits it; a backward drag would have the text
 * scrolled out from under the pointer.
 */
function selectingForward(sel) {
  try {
    const start = document.createRange();
    start.setStart(sel.anchorNode, sel.anchorOffset);
    return start.comparePoint(sel.focusNode, sel.focusOffset) >= 0;
  } catch (e) { return false; }
}

/* ---------------------------------------------------------------- rendering */

// segment key -> { row, ts, textNode, text, isFinal, showTs }
const nodes = new Map();
let lastStore = null;
let heldUpdates = false;
let following = true;
let pointerSelecting = false;

// The line a held press began on. Chrome reports the selection as empty after
// the view scrolls under a held button, until the pointer moves again, so this
// row, not getSelection(), marks where the user's passage starts.
let pressRow = null;

el.transcript.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  pointerSelecting = true;
  pressRow = event.target.closest?.('.seg') || null;
});
function endSelectionGesture() {
  if (!pointerSelecting) return;
  pointerSelecting = false;
  pressRow = null;
  if (heldUpdates && lastStore) render(lastStore);
  refreshSelectionUi();
  refreshJumpButton();
}
window.addEventListener('pointerup', endSelectionGesture);
window.addEventListener('pointercancel', endSelectionGesture);
window.addEventListener('blur', endSelectionGesture);

function nearLatest() {
  return el.transcript.scrollHeight - el.transcript.scrollTop - el.transcript.clientHeight < 48;
}

function refreshJumpButton() {
  // Showing the control shortens the transcript from the bottom. Under a held
  // button that puts the pointer at the edge, and Chrome then auto-scrolls the
  // drag past the line where the press began. It appears after the release.
  if (pointerSelecting && el.jumpLatest.hidden) return;
  // Rows drawn from either side: with You on, your own lines alone can fill the view.
  el.jumpLatest.hidden = nodes.size === 0 || nearLatest();
}

el.transcript.addEventListener('scroll', () => {
  following = nearLatest();
  refreshJumpButton();
}, { passive: true });
el.jumpLatest.addEventListener('click', () => {
  // An explicit jump may release a selection; incoming text never does.
  if (transcriptSelection()) window.getSelection().removeAllRanges();
  // Apply the held corrections before measuring the end. Left to the later
  // selectionchange, they would lengthen the text after the jump and, with
  // Auto-scroll off, leave the view short of the live end.
  if (heldUpdates && lastStore) render(lastStore);
  following = true;
  el.transcript.scrollTop = el.transcript.scrollHeight;
  refreshJumpButton();
  el.transcript.focus({preventScroll: true});
});

/* ------------------------------------------------------- You: your own lines */

/** Whether the microphone's lines are shown, labelled, beside the meeting's. */
function showingMic() {
  return el.you.getAttribute('aria-pressed') === 'true';
}

function setShowingMic(on) {
  el.you.setAttribute('aria-pressed', on ? 'true' : 'false');
}

// Microphone lines have keys of their own, apart from the meeting's.
const MIC_KEY = 'you:';

// While You is on, lines keep the order they first appeared in, so a line one
// recognizer delivers late never moves lines already on screen. Lines first
// seen together (a restored transcript, or You just turned on) are ordered by
// start time, as in the saved file.
const arrival = new Map();
let arrivals = 0;

/**
 * The lines the transcript shows, in order: the meeting's, and with You on the
 * microphone's too, each with who spoke. `keys` holds every line of both
 * stores, shown or not, since Clear screen hides lines of both.
 */
function displayRows(store) {
  const showMic = showingMic();
  const rows = store.liveSegments().map((seg) => ({ key: seg.key, seg, who: showMic ? TAB_LABEL : null }));
  const mine = (mic?.store.liveSegments() ?? []).map((seg) => ({ key: MIC_KEY + seg.key, seg, who: MIC_LABEL }));
  const keys = new Set([...rows, ...mine].map((row) => row.key));
  for (const key of arrival.keys()) if (!keys.has(key)) arrival.delete(key);
  if (!showMic) return { rows, keys };
  rows.push(...mine);
  // A stable sort: at the same instant the meeting comes first, as in the file.
  const fresh = rows.filter((row) => !arrival.has(row.key))
    .sort((a, b) => (a.seg.startedAt || 0) - (b.seg.startedAt || 0));
  for (const row of fresh) arrival.set(row.key, ++arrivals);
  rows.sort((a, b) => arrival.get(a.key) - arrival.get(b.key));
  return { rows, keys };
}

/** Draw every line again: You changes what each line shows. */
function rebuildTranscript() {
  nodes.clear();
  arrival.clear();
  heldUpdates = false;
  el.transcript.replaceChildren(el.empty);
  if (lastStore) render(lastStore);
}

function makeRow(key, before = null, who = null) {
  const row = document.createElement('div');
  row.className = who === MIC_LABEL ? 'seg you' : 'seg';
  row.dataset.key = key;

  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.hidden = true;

  const txt = document.createElement('span');
  txt.className = 'txt';
  const textNode = document.createTextNode('');
  txt.appendChild(textNode);

  if (who) {
    // Real text, so a copied passage says who spoke, as the saved file does.
    const label = document.createElement('span');
    label.className = 'who';
    label.textContent = `${who}: `;
    row.append(ts, label, txt);
  } else {
    row.append(ts, txt);
  }
  el.transcript.insertBefore(row, before);
  return { row, ts, txt, textNode, text: null, isFinal: null, showTs: null };
}

function applyRow(entry, seg, showTs) {
  // Edit the existing text node word by word. Reassigning textContent would
  // replace the node, and reassigning its data would move every selection
  // endpoint inside it to the start of the line.
  const text = seg.text.trim();
  if (entry.textNode.data !== text) applyText(entry.textNode, text);
  entry.row.classList.toggle('interim', !seg.isFinal);

  if (showTs) {
    const stamp = `[${formatClock(seg.startedAt)}]`;
    if (entry.ts.textContent !== stamp) entry.ts.textContent = stamp;
    entry.ts.hidden = false;
  } else {
    entry.ts.hidden = true;
  }

  entry.text = seg.text;
  entry.isFinal = seg.isFinal;
  entry.showTs = showTs;
}

/* ------------------------------------------------------- screen vs. store */

/**
 * Segment keys hidden from the VIEW only.
 *
 * The gear's Delete removes text from the store, so it leaves the download too.
 * This is the other thing people want: clear the screen to stop scrolling
 * through an hour of meeting, while the file you download at the end still has
 * all of it. The store is never touched here — only what render() draws.
 */
let screenHidden = new Set();

function hiddenNoticeRefresh(rows) {
  const hiding = screenHidden.size > 0;
  el.hiddenNotice.hidden = !hiding;
  if (!hiding || !rows) return;
  const words = rows
    .filter((row) => screenHidden.has(row.key))
    .reduce((n, row) => n + row.seg.text.split(/\s+/).filter(Boolean).length, 0);
  el.hiddenCount.textContent = `${words} ${words === 1 ? 'word' : 'words'}`;
}

function clearScreen() {
  if (!lastStore) return;
  for (const seg of lastStore.liveSegments()) screenHidden.add(seg.key);
  // Your lines too, also while You is off, so turning it on later does not
  // bring back what was cleared.
  for (const seg of mic?.store.liveSegments() ?? []) screenHidden.add(MIC_KEY + seg.key);
  // Drop the rows outright: keeping them hidden would leave them selectable and
  // copyable, which is not what "cleared" means.
  for (const [key, entry] of nodes) {
    if (screenHidden.has(key)) { entry.row.remove(); nodes.delete(key); }
  }
  render(lastStore);
  confirmAction('Screen cleared', 'Screen cleared. The text is still in the download.',
                el.clearScreen);
}

function showHidden() {
  screenHidden = new Set();
  if (lastStore) render(lastStore);
}

/**
 * Older autosave and hand-off payloads carry a savedText field. It is read and
 * ignored: a download request never proved that a file reached disk.
 */
let savedText = '';

/* ------------------------------------------------------------- persistence */

/**
 * Keep the transcript across a panel close.
 *
 * A Chrome side panel is not a tab: closing it, or closing the browser, destroys
 * the document WITHOUT running the beforeunload prompt. Measured against real
 * use — the warning fires in the pop-out window and never in the panel. A
 * warning that only works in one of two modes is not a safety net, so the text
 * is persisted continuously instead and restored on the next open. Losing the
 * meeting stops depending on a dialog Chrome may never show.
 *
 * chrome.storage.session is the right store: it survives the panel closing and
 * reopening, and is discarded when the browser exits, so a transcript is never
 * written to disk behind the user's back.
 */
const AUTOSAVE_KEY = 'liveTranscript';
let autosaveTimer = null;
let autosaveQueue = Promise.resolve();
let autosaveBlocked = false;
let handoffBlocked = false;

function flushAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  if (handedOff || switching || autosaveBlocked || handoffBlocked) return Promise.resolve(false);
  const hasText = (transcriber && !transcriber.store.isEmpty()) || mic?.hasText();
  const value = hasText ? {
    snapshot: transcriber?.store.serialize() || new TranscriptStore().serialize(),
    savedText: '',
    micText: mic?.hasText() ? mic.store.serialize() : null,
    session,
    at: Date.now(),
  } : null;
  autosaveQueue = autosaveQueue.then(async () => {
    // The receiving document owns persistence after a successful hand-off.
    if (handedOff || switching || autosaveBlocked || handoffBlocked) return false;
    try {
      if (value) await chrome.storage.session.set({ [AUTOSAVE_KEY]: value });
      else await chrome.storage.session.remove(AUTOSAVE_KEY);
      showIssue('autosave');
      return true;
    } catch (e) {
      showIssue('autosave', `Transcript autosave failed: ${e?.message || e}. Keep this view open. Select text and press Ctrl+C, or download it from History before closing.`);
      return false;
    }
  });
  return autosaveQueue;
}

function scheduleAutosave() {
  if (autosaveTimer || handedOff || switching || autosaveBlocked || handoffBlocked) return;
  autosaveTimer = setTimeout(() => { void flushAutosave(); }, 1200);
}

/** Validate all saved channels before replacing either live store. */
function restoreStoredTranscript(saved) {
  const meeting = new TranscriptStore();
  meeting.restore(saved.snapshot);
  const microphone = new TranscriptStore();
  if (saved.micText != null) microphone.restore(saved.micText);
  ensureTranscriber().store.restore(meeting.serialize());
  if (mic || !microphone.isEmpty()) {
    if (!mic) mic = new MicTranscriber({ onStateChange: onMicState, onUpdate: onMicUpdate });
    mic.store.restore(microphone.serialize());
  }
  savedText = ''; // Old download-request flags are not evidence of a completed file.
  adoptSession(saved.session);
  render(transcriber.store);
  // render() scheduled an autosave of the text that was just read back. That
  // write is redundant, and once the panel flushes on pagehide it is harmful:
  // a pop-out window may acknowledge a newer copy in the meantime, and this
  // document's stale one would overwrite it. Only new content earns a write.
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  // The same holds for History. Text from an earlier version has no session
  // record yet, so its new session is saved.
  if (history.isSessionMeta(saved.session)) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
}

/** Restore a transcript left behind by a previous panel document. */
async function restoreAutosave() {
  let claimed = null;
  try {
    const stored = await chrome.storage.session.get(AUTOSAVE_KEY);
    let saved = stored[AUTOSAVE_KEY];
    if (!saved) return false;
    // A session that another open view shows stays that view's: this one
    // starts empty rather than become a second writer. A read-only view
    // writes nothing, and may show it.
    if (!handoffBlocked && history.isSessionMeta(saved.session)) {
      claimed = saved.session.id;
      if (!(await claimSession(claimed, SESSION_CLAIM_WAIT_MS))) return false;
      // That view may have rewritten or emptied the copy as it let go.
      saved = (await chrome.storage.session.get(AUTOSAVE_KEY))[AUTOSAVE_KEY];
      if (saved?.session?.id !== claimed) {
        releaseSession(claimed);
        return false;
      }
    }
    restoreStoredTranscript(saved);
    showIssue('restore');
    return !transcriber.store.isEmpty() || !!mic?.hasText();
  } catch (e) {
    if (claimed && session?.id !== claimed) releaseSession(claimed);
    // Do not overwrite an unreadable recovery copy with an empty/new document.
    autosaveBlocked = true;
    showIssue('restore', `The previous transcript could not be restored: ${e?.message || e}. Its recovery copy was not overwritten. Keep this view open and download any new transcript from History before closing.`);
    return false;
  }
}

/* ----------------------------------------------------------------- history */

/**
 * The recording session on screen, from Record until Stop:
 * {id, title, startedAt, updatedAt, endedAt}. Its id survives a view switch and
 * a panel reopen, so one meeting is one History entry. Null when nothing on
 * screen belongs to a session.
 *
 * History (history.js) keeps each session in this browser profile until the
 * user deletes it. The autosave above stays the short-term recovery copy.
 * History is written at most every HISTORY_SAVE_MS while the session grows,
 * and at once on Stop, a view switch and page hide: rewriting a long
 * transcript every second would write hundreds of megabytes per meeting hour.
 */
let session = null;
const HISTORY_SAVE_MS = 30000;
// After Stop, the recognizer still answers stop() with its last result.
const HISTORY_LATE_SAVE_MS = 1200;
let historyTimer = null;
// Whether History holds the session's current text.
let historySaved = false;
// The most recent History delete, kept in this document's memory for Undo.
let historyUndo = null;

/*
 * One TabScribe view writes each session: the one that shows it. That view
 * holds an exclusive Web Lock named for the session, from Record or adoption
 * until the session leaves its screen or goes to the other view in a switch;
 * Chrome releases the locks of a view that closes. History and the recovery
 * copy are shared by every open view, so without this a second window could
 * adopt the same session from the recovery copy and overwrite newer text, or
 * delete a session that the view showing it then writes back.
 */
const locks = navigator.locks;
const SESSION_LOCK = 'tabscribe-session:';
// How long to wait for a session another view is letting go of: a view that
// closes, or the other side of a switch, releases it within moments.
const SESSION_CLAIM_WAIT_MS = 1500;
// Session id -> promise of whether this view holds the session's lock.
const ownedSessions = new Map();
const sessionReleases = new Map();

/**
 * Take a session's lock, waiting up to waitMs while another view holds it.
 * Resolves true once this view holds it, which lasts until releaseSession().
 */
function claimSession(id, waitMs = 0) {
  const known = ownedSessions.get(id);
  if (known) return known;
  let settle;
  const claim = new Promise((resolve) => { settle = resolve; });
  // Recorded before the request: a lock manager may grant within request().
  ownedSessions.set(id, claim);
  const options = waitMs > 0 ? { signal: AbortSignal.timeout(waitMs) } : { ifAvailable: true };
  locks.request(SESSION_LOCK + id, options, (lock) => {
    // Not granted, or released while the request waited.
    if (!lock || ownedSessions.get(id) !== claim) {
      settle(false);
      return undefined;
    }
    settle(true);
    return new Promise((release) => { sessionReleases.set(id, release); });
  }).catch(() => settle(false));
  claim.then((held) => {
    if (!held && ownedSessions.get(id) === claim) ownedSessions.delete(id);
  });
  return claim;
}

/** Let a session go, for another view to adopt or delete. */
function releaseSession(id) {
  ownedSessions.delete(id);
  sessionReleases.get(id)?.();
  sessionReleases.delete(id);
}

function hasTranscriptText() {
  return !!((transcriber && !transcriber.store.isEmpty()) || mic?.hasText());
}

/** The session's text, in the shape the autosave and History store. */
function sessionData() {
  return {
    snapshot: transcriber?.store.serialize() || new TranscriptStore().serialize(),
    micText: mic?.hasText() ? mic.store.serialize() : null,
  };
}

function newSession() {
  const now = Date.now();
  const id = history.createSessionId();
  // No other view knows a new id, so its lock is free.
  void claimSession(id);
  return { id, title: targetTitle, startedAt: now, updatedAt: now, endedAt: null };
}

/**
 * Continue the session of text restored from another document; the caller has
 * claimed it, unless this view is read-only. Text from an earlier version
 * carries no session record, and gets a new session.
 */
function adoptSession(meta) {
  clearTimeout(historyTimer);
  historyTimer = null;
  historySaved = false;
  const previous = session?.id;
  if (history.isSessionMeta(meta)) {
    const { id, title, startedAt, updatedAt, endedAt } = meta;
    session = { id, title, startedAt, updatedAt, endedAt };
  } else {
    session = hasTranscriptText() ? newSession() : null;
  }
  if (previous && previous !== session?.id) releaseSession(previous);
}

/**
 * The session changed: write it to History within HISTORY_SAVE_MS while it is
 * recorded, and within HISTORY_LATE_SAVE_MS once Stop has ended it.
 */
function scheduleHistorySave() {
  if (!session || handedOff || handoffBlocked) return;
  historySaved = false;
  if (historyTimer) return;
  historyTimer = setTimeout(() => {
    historyTimer = null;
    void saveSession();
  }, session.endedAt === null ? HISTORY_SAVE_MS : HISTORY_LATE_SAVE_MS);
  // An open History tab lists the session on screen, which may have just
  // gained its first words; it need not wait for the write to show it.
  void refreshHistory();
}

/**
 * Write the session to History now. Resolves true once History holds the text
 * on screen, which is also the case when there is none.
 */
async function saveSession() {
  clearTimeout(historyTimer);
  historyTimer = null;
  // After a view switch the receiving document owns the session.
  if (!session || handedOff || handoffBlocked) return false;
  if (!hasTranscriptText()) return true;
  const id = session.id;
  // Only the view that holds the session writes it. A held lock is checked
  // without waiting, so a write on page hide still starts before unload.
  if (!sessionReleases.has(id) && (!(await claimSession(id)) || session?.id !== id)) return false;
  const entry = { ...session, title: session.title || targetTitle, updatedAt: Date.now() };
  try {
    await history.save(entry, sessionData());
  } catch (e) {
    if (session?.id === id) historySaved = false;
    showIssue('history', `Could not save this session to History: ${e?.message || e}. It is still on screen: select text and press Ctrl+C, or download it from History before closing TabScribe.`);
    return false;
  }
  if (session?.id === id) {
    session.title = entry.title;
    session.updatedAt = entry.updatedAt;
    // A change during the write has a save of its own scheduled.
    historySaved = !historyTimer;
  }
  showIssue('history');
  void refreshHistory();
  return true;
}

/** Record: continue the open session, or start a new one. */
async function beginSession() {
  if (session && session.endedAt === null) return;
  if (session) {
    // Record after Stop. The stopped session leaves the screen only once
    // History holds it; if the write fails, this recording continues it, so
    // text that exists only on screen is never cleared. A final result that
    // lands during the write is written next. A session without text has
    // nothing to keep.
    while (hasTranscriptText() && !historySaved) {
      if (!(await saveSession())) {
        session.endedAt = null;
        return;
      }
    }
    const stopped = session.id;
    session = null;
    resetTranscript();
    // History holds the stopped session: a panel opened now starts empty too.
    // Another view may adopt or delete it once the recovery copy is emptied.
    void flushAutosave().finally(() => releaseSession(stopped));
  }
  // Text on screen without a session (restored from an earlier version) joins it.
  session = newSession();
  historySaved = false;
}

/** Stop: the session ends, and History gets its final text. */
async function endSession() {
  if (handedOff || handoffBlocked || switching) return;
  if (!session) {
    if (!hasTranscriptText()) return;
    session = newSession();
  }
  session.endedAt = Date.now();
  // The recovery copy carries the session, and a panel reopened from it must
  // not continue a stopped one. No new text may follow to schedule the write.
  void flushAutosave();
  await saveSession();
}

/** Empty the screen and both transcript stores. */
function resetTranscript() {
  // Drop the DOM rows and their cached identities first, so nothing from the
  // old text can be reused when rendering resumes.
  nodes.clear();
  arrival.clear();
  screenHidden.clear();
  heldUpdates = false;
  el.transcript.replaceChildren(el.empty);
  following = true;
  el.jumpLatest.hidden = true;
  el.empty.style.display = '';
  // Clearing the store alone would leave an in-flight utterance alive inside a
  // running recognition session, to reappear on the next event. reset()
  // abandons that session and starts a fresh one when recognition is running.
  transcriber?.reset();
  mic?.clear();
  // A pending selection inside the removed text is meaningless now.
  const sel = window.getSelection();
  if (sel && el.transcript.contains(sel.anchorNode)) sel.removeAllRanges();
  refreshSelectionUi();
}

/**
 * Delete a History entry. Deleting the session on screen clears the screen as
 * well; the session being recorded cannot be deleted until Stop ends it.
 * Undo brings back both, from this document's memory.
 */
async function deleteHistoryEntry(id) {
  if (session?.id === id && recordingInProgress()) return;
  // Only the view that holds a session may delete it: another view showing it
  // would write it back, or record on into an entry that no longer exists. A
  // delete of the same session in another view holds it only for moments.
  if (!(await claimSession(id, session?.id === id ? 0 : SESSION_CLAIM_WAIT_MS))) {
    showIssue('history', 'This session is open in another TabScribe view. Delete it there, or close that view first.');
    return;
  }
  const current = session?.id === id;
  if (current && recordingInProgress()) return;
  let screen = null;
  if (current) {
    screen = { session: { ...session }, data: sessionData() };
    clearTimeout(historyTimer);
    historyTimer = null;
    session = null;
    historySaved = false;
    resetTranscript();
  }
  let removed;
  try {
    removed = await history.remove(id);
  } catch (e) {
    if (screen && !session && !hasTranscriptText()) {
      restoreStoredTranscript({ ...screen.data, session: screen.session });
    } else {
      releaseSession(id);
    }
    showIssue('history', `Could not delete the session: ${e?.message || e}.`);
    return;
  }
  if (!removed && !screen) {
    // Another TabScribe view deleted it first: there is nothing to undo here.
    releaseSession(id);
    void refreshHistory();
    return;
  }
  if (screen) {
    // Empty the recovery copy now, not after the autosave delay: a panel opened
    // in between would restore the deleted text, and Record there would save it.
    void flushAutosave().finally(() => releaseSession(id));
  } else {
    // A view that closed with this session on screen left it in the recovery
    // copy, where a view opened later would find it. No view can adopt it
    // while this one holds the session.
    try {
      const stored = await chrome.storage.session.get(AUTOSAVE_KEY);
      if (stored[AUTOSAVE_KEY]?.session?.id === id) await chrome.storage.session.remove(AUTOSAVE_KEY);
    } catch (e) { /* History no longer lists it; the copy is only a recovery aid. */ }
    releaseSession(id);
  }
  historyUndo = { removed, screen };
  el.undoLabel.textContent = 'Session deleted';
  el.undoBar.hidden = false;
  confirmAction('Session deleted', 'Session deleted. Undo is available until TabScribe closes.');
  void refreshHistory();
}

/** Undo the most recent History delete. */
async function undoHistoryDelete() {
  const undo = historyUndo;
  if (!undo) return;
  historyUndo = null;
  el.undoBar.hidden = true;
  // The copy taken from the screen is the newest; a stored session has only
  // its History copy.
  const fromScreen = undo.screen && { meta: undo.screen.session, data: undo.screen.data };
  const entry = fromScreen ?? undo.removed;
  // The session returns to the screen only if nothing was recorded since, and
  // only while this view holds it.
  let backOnScreen = !!undo.screen && !session && !hasTranscriptText();
  if (backOnScreen) {
    const { id } = undo.screen.session;
    backOnScreen = await claimSession(id) && !session && !hasTranscriptText();
    if (!backOnScreen) releaseSession(id);
  }
  if (backOnScreen) {
    restoreStoredTranscript({ ...undo.screen.data, session: undo.screen.session });
    // The restore leaves the recovery copy alone, but the delete emptied it, and
    // this text comes from memory: write it back.
    void flushAutosave();
  }
  let restored = false;
  if (entry) {
    try {
      await history.restore(entry);
      restored = true;
      if (backOnScreen && session?.id === entry.meta.id) historySaved = true;
      showIssue('history');
    } catch (e) {
      showIssue('history', `Could not put the session back in History: ${e?.message || e}.`);
      // Keep it for another try: a stored session's text now exists only in
      // this Undo, and one put back on screen is still missing from History.
      historyUndo = undo;
      el.undoBar.hidden = false;
    }
  }
  if (restored) confirmAction('Session restored', 'Session restored.');
  void refreshHistory();
}

/* -------------------------------------------------------------- History view */

let historyListVersion = 0;

/** Rebuild the History list: the session on screen first, then the stored ones. */
async function refreshHistory() {
  if (el.historyView.hidden) return;
  const version = ++historyListVersion;
  let stored = [];
  try {
    stored = await history.list();
    showIssue('history-list');
  } catch (e) {
    if (version === historyListVersion) showIssue('history-list', `Could not read History: ${e?.message || e}.`);
  }
  if (version !== historyListVersion) return;
  const entries = stored.filter((entry) => entry.id !== session?.id);
  if (session && hasTranscriptText()) entries.unshift({ ...session });
  el.historyList.replaceChildren(...entries.map(historyItem));
  el.historyEmpty.hidden = entries.length > 0;
}

/** When and how long, as one line: "Dec 21, 10:04 AM · 42 min". */
function describeSession(entry, live) {
  const start = new Date(entry.startedAt).toLocaleString(undefined,
    { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const end = live ? Date.now() : (entry.endedAt ?? entry.updatedAt);
  const minutes = Math.max(0, Math.round((end - entry.startedAt) / 60000));
  const length = minutes < 1 ? 'under a minute'
    : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${start} · ${length}${live ? ' · recording' : ''}`;
}

function historyItem(entry) {
  const item = el.historyItem.content.firstElementChild.cloneNode(true);
  const live = entry.id === session?.id && recordingInProgress();
  const title = entry.title || 'Untitled tab';
  const when = describeSession(entry, live);
  item.dataset.sessionId = entry.id;
  const heading = item.querySelector('.history-title');
  heading.textContent = title;
  heading.title = title;
  item.querySelector('.history-when').textContent = when;
  const download = item.querySelector('.history-download');
  download.setAttribute('aria-label', `Download ${title}, ${when}`);
  download.addEventListener('click', () => { void downloadHistoryEntry(entry, download); });
  const remove = item.querySelector('.history-delete');
  if (live) {
    // The session being recorded: Download only, until Stop ends it.
    remove.remove();
  } else {
    remove.setAttribute('aria-label', `Delete ${title}, ${when}`);
    remove.addEventListener('click', () => { void deleteHistoryEntry(entry.id); });
  }
  return item;
}

function render(store) {
  lastStore = store;
  const sel = transcriptSelection();
  let deferred = 0;
  // Hidden keys filter the view only; Download still includes the whole store.
  // Restoring a newer snapshot can remove rows (for example after Delete in
  // the other view). Do not leave old DOM text selectable after it leaves the
  // store. Preserve existing nodes for every key that is still present.
  const { rows: all, keys } = displayRows(store);
  for (const [key, entry] of nodes) {
    if (!keys.has(key)) {
      if (sel && selectionDependsOn(sel, entry.row)) { deferred += 1; continue; }
      entry.row.remove();
      nodes.delete(key);
    }
  }
  for (const key of screenHidden) if (!keys.has(key)) screenHidden.delete(key);
  const shown = screenHidden.size ? all.filter((row) => !screenHidden.has(row.key)) : all;

  el.empty.style.display = all.length === 0 && nodes.size === 0 ? '' : 'none';
  el.clearScreen.disabled = shown.length === 0;
  hiddenNoticeRefresh(all);
  scheduleAutosave();
  scheduleHistorySave();

  const showTs = el.timestamps.checked;
  let previousRow = null;

  for (const { key, seg, who } of shown) {
    let entry = nodes.get(key);
    if (!entry) {
      // Show may restore older rows before already-visible new speech. Insert
      // only the missing rows in display order; never move an existing selected
      // node or rebuild the transcript to repair its order.
      const before = previousRow ? previousRow.nextElementSibling : el.transcript.querySelector('.seg');
      entry = makeRow(key, before, who);
      nodes.set(key, entry);
      // New speech appends after existing rows. Inserting before them only
      // happens on explicit Show/Undo, which must reveal the requested history.
      applyRow(entry, seg, showTs);
    }
    previousRow = entry.row;
    if (entry.text === seg.text && entry.isFinal === seg.isFinal && entry.showTs === showTs) {
      continue; // nothing changed: do not touch the DOM at all
    }

    // Lines the selection covers, and lines after it, update in place.
    if (sel && rowBeforeSelection(sel, entry.row)) {
      deferred += 1; // held until the selection clears
      continue;
    }
    applyRow(entry, seg, showTs);
  }

  heldUpdates = deferred > 0;

  // Follow the live end, except when it would move text out from under the
  // user: a settled selection, or a drag heading back into older speech. While
  // the button is held and the drag is not heading back, following continues,
  // so the end of the sentence being selected comes into view, but never past
  // the line where the press began: that line stays on screen.
  if (el.autoscroll.checked && following) {
    if (pointerSelecting) {
      if (!sel || selectingForward(sel)) {
        const limit = pressRow?.isConnected ? rowScrollTop(pressRow) : el.transcript.scrollHeight;
        // Following only ever scrolls towards the live end.
        el.transcript.scrollTop = Math.max(el.transcript.scrollTop,
          Math.min(el.transcript.scrollHeight, limit));
      }
    } else if (!sel) {
      el.transcript.scrollTop = el.transcript.scrollHeight;
    }
  }
  refreshJumpButton();
}

/** Scroll offset that puts a row at the top of the transcript view. */
function rowScrollTop(row) {
  const view = el.transcript.getBoundingClientRect();
  return row.getBoundingClientRect().top - view.top + el.transcript.scrollTop - 8;
}

function refreshSelectionUi() {
  const selecting = !!transcriptSelection();

  // Selection gone: apply whatever was held back while it existed.
  if (!selecting && !pointerSelecting && heldUpdates && lastStore) render(lastStore);
}

document.addEventListener('selectionchange', refreshSelectionUi);

/* ------------------------------------------------------------- select to copy */

// Copy when the selection SETTLES, not on every selectionchange: that event
// fires continuously while a drag is in progress, so copying from it would put
// dozens of partial fragments on the clipboard and leave whichever one happened
// to fire last. mouseup / keyup mark the end of a selection gesture.
//
// lastAutoCopied suppresses re-copying the same text when a later event reports
// an unchanged selection (clicking inside an existing selection, a focus change,
// a keyup after the gesture has already been handled).
let lastAutoCopied = '';
let toastTimer = null;
let toastHideTimer = null;

/**
 * Brief, quiet confirmation. Replaced a full-pane flash, which was distracting
 * because auto-copy fires on every selection while reading.
 *
 * `hidden` is toggled around the opacity transition so the element is genuinely
 * out of the accessibility tree between toasts rather than merely transparent.
 */
function showToast(message = 'Copied') {
  if (!el.copyToast.checked) return false;
  if (toastTimer) clearTimeout(toastTimer);
  if (toastHideTimer) clearTimeout(toastHideTimer);

  el.toast.textContent = message;
  el.toast.hidden = false;
  // Force a reflow so the transition runs when re-showing an already-shown toast.
  void el.toast.offsetWidth;
  el.toast.classList.add('show');

  toastTimer = setTimeout(() => {
    el.toast.classList.remove('show');
    toastHideTimer = setTimeout(() => { el.toast.hidden = true; }, 160);
  }, 900);
  return true;
}

/**
 * Confirm toolbar actions without overwriting recognition status or errors.
 * The optional toast is visual; the action log supplies the announcement, and
 * the pressed control gets a brief mark when the toast is off. Selection-to-copy
 * stays silent when its toast is off.
 */
let didMarkTimer = null;

function confirmAction(toastText, statusText, control = null) {
  // Announced either way: the toast is decorative and `aria-live` on a element
  // that only sometimes appears is not a dependable announcement.
  if (el.actionLog) el.actionLog.textContent = statusText;
  if (showToast(toastText)) return;
  if (!control) return;
  if (didMarkTimer) clearTimeout(didMarkTimer);
  for (const b of document.querySelectorAll('button.did')) b.classList.remove('did');
  control.classList.add('did');
  didMarkTimer = setTimeout(() => control.classList.remove('did'), 1200);
}

async function autoCopySelection() {
  if (!el.selectToCopy.checked) return;

  const sel = transcriptSelection();
  const text = sel ? sel.toString().trim() : '';
  if (!text) {
    lastAutoCopied = '';
    return;
  }
  if (text === lastAutoCopied) return;

  const requestId = ++clipboardRequestId;
  const ok = await writeClipboard(text, requestId);
  if (requestId !== clipboardRequestId) return;
  if (!ok) {
    // Native Ctrl+C remains available even if the Clipboard API fails.
    showIssue('copy', 'Auto-copy failed — press Ctrl+C to copy the selection.');
    return;
  }
  showIssue('copy');
  lastAutoCopied = text;
  showToast('Copied');
}

// Pointer and keyboard selection both end with an "up" event. Listening on the
// document (not the transcript) catches a drag that ends outside the pane.
document.addEventListener('mouseup', () => { setTimeout(autoCopySelection, 0); });
document.addEventListener('keyup', (e) => {
  // Only selection-extending keys; ignore ordinary typing in the language select.
  if (e.shiftKey || e.key === 'Shift' || (e.ctrlKey && e.key.toLowerCase() === 'a')) {
    setTimeout(autoCopySelection, 0);
  }
});
// Double/triple click selects a word or line without an intervening drag.
document.addEventListener('dblclick', () => { setTimeout(autoCopySelection, 0); });

/* --------------------------------------------------- model download notice */

// Chrome's install() reports NO download progress: verified on Chrome 151 that the
// Prompt-API style `monitor` callback is never invoked, no `downloadprogress` events
// fire, and the promise carries no progress affordances. Sampling the model on disk
// during a real download showed it arriving in two jumps (0 → 121 MB → 323 MB), so
// even a byte-based estimate would misrepresent it. The notice therefore shows the
// real state Chrome does report plus elapsed time, with an indeterminate bar — and
// says plainly that no percentage is available.
const MODEL_LANG_NAMES = {
  'en-US': 'English (US)', 'en-GB': 'English (UK)', 'es-ES': 'Spanish',
  'fr-FR': 'French', 'de-DE': 'German', 'it-IT': 'Italian',
  'pt-BR': 'Portuguese', 'ja-JP': 'Japanese', 'hi-IN': 'Hindi',
};
let modelTimer = null;
let modelStartedAt = 0;

function langName(code) {
  return MODEL_LANG_NAMES[code] || code;
}

function showModelPanel({ title, body, state, phase, hint = true, actions = true }) {
  el.modelPanel.hidden = false;
  el.modelPanel.classList.remove('failed', 'idle');
  if (phase) el.modelPanel.classList.add(phase);
  if (title !== undefined) el.modelTitle.textContent = title;
  if (body !== undefined) el.modelBody.textContent = body;
  if (state !== undefined) el.modelState.textContent = state;
  el.modelHint.hidden = !hint;
  el.modelActions.hidden = !actions;
}

function hideModelPanel() {
  el.modelPanel.hidden = true;
  stopModelTimer();
}

function startModelTimer() {
  stopModelTimer();
  modelStartedAt = Date.now();
  const tick = () => {
    const secs = Math.floor((Date.now() - modelStartedAt) / 1000);
    const mins = Math.floor(secs / 60);
    el.modelElapsed.textContent = mins > 0
      ? `${mins}m ${String(secs % 60).padStart(2, '0')}s elapsed`
      : `${secs}s elapsed`;
  };
  tick();
  modelTimer = setInterval(tick, 1000);
}

function stopModelTimer() {
  if (modelTimer) clearInterval(modelTimer);
  modelTimer = null;
}

function onModelProgress(info, code = el.lang.value) {
  const lang = langName(code);
  switch (info.phase) {
    case 'checking':
      showModelPanel({
        title: 'Checking for the speech model…',
        body: `Looking for the on-device ${lang} model.`,
        state: 'Checking',
        hint: false,
        actions: false,
      });
      break;

    case 'downloading':
      if (!modelTimer) startModelTimer();
      showModelPanel({
        title: 'One-time model download',
        body: `TabScribe transcribes on your own machine using Chrome's ${lang} speech ` +
              'model — roughly 300 MB. After installation, it can work ' +
              'offline. You can leave this open and keep using the tab.',
        state: 'Downloading…',
        // Chrome cannot cancel its own download, and the model is already on its
        // way, so there is nothing left to press. Showing a disabled control
        // would just be clutter on a panel the user has to sit and watch.
        actions: false,
      });
      break;

    case 'ready':
      // Nothing to say once the model is present. A "Model ready" panel is
      // noise: it appears only to disappear, and on the common path (model
      // already installed) the user never needed to know a model existed.
      stopModelTimer();
      hideModelPanel();
      break;

    case 'failed':
      stopModelTimer();
      showModelPanel({
        title: 'Model download failed',
        body: info.error
          ? `Chrome reported: ${info.error}`
          : 'Chrome could not finish installing the model. Check your connection and free disk space, then retry the download.',
        state: 'Failed',
        phase: 'failed',
        hint: false,
      });
      // Retry IS the download control here; two buttons doing the same thing
      // side by side would only make the user choose between them.
      el.downloadModel.hidden = true;
      el.retryModel.hidden = false;
      break;

    case 'unavailable':
    case 'unsupported':
      stopModelTimer();
      showModelPanel({
        title: 'On-device model not available',
        body: info.phase === 'unsupported'
          ? 'This browser does not expose on-device speech recognition. Use a current Google Chrome build with that feature enabled.'
          : `Chrome has no on-device model for ${lang} on this device.`,
        state: 'Unavailable',
        phase: 'failed',
        hint: false,
      });
      // There is nothing to fetch, so offering to fetch it would be a lie.
      el.downloadModel.hidden = true;
      el.retryModel.hidden = true;
      // The remedies (pick another language, untick "On-device only") live in the
      // preferences group, so open it rather than describing controls the user
      // cannot see.
      if (el.prefsPanel.hidden) setPrefsOpen(true);
      break;

    default:
      break;
  }
}

/**
 * Install the on-device model on its own, without recording.
 *
 * The first-run notice used to offer only the cloud. Someone who wants the
 * on-device model had no way to fetch it except to press Record and let a
 * meeting start behind a several-minute download. This is that download as a
 * deliberate act: no capture, no recognizer, no recording state.
 *
 * It keeps its own AbortController rather than borrowing activeStart, because
 * this is explicitly NOT a start attempt — recordingInProgress() must stay
 * false, or a view switch would try to resume a recording that never began.
 * Chrome cannot cancel its own download; aborting only ends this document's
 * wait, timers and panel updates.
 */
let modelDownload = null;

async function downloadModelNow() {
  if (modelDownload && !modelDownload.signal.aborted) return;
  const attempt = new AbortController();
  modelDownload = attempt;
  const current = () => modelDownload === attempt && !attempt.signal.aborted;
  const lang = el.lang.value;
  el.downloadModel.disabled = true;
  el.retryModel.hidden = true;
  try {
    await Transcriber.ensureModel(lang, {
      allowCloudFallback: false,
      signal: attempt.signal,
      // No onStatus: the status line belongs to capture and recognition, and
      // nothing is being captured. The panel is this download's own channel.
      onProgress: (info) => { if (current()) onModelProgress(info, lang); },
    });
  } catch (e) {
    // An abort means Record (or a view switch) took over model preparation and
    // owns the panel now. Reporting it would overwrite their state with a
    // failure the user cannot act on.
    if (current()) {
      onModelProgress({ phase: 'failed', error: String(e?.message || e) }, lang);
    }
  } finally {
    if (current()) modelDownload = null;
    el.downloadModel.disabled = false;
  }
}

async function retryModel() {
  el.retryModel.hidden = true;
  // Retry the DOWNLOAD, not a recording. Reaching this button means the model
  // is still missing, so starting capture here would repeat the original
  // problem: a meeting beginning behind a multi-minute install.
  await downloadModelNow();
}

/* ---------------------------------------------------------------- preferences */

function applyReadingPrefs(p) {
  el.theme.value = ['system', 'light', 'dark'].includes(p.theme) ? p.theme : prefs.DEFAULTS.theme;
  el.fontSize.value = String(prefs.FONT_SIZES.includes(p.fontSize) ? p.fontSize : prefs.DEFAULTS.fontSize);
  document.documentElement.dataset.theme = el.theme.value;
  document.documentElement.style.setProperty('--reading-size', `${el.fontSize.value}px`);
}

/** Push stored values onto the controls. Call BEFORE anything reads them. */
function applyPrefs(p) {
  applyReadingPrefs(p);
  el.lang.value = p.lang;
  el.localOnly.checked = p.localOnly;
  el.timestamps.checked = p.timestamps;
  el.autoscroll.checked = p.autoscroll;
  el.selectToCopy.checked = p.selectToCopy;
  el.copyToast.checked = p.copyToast;
  el.includeMic.checked = p.includeMic;
  setShowingMic(p.showMic);
  setPrefsOpen(p.prefsOpen, { save: false });
  updateModeSummary();
}

/** Show or hide the preferences group. */
function setPrefsOpen(open, { save = true } = {}) {
  el.prefsPanel.hidden = !open;
  el.prefsBtn.setAttribute('aria-expanded', String(!!open));
  if (save) prefs.set({ prefsOpen: !!open });
}

/**
 * Show History in place of the transcript, or the transcript again. Recording
 * carries on meanwhile, and a reopened panel always starts on the transcript.
 */
function setHistoryOpen(open) {
  el.historyView.hidden = !open;
  el.transcriptView.hidden = open;
  el.historyBtn.setAttribute('aria-expanded', String(open));
  if (open) void refreshHistory();
}

/** Persist whatever the controls currently say. */
function savePrefsFromUi() {
  updateModeSummary();
  return prefs.set({
    lang: el.lang.value,
    localOnly: el.localOnly.checked,
    timestamps: el.timestamps.checked,
    autoscroll: el.autoscroll.checked,
    selectToCopy: el.selectToCopy.checked,
    copyToast: el.copyToast.checked,
    includeMic: el.includeMic.checked,
    showMic: showingMic(),
  });
}

// The side panel and the pop-out window are separate documents sharing one
// store. Without this, changing a toggle in one and then in the other would
// clobber the first change.
prefs.onChange((diff) => {
  if (diff.theme !== undefined || diff.fontSize !== undefined) applyReadingPrefs(prefs.get());
  if (diff.lang !== undefined) el.lang.value = diff.lang;
  if (diff.localOnly !== undefined) el.localOnly.checked = diff.localOnly;
  if (diff.timestamps !== undefined) {
    el.timestamps.checked = diff.timestamps;
    if (lastStore) render(lastStore);
  }
  if (diff.autoscroll !== undefined) el.autoscroll.checked = diff.autoscroll;
  if (diff.selectToCopy !== undefined) el.selectToCopy.checked = diff.selectToCopy;
  if (diff.copyToast !== undefined) el.copyToast.checked = diff.copyToast;
  if (diff.showMic !== undefined && diff.showMic !== showingMic()) {
    setShowingMic(diff.showMic);
    rebuildTranscript();
  }
  if (diff.includeMic !== undefined) {
    el.includeMic.checked = diff.includeMic;
    // Both documents can be alive at once (sidePanel.close() is allowed to
    // fail), so turning the microphone off in one view must release it here too
    // rather than leaving the other document quietly recording.
    if (!diff.includeMic && mic) {
      mic.stop({ flushMs: 0 });
      setMicHint('Microphone off. Your own speech will not be added to the saved file.', false);
    }
  }
  if (diff.prefsOpen !== undefined) setPrefsOpen(diff.prefsOpen, { save: false });
  updateModeSummary();
});

/* ------------------------------------------------------------------ pop-out */

/** Explain the failed attempt, not preferences changed while it was running. */
function fatalRecognitionMessage(code, message = '') {
  const { lang, processLocally } = transcriber?.options || {
    lang: el.lang.value, processLocally: el.localOnly.checked,
  };
  const remedies = {
    'language-not-supported': processLocally
      ? `Chrome could not use on-device recognition for language ${lang}. Press Record to check the model again, or choose another language in Preferences.`
      : `Chrome's cloud service could not recognize language ${lang}. Choose another language in Preferences, then press Record.`,
    'not-allowed': 'Chrome denied speech recognition. Check permissions for TabScribe and any browser policy, then press Record to retry.',
    'service-not-allowed': 'Chrome refused the selected speech service. Check browser policy or choose another recognition mode in Preferences, then press Record.',
    'audio-capture': 'Speech recognition lost its audio input. Click the TabScribe toolbar icon on the meeting tab, then press Record.',
    'network': 'The speech service connection failed. Check your connection, then press Record to retry.',
    'bad-grammar': 'Chrome rejected the speech recognition configuration. Reload TabScribe after downloading your transcript.',
    'phrases-not-supported': 'Chrome does not support this speech recognition configuration. Update Chrome, then retry Record.',
    'restart-failed': 'Speech recognition could not restart. Press Record to retry. The transcript is kept.',
    'restart-limit': 'Speech recognition repeatedly stopped without making progress. Press Record to retry. The transcript is kept.',
  };
  const explanation = remedies[code] || 'Speech recognition failed. Press Record to retry. The transcript is kept.';
  return `${explanation} (${code || 'unknown'}${message ? `: ${message}` : ''})`;
}

/** Name the running language only when it is not English; most users run English. */
function listeningStatus() {
  const lang = transcriber?.options?.lang || '';
  return lang.startsWith('en-')
    ? 'Listening. Select any text to copy part of it.'
    : `Listening in ${langName(lang)}. Select any text to copy part of it.`;
}

/** A Transcriber that holds text without a recognition session running. */
function ensureTranscriber() {
  if (transcriber) return transcriber;
  transcriber = new Transcriber({
    onUpdate: render,
    onStatus: (s, detail = {}) => {
      // Stop owns its message even when Chrome delivers onend after its promise
      // resolves. Transcriber.stopping resets only when a new attempt starts.
      if (s === 'stopped' && (stopInProgress || transcriber?.stopping)) return;
      setState(s === 'listening' ? 'listening' : s);
      if (s === 'listening') setStatus(listeningStatus());
      else if (s === 'restarting') setStatus('Reconnecting recognizer…');
      else if (s === 'stopped') {
        setRecording(false);
        el.record.disabled = false;
        // The optional microphone must not continue after meeting recognition ends.
        if (mic) mic.stop({ flushMs: 0 }).catch(() => {});
        if (detail.fatal) {
          setState('error');
          setStatus(fatalRecognitionMessage(detail.error, detail.message), true);
        } else if (detail.trackEnded) {
          setStatus('Tab audio ended. The transcript is kept. Click the toolbar icon on the meeting tab, then press Record.');
        } else {
          setStatus('Stopped.');
        }
      }
    },
    onError: (code, message) => {
      // Only codes the Transcriber treats as terminal get the remedy now. For
      // the rest ('network', 'audio-capture', …) onend follows and the
      // Transcriber retries on its own; telling the user to "press Record"
      // here sends them to stop a session that is about to recover. If the
      // retries run out, the 'stopped' notification above carries the remedy.
      if (['not-allowed', 'service-not-allowed', 'language-not-supported', 'start-timeout',
           'restart-failed'].includes(code)) {
        setState('error');
        setStatus(fatalRecognitionMessage(code, message), true);
        return;
      }
      setStatus(`Recognition error (${code}${message ? `: ${message}` : ''}). Reconnecting…`);
    },
  });
  return transcriber;
}

/**
 * The single Record control's state.
 *
 * Start and Stop used to be two buttons that were never both usable. One toggle
 * is smaller and removes the "which one is live?" question, but it only works if
 * the control renames itself: a toggle that looks identical in both states is a
 * button people press twice. aria-pressed carries the state for screen readers,
 * the icon carries it visually, and the accessible name says what the NEXT press
 * will do.
 */
function setRecording(on) {
  el.record.setAttribute('aria-pressed', on ? 'true' : 'false');
  el.record.setAttribute('aria-label', on ? 'Stop recording' : 'Start recording');
  el.record.title = on
    ? 'Stop recognition and save the session to History'
    : 'Start transcribing this tab';
  // The session being recorded offers Download only.
  void refreshHistory();
}

/**
 * Keep the view-switch control's visible label and accessible name in agreement.
 * They diverged after a hand-off once: the button read "Focus window" while
 * screen readers still announced "Open in window".
 */

/**
 * The visible word for each destination. It stays ONE short word: this control
 * sits in the tightest row in the product, and the longer phrases this used to
 * set ("Focus window", "Open in window") pushed Delete — and at times the gear —
 * off the right edge at 280px. The explanation lives in the tooltip, which has
 * room for it.
 */
const POPOUT_LABELS = {
  window: {text: 'Window', title: 'Move TabScribe into its own window'},
  focus: {text: 'Window', title: 'Bring the TabScribe window to the front'},
  sidebar: {text: 'Sidebar', title: 'Move TabScribe back into the browser sidebar'},
};

function setPopoutLabel(which) {
  const {text, title} = POPOUT_LABELS[which] || POPOUT_LABELS.window;
  const label = el.popout.querySelector('.popout-label');
  if (label) label.textContent = text;
  // The accessible name carries the fuller phrasing: a screen reader has no
  // width limit, and "Window" alone does not say what pressing it will do.
  el.popout.setAttribute('aria-label', title);
  el.popout.title = title;
}

/**
 * Go back to the side panel, and close this window.
 *
 * The counterpart of popOut(), and the reason the control stays visible in the
 * window: closing the window cannot bring the sidebar back on its own.
 * chrome.sidePanel.open() requires a user gesture, and a window being closed is
 * not one — so no windows.onRemoved handler can ever reopen it. A click can.
 *
 * Measured in probe/spike_back_to_panel.py on Chrome 151: sidePanel.open({tabId})
 * called from a click handler in this window resolves, and the panel appears on
 * the tab being transcribed.
 *
 * The transcript rides across in the same hand-off snapshot pop-out uses, so the
 * switch is not a reset in either direction.
 */
let switching = false;

/**
 * What the user sees as recording, and what the receiver must therefore
 * continue: a live or restarting recognizer, OR a Start still preparing
 * (arming, first-run model download). Stop in progress is not recording.
 */
function recordingInProgress() {
  return !stopInProgress && (!!transcriber?.active
    || (!!activeStart && !activeStart.signal.aborted && el.record.getAttribute('aria-pressed') === 'true'));
}

async function releaseForTransfer() {
  switching = true;
  activeStart?.abort();
  activeStart = null;
  // A standalone model download belongs to THIS document's panel. The receiving
  // view checks the model itself, so leave nothing here waiting on an install
  // whose notice nobody can see.
  modelDownload?.abort();
  modelDownload = null;
  // A Start abandoned mid-download returns through its `!current()` branch,
  // which skips its own cleanup; an inert document must not keep a download
  // notice counting elapsed time behind the window.
  hideModelPanel();
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  await autosaveQueue;
  if (armingPromise) await armingPromise;
  // `active`, not `recognition`: between Chrome ending a session and the
  // scheduled restart there is no recognizer, but a retry timer that would fire
  // inside this document after it has released the tab.
  if (transcriber?.active) await transcriber.stop({ flushMs: 400 });
  if (mic) await mic.stop({ flushMs: 400 });
  // The receiving view continues this session. History gets its text first,
  // so the meeting is there even if the switch fails halfway.
  await saveSession();
  const payload = {
    snapshot: transcriber?.store.serialize() || new TranscriptStore().serialize(),
    micText: mic?.hasText() ? mic.store.serialize() : null,
    savedText: '',
    session,
  };
  // The session goes with the text: the receiving view becomes its only
  // writer. recoverTransfer() takes it back if the switch is cancelled.
  if (session) releaseSession(session.id);
  await teardown();
  el.record.disabled = true;
  return payload;
}

/**
 * A view that failed to receive a transfer holds only a recovery snapshot
 * (handoffBlocked). It must never stage that copy as a new transfer, announce a
 * switch the other view would wait for, or clear its own block and start
 * autosaving over the source's newer copy. Both switch controls route here.
 */
function explainReadOnlyView(action) {
  showIssue('switch', `Could not ${action}. Recording remains paused in this view. Select text and press Ctrl+C, or download it from History. Check the other view and retry the switch there; if none is open, close this view and reopen TabScribe from the toolbar icon on the meeting tab.`);
}

async function recoverTransfer(wasRunning, message, released, safeToResume = false) {
  // The session went with the transfer. Resume only once it is this view's
  // again; a receiver whose transfer failed lets go of it.
  if (safeToResume && session && !(await claimSession(session.id, SESSION_CLAIM_WAIT_MS))) {
    safeToResume = false;
  }
  switching = false;
  if (!safeToResume) {
    // A lost reply is not a cancelled transfer: the receiver may already own it.
    handedOff = true;
    handoffBlocked = true;
    el.record.disabled = true;
    el.popout.disabled = true;
    setRecording(false);
    setState('error');
    setStatus('Recording paused in this view. The switch outcome could not be confirmed.', true);
    showIssue('switch', `${message} The switch outcome could not be confirmed. This view will not record or autosave. Select text and press Ctrl+C, or download it from History. Check the other TabScribe view; if none is open, close this view and reopen TabScribe from the toolbar icon on the meeting tab.`);
    return;
  }
  handedOff = false;
  handoffBlocked = false;
  if (released) {
    el.record.disabled = false;
    const cap = await armCapture({ retries: 3 });
    if (cap.ok && wasRunning) await start({ allowMic: true });
    else if (!cap.ok) {
      setState('error');
      setStatus(`Could not restore tab audio: ${cap.error || 'click the toolbar icon on the meeting tab'}. The transcript is kept.`, true);
    }
  }
  showIssue('switch', `${message} The transcript remains in this view.`);
  el.popout.disabled = false;
  scheduleAutosave();
}

async function backToSidebar(pendingOpen) {
  el.popout.disabled = true;
  if (handoffBlocked) {
    // Same guard as popOut(): this window holds a recovery snapshot it does not
    // own. The sidebar request already went out inside the click (it needs the
    // gesture); let it settle without acting on it, and stage nothing.
    try { await pendingOpen; } catch (e) { /* not this view's concern */ }
    explainReadOnlyView('return this transcript to the sidebar');
    el.popout.disabled = false;
    return;
  }
  const wasRunning = recordingInProgress();
  let released = false;
  let safeToResume = !handedOff;
  await switchLogReset(`backToSidebar running=${wasRunning}`);
  try {
    const announced = await workerRequest({ type: 'SWITCH_PENDING', resume: wasRunning });
    if (replyIsStale(announced)) {
      noteStaleWorker('SWITCH_PENDING', announced);
      throw new Error(STALE_WORKER_MESSAGE);
    }
    if (!announced?.ok) throw new Error(`Could not prepare the sidebar: ${announced?.error || 'no reply'}`);
    await switchLog('announced SWITCH_PENDING');
    // Opening was invoked synchronously in the click handler. Its failure must
    // be known BEFORE the source releases audio or stages any transcript.
    const opened = await pendingOpen;
    await switchLog('sidePanel.open result', opened);
    if (!opened?.ok) throw new Error(`Could not reopen the sidebar: ${opened?.error || 'no reply'}`);
    setStatus('Returning to the sidebar…');
    released = true;
    const payload = await releaseForTransfer();
    await switchLog('BACK_TO_PANEL sending', { segments: payload.snapshot.segments.length, resume: wasRunning });
    safeToResume = false;
    const handed = await workerRequest({ type: 'BACK_TO_PANEL', ...payload, resume: wasRunning });
    safeToResume = handed?.ok === false && handed.safeToResume === true;
    await switchLog('BACK_TO_PANEL sent', { ok: !!handed?.ok, error: handed?.error ?? null });
    if (!handed?.ok) throw new Error(`Could not hand the transcript to the sidebar: ${handed?.error || 'no reply'}`);
    handedOff = true;
    showIssue('switch');
    window.close();
  } catch (e) {
    if (safeToResume) {
      try { await chrome.storage.session.remove('switchPending'); } catch (cleanupError) { /* expires */ }
    }
    await recoverTransfer(wasRunning, String(e?.message || e), released, safeToResume);
    if (workerStale) setStatus(STALE_WORKER_MESSAGE, true);
  }
}

/**
 * Ask Chrome to open the side panel, synchronously, inside the click.
 *
 * Separate from backToSidebar() precisely because it must run before anything is
 * awaited: sidePanel.open() needs a live user activation, and every await in the
 * handler spends it. The promise is passed along and settled later.
 */
function requestSidebarOpen() {
  try {
    if (targetTabId === undefined || targetTabId === null) {
      return Promise.resolve({ ok: false, error: 'no tab to attach to' });
    }
    return chrome.sidePanel.open({ tabId: targetTabId })
      .then(() => ({ ok: true }))
      .catch((e) => ({ ok: false, error: String(e && e.message ? e.message : e) }));
  } catch (e) {
    return Promise.resolve({ ok: false, error: String(e && e.message ? e.message : e) });
  }
}

async function popOut() {
  el.popout.disabled = true;
  if (handoffBlocked) {
    // A failed receiver owns only a recovery snapshot. OPEN_WINDOW can create a
    // new transfer, so focus the existing window directly without sending text.
    try {
      const { popoutWindowId } = await chrome.storage.session.get('popoutWindowId');
      if (!Number.isInteger(popoutWindowId) || popoutWindowId < 0) {
        throw new Error('No existing TabScribe window could be identified.');
      }
      await chrome.windows.update(popoutWindowId, { focused: true, drawAttention: true });
    } catch (e) {
      explainReadOnlyView(`focus the TabScribe window: ${e?.message || e}`);
    } finally {
      el.popout.disabled = false;
    }
    return;
  }
  // What the user sees as recording, including the restart gap after Chrome
  // ends a session and a Start still preparing: the receiver must resume it.
  const wasRunning = recordingInProgress();
  // Already handed off: this press only asks for the window to be focused.
  const focusOnly = handedOff;
  let released = false;
  let safeToResume = !handedOff;
  await switchLogReset(`popOut running=${wasRunning}`);
  try {
    // Verify the worker before interrupting the current session.
    const host = await workerRequest({ type: 'GET_HOST_WINDOW' });
    if (replyIsStale(host)) {
      noteStaleWorker('GET_HOST_WINDOW', host);
      throw new Error(STALE_WORKER_MESSAGE);
    }
    if (!host?.ok) throw new Error(`Could not open the window: ${host?.error || 'no reply'}`);
    setStatus('Opening window…');
    let payload = {};
    if (!handedOff) {
      released = true;
      payload = await releaseForTransfer();
    }
    safeToResume = false;
    const res = await workerRequest({
      type: 'OPEN_WINDOW', ...payload, resume: wasRunning, focusOnly,
      sourceWindowId: host.windowId,
      width: prefs.get().windowWidth, height: prefs.get().windowHeight,
    });
    safeToResume = released && res?.ok === false && res.safeToResume === true;
    switchLog('OPEN_WINDOW reply', { ok: !!res?.ok, reused: !!res?.reused, panelClosed: !!res?.panelClosed, windowGone: !!res?.windowGone, error: res?.error });
    if (focusOnly && res?.windowGone) {
      // The window this document handed its transcript to has been closed by
      // hand; nobody owns the tab. Take it back with the window's transcript
      // (the recovery copy), which is what the user came here to continue.
      el.popout.disabled = false;
      showIssue('switch');
      await reclaimAfterSwitch();
      return;
    }
    if (!res?.ok) throw new Error(`Could not open the window: ${res?.error || 'no reply'}`);
    if (res.reused && released) {
      // Focusing another view is not a transfer of this document's transcript.
      await recoverTransfer(wasRunning, 'Another TabScribe window is already open; this transcript was not transferred.', true, true);
      return;
    }
    handedOff = true;
    switching = false;
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    showIssue('switch');
    setState('idle');
    historyUndo = null;
    el.undoBar.hidden = true;
    el.status.textContent = res.reused ? 'TabScribe is already open in a window.'
      : res.panelClosed ? 'Moved to its own window.' : 'Moved to its own window. You can close this panel.';
    el.status.classList.remove('error');
    el.record.disabled = true;
    setRecording(false);
    el.popout.disabled = false;
    setPopoutLabel('focus');
  } catch (e) {
    if (focusOnly) {
      // This document had already handed its transcript over and only asked
      // for the window to be focused. Nothing about ownership changed: the
      // window still records. Say what failed and keep this control usable;
      // "unconfirmed transfer" would be false and would disable it for good.
      showIssue('switch', `Could not focus the TabScribe window: ${e?.message || e}. The window still holds the recording. Check it directly; if it is gone, click the TabScribe toolbar icon on the meeting tab.`);
      el.popout.disabled = false;
      if (workerStale) setStatus(STALE_WORKER_MESSAGE, true);
      return;
    }
    await recoverTransfer(wasRunning, String(e?.message || e), released, safeToResume);
    if (workerStale) setStatus(STALE_WORKER_MESSAGE, true);
  }
}

/**
 * Adopt the transcript the other view handed over.
 *
 * Both directions use this. Popping out writes the snapshot before the window is
 * created, so the window finds it immediately. Coming back cannot: the panel is
 * opened by sidePanel.open() inside the click, to keep the user's gesture, so
 * this document can load BEFORE backToSidebar() has written the snapshot. Hence
 * the short poll — without it the panel claims nothing, falls through to the
 * autosave, and the meeting stops.
 */
async function claimHandoff({ waitMs = 0 } = {}) {
  if (workerStale) return { received: false, resume: false };
  const deadline = Date.now() + waitMs;
  let restored = false;
  for (;;) {
    try {
      const res = await workerRequest({ type: 'CLAIM_HANDOFF', receiverId });
      if (!res?.ok) throw new Error(res?.error || 'The background service did not return a transcript.');
      if (res.handoffId) {
        switching = true;
        // The other view let the session go before sending it. This view
        // becomes its only writer, or stays read-only.
        if (history.isSessionMeta(res.session)
            && !(await claimSession(res.session.id, SESSION_CLAIM_WAIT_MS))) {
          throw new Error('Another TabScribe view still holds this session.');
        }
        restoreStoredTranscript(res);
        restored = true;
        const accepted = await workerRequest({ type: 'ACK_HANDOFF', handoffId: res.handoffId, receiverId });
        if (!accepted?.ok) throw new Error(accepted?.error || 'The receiver could not confirm the transcript transfer.');
        switching = false;
        handoffBlocked = false;
        showIssue('switch');
        return { received: true, resume: !!res.resume };
      }
      if (Date.now() >= deadline) {
        if (waitMs) throw new Error('The announced transcript transfer did not arrive.');
        return { received: false, resume: false };
      }
    } catch (e) {
      switching = false;
      // A failed receiver must not overwrite the source's recovery copy or arm
      // capture independently. The source will resume or show its own failure,
      // and needs the session back to resume.
      handoffBlocked = true;
      if (session) releaseSession(session.id);
      el.record.disabled = true;
      // The status may still read "Bringing the transcript back…" from the
      // announced wait; that promise is now broken and must not stand beside
      // the alert that says so.
      setState('error');
      setStatus('Recording paused in this view. The transcript transfer failed.', true);
      showIssue('switch', `Could not receive the transcript: ${e?.message || e}. Recording is paused in this view. Select any recovered text and press Ctrl+C, or download it from History. If another TabScribe view is open, check it and retry the switch there; otherwise close and reopen TabScribe from the toolbar icon on the meeting tab.`);
      return { received: false, resume: false, failed: true, restored };
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

/** What Record does with a transcript restored from an earlier document. */
function restoredStatus() {
  return session && session.endedAt !== null
    ? 'Earlier transcript restored. Press Record to start a new session.'
    : 'Earlier transcript restored. Press Record to continue it.';
}

async function refreshTarget() {
  const res = await workerRequest({ type: 'GET_TARGET' });
  if (res?.ok) {
    targetTabId = res.tabId;
    targetTitle = res.title || `tab ${res.tabId}`;
    refreshRecordTitle();
    void captureInfo.setTarget(targetTabId, targetTitle);
    showIssue('target');
  } else {
    showIssue('target', `Could not identify the meeting tab: ${res?.error || 'no reply'}. Click the TabScribe toolbar icon on that tab.`);
  }
}

/**
 * Begin transcribing.
 *
 * `gesture` says whether a live user activation is available. It is TRUE only
 * for the Start button's own click handler. Every programmatic caller — the
 * pop-out resume, the re-arm after a hand-off — passes false, because a
 * microphone request without a gesture is auto-denied with no prompt shown, and
 * reporting that as a refusal is the bug this whole path exists to avoid.
 */
let activeStart = null;
let stopInProgress = false;

async function start({ gesture = false, allowMic = false } = {}) {
  if (stopInProgress || handedOff || handoffBlocked || switching) return { ok: false, cancelled: true };
  if (activeStart && !activeStart.signal.aborted && el.record.getAttribute('aria-pressed') === 'true') {
    return { ok: false, busy: true };
  }
  activeStart?.abort();
  // A standalone model download is superseded too: Start owns model preparation
  // from here, and two writers on the same panel would fight over it.
  modelDownload?.abort();
  modelDownload = null;
  modelPreviewVersion += 1;
  const attempt = new AbortController();
  activeStart = attempt;
  const current = () => activeStart === attempt && !attempt.signal.aborted;
  el.record.disabled = true;
  // FIRST, synchronously: the user's click is a live gesture right now, and
  // everything below this line awaits, which would destroy it.
  //
  // micGranted is the load-bearing term. A side panel CANNOT show the microphone
  // prompt: without a stored grant, getUserMedia here is auto-rejected as
  // "Permission dismissed" and the panel would report a refusal the user was
  // never asked for. So it only opens the microphone once the grant already
  // exists; obtaining it is mic-permission.html's job, in a tab.
  //
  // `allowMic` covers the view switch, which has no live gesture — the document
  // is new — but does have a stored grant. With a grant in hand getUserMedia
  // cannot prompt, so there is nothing a gesture would protect, and requiring
  // one silently dropped the microphone every time the user moved between the
  // sidebar and the window.
  // `armed` keeps the microphone from ever queueing ahead of tab capture.
  const mayOpenMic = (gesture || allowMic) && armed && micGranted && !micBlocked;
  const pendingMic = mayOpenMic ? requestMicStream() : null;
  setState('starting');
  setStatus('Preparing…');
  // The toggle reads as recording from the moment the user presses it, and stays
  // usable throughout. A first-run model download takes minutes, and a control
  // that is disabled and still labelled "Start" for that whole time gives the
  // user no way to change their mind and no idea what state they are in.
  setRecording(true);
  el.record.disabled = false;

  try {
    const lang = el.lang.value;
    const localOnly = el.localOnly.checked;

    // 1. Make sure the tab audio is captured. Normally armCapture() already ran when
    //    the panel opened; this covers a re-arm after the track ended.
    const cap = await armCapture();
    if (!current()) return { ok: false, cancelled: true };
    if (!cap.ok) {
      if (cap.needsInvocation) {
        throw new Error(
          'Click the TabScribe toolbar icon on the tab you want to transcribe, ' +
          'then press Record.'
        );
      }
      throw Object.assign(new Error(cap.error || 'Could not capture this tab\'s audio.'), {
        captureBusy: cap.captureBusy,
      });
    }

    // 2. Confirm the recognition model. Capture is already open, so a first-run
    //    model download cannot cost us the activeTab grant or expire a stream id.
    if (localOnly) {
      setStatus('Checking on-device model…');
      const model = await Transcriber.ensureModel(lang, {
        allowCloudFallback: false,
        signal: attempt.signal,
        onStatus: (text) => { if (current()) setStatus(text); },
        onProgress: (info) => { if (current()) onModelProgress(info, lang); },
      });
      if (!current()) return { ok: false, cancelled: true };
      if (!model.ok) {
        if (model.availability === 'unsupported') {
          throw new Error(
            'This Chrome build does not expose on-device speech recognition. ' +
            'Use a current Google Chrome build with on-device speech enabled, or explicitly choose cloud recognition in Preferences.'
          );
        }
        throw new Error(
          `On-device model for ${lang} is "${model.availability}". ` +
          'Try another language, or uncheck "On-device only" to use the cloud service.'
        );
      }
    } else {
      hideModelPanel();
    }

    // 3. Recognize from the graph's output track. ensureTranscriber() reuses an
    //    existing instance so a transcript restored from a pop-out handoff, or kept
    //    from a previous Start/Stop cycle, is appended to rather than discarded.
    if (!current()) return { ok: false, cancelled: true };
    ensureTranscriber();
    // A new session, or the one on screen continued. Record after Stop starts
    // an empty screen once the stopped session is in History.
    await beginSession();
    if (!current()) return { ok: false, cancelled: true };
    if (graph.ctx.state === 'suspended') {
      await graph.ctx.resume();
      if (!current()) return { ok: false, cancelled: true };
      if (graph.ctx.state !== 'running') throw new Error('Chrome kept tab audio suspended. Click Record to retry audio playback.');
    }

    // The session's clock: the microphone shares it, and the file orders both
    // channels by it, also when this Start continues an earlier recording.
    transcriber.start(graph.track, { lang, processLocally: localOnly, t0: session?.startedAt });

    setRecording(true);
    el.record.disabled = false;
    if (!transcriber.running) setStatus('Starting speech recognition…');
    if (allowMic) switchLog('resume start ok');

    // Strictly after the meeting transcription is live, and never awaited into
    // its failure path: the microphone is a bonus for the saved file and must
    // not be able to break, delay, or fail the thing the user actually asked for.
    attachMic(pendingMic, lang, localOnly);
    return { ok: true };
  } catch (e) {
    if (!current()) return { ok: false, cancelled: true };
    // A failed availability poll can abandon an installation without a final
    // progress callback. Stop its UI, but retain an explicit failed-model panel.
    if (modelTimer) hideModelPanel();
    if (allowMic) switchLog('resume start FAILED', String(e && e.message ? e.message : e));
    const failure = String(e && e.message ? e.message : e);
    // The meeting failed to start, so release a microphone opened for it.
    if (pendingMic) {
      pendingMic.then((r) => stopStream(r && r.stream)).catch(() => {});
    }
    // The recognizer may already be running against the graph teardown is about
    // to destroy (transcriber.start() succeeded, then something after it threw).
    // Leaving it attached to a dead track produces an endless restart loop that
    // no longer has any audio to hear. `active` also covers a restart already
    // scheduled, which `running` would miss.
    if (transcriber?.active) {
      try { await transcriber.stop({ flushMs: 0 }); } catch (e2) { /* best effort */ }
    }
    await teardown();
    if (!current()) return { ok: false, cancelled: true };
    el.record.disabled = false;
    setRecording(false);
    setState('error');
    // A capture conflict already explains the recovery. Do not bury it in a
    // second generic failure and repeat the retry instruction.
    setStatus(e?.captureBusy ? failure
      : `Could not start transcription: ${failure} The transcript is kept. Press Record to retry.`, true);
    return { ok: false, error: failure };
  }
}

async function teardown() {
  armed = false;
  captureInfo.disconnect();
  // The microphone indicator must not stay lit after the panel lets the tab go.
  if (mic) {
    try { await mic.stop({ flushMs: 0 }); } catch (e) { /* best effort */ }
  }
  try { await graph?.cleanup(); } catch (e) { /* best effort */ }
  graph = null;
  if (stream) {
    for (const t of stream.getTracks()) {
      try { t.stop(); } catch (e) { /* best effort */ }
    }
  }
  stream = null;
}

async function stop({ reason = '' } = {}) {
  if (stopInProgress) return;
  stopInProgress = true;
  activeStart?.abort();
  activeStart = null;
  hideModelPanel();
  setRecording(false);
  el.record.disabled = true;
  setStatus('Finishing…');
  let failure = '';
  try {
    if (mic) {
      try { await mic.stop({ flushMs: 600 }); } catch (e) { /* microphone is independent */ }
    }
    if (transcriber) {
      await transcriber.stop({ flushMs: reason ? 0 : 1500 });
      render(transcriber.store);
    }
  } catch (e) {
    failure = `Could not finish speech recognition: ${e?.message || e}. The transcript is kept. Select text and press Ctrl+C, or download it from History.`;
    await teardown();
  } finally {
    stopInProgress = false;
    // A switch can finish while Stop is flushing. Its ownership and paused
    // failure must survive this older continuation.
    const transferOwnsView = handedOff || handoffBlocked || switching;
    if (!transferOwnsView) {
      await endSession();
      setState(failure ? 'error' : 'idle');
      setStatus(failure || reason || (historySaved ? 'Stopped. Saved in History.' : 'Stopped.'), !!failure);
    }
    el.record.disabled = transferOwnsView;
    setRecording(false);
  }
}

// The panel going away is the one notification this document gets: Chrome
// destroys a side panel without any prompt. The autosave is debounced, so the
// last seconds of speech may only exist in memory. Issue the pending write
// first, then release the capture so the tab is not held open. Neither is
// awaited: the document is unloading and nothing here can be waited for.
//
// Only a write that is already scheduled is issued. An unconditional flush
// from a document that has not restored anything yet (init() still waiting
// for a hand-off, or the restore itself failed) would find an empty store and
// REMOVE the previous document's recovery copy — the one thing this exists to
// protect. flushAutosave() also refuses on its own when another view owns the
// text.
function onPageHide() {
  if (autosaveTimer) void flushAutosave();
  if (historyTimer) void saveSession();
  void teardown();
}
window.addEventListener('pagehide', onPageHide);

/**
 * The surviving panel document's way back.
 *
 * popOut() asks the worker to close this panel, but sidePanel.close() is
 * best-effort: it can fail, and some Chrome builds lack it. When it fails this
 * document stays alive behind the window, inert, with handedOff = true — and
 * when the user presses Sidebar, Chrome re-shows THIS document instead of
 * creating a new one. init() never runs again, so nothing inside init() can
 * carry the meeting back. Every earlier fix lived there, which is why none of
 * them could reach this case.
 *
 * So the switch back is handled here as well: claim the hand-off, take the tab
 * back, and resume if the window was recording. Triggered by the worker the
 * moment BACK_TO_PANEL lands (the reliable path), and by focus as a fallback.
 */
let reclaiming = false;
let reclaimQueued = false;
async function reclaimAfterSwitch({ viaFocus = false } = {}) {
  if (IS_WINDOW || armed || !handedOff) return;
  // A second trigger while one reclaim is in flight (the worker's window-
  // closed broadcast racing the focus fallback) must not be dropped: the
  // in-flight one may have read the window record before it was cleared.
  if (reclaiming) { reclaimQueued = true; return; }
  reclaiming = true;
  switchLog('survivor reclaim', {viaFocus});
  try {
    // Wait for the hand-off the window announced, exactly as init() does.
    let wait = 0;
    try {
      const pending = await chrome.runtime.sendMessage({ type: 'GET_SWITCH_PENDING' });
      if (pending?.ok && pending.pending) wait = SWITCH_HANDOFF_WAIT_MS;
    } catch (e) { /* no answer: claim once, without waiting */ }
    if (wait) setStatus('Bringing the transcript back…');
    const handoff = await claimHandoff({ waitMs: wait });
    switchLog('survivor claim', {waited: wait, ...handoff});
    if (handoff.failed) return;
    // The window closed by hand, or a return arrived with no snapshot: the
    // recovery copy is the window's last autosave, minutes of speech this
    // document never heard. Adopt it exactly as a fresh panel's init() would.
    // Without this the survivor showed its pre-pop-out text, and its next
    // autosave overwrote the window's copy with that stale one.
    let restored = false;
    if (!handoff.received) {
      if (handoffBlocked) return;
      // Focus can precede SWITCH_PENDING and the return snapshot. The old
      // sidebar must not seize capture while its popup is still the owner.
      try {
        const stored = await chrome.storage.session.get('popoutWindowId');
        if (stored.popoutWindowId != null) return;
      } catch (e) { return; } // Unknown ownership is not permission to capture.
      restored = await restoreAutosave();
    }

    // The other document may still be releasing the tab, whether it handed
    // the transcript back or was closed by hand; the same retry init() uses.
    const cap = await armCapture({ retries: 6 });
    switchLog('survivor arm', cap);
    // The transcript is back in this document whether or not the tab can be
    // captured yet, and with the window gone nobody else can own it. It is the
    // owner now, exactly like a fresh panel after init(): Record and Window
    // must work, and a status that says "press Record" must not be muted by
    // the hand-off flag or point at a disabled control.
    handedOff = false;
    el.record.disabled = false;
    el.popout.disabled = false;
    setPopoutLabel('window');
    if (!cap.ok) {
      // Same wording as a fresh panel: Chrome's raw activeTab message is not a
      // remedy the user can act on.
      const carried = handoff.received ? 'Transcript restored. '
        : restored ? 'Earlier transcript restored. ' : '';
      if (cap.needsInvocation) {
        setStatus(carried + 'Click the TabScribe toolbar icon on the tab you want to transcribe, then press Record.', !handoff.received);
      } else {
        setStatus(carried + (cap.error || 'Could not take this tab back.'), true);
      }
      return;
    }

    if (handoff.resume) {
      await start({ allowMic: true });
      return;
    }
    setStatus(handoff.received
      ? 'Back in the sidebar. Press Record to continue transcribing.'
      : restored
        ? restoredStatus()
        : 'Back in the side panel. Press Record to transcribe this tab.');
  } finally {
    reclaiming = false;
    if (reclaimQueued) {
      reclaimQueued = false;
      void reclaimAfterSwitch();
    }
  }
}

if (!IS_WINDOW) {
  // The reliable triggers: the worker tells every panel document when the
  // window has handed off, and when the window was closed by hand, whether or
  // not this one ever receives focus.
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'SWITCHED_BACK' || msg?.type === 'WINDOW_CLOSED') reclaimAfterSwitch();
  });
  // Fallback for a worker that predates those messages.
  window.addEventListener('focus', () => { reclaimAfterSwitch({ viaFocus: true }); });
}

/* ------------------------------------------------------------------- output */

/* ------------------------------------------------------------- microphone */

/**
 * Open the microphone, synchronously, while the Start click's gesture is live.
 *
 * This MUST NOT be awaited before it is called. Measured on Chrome 151: a side
 * panel calling getUserMedia without a live user gesture is rejected with
 * NotAllowedError and no prompt is ever shown — which is why the panel used to
 * announce a refusal the user was never given the chance to make.
 *
 * Returns a promise for the stream request, or null when the option is off.
 * Never throws, so it cannot interfere with arming tab capture.
 */
function requestMicStream() {
  if (!el.includeMic.checked) return null;
  try {
    // Ownership matters: the instance tracks the in-flight request so turning
    // the option off while the prompt is open releases whatever arrives later.
    if (!mic) mic = new MicTranscriber({ onStateChange: onMicState, onUpdate: onMicUpdate });
    return mic.open();
  } catch (e) {
    return Promise.resolve({ ok: false, reason: 'failed',
                             error: String(e && e.message ? e.message : e) });
  }
}

/**
 * Attach an already-open microphone stream to its own recognizer.
 *
 * Called after the meeting transcription is already live, so any failure here
 * is reported where the control lives and changes nothing else.
 */
async function attachMic(pending, lang, processLocally) {
  if (!pending) return;
  let res;
  try {
    res = await pending;
  } catch (e) {
    disableMic('failed', String(e && e.message ? e.message : e));
    return;
  }
  // 'cancelled' is the user's own doing, not a failure to report.
  if (!res.ok) {
    if (res.reason !== 'cancelled') disableMic(res.reason, res.error);
    return;
  }
  // `active`, not `recognition`: the meeting is still being recorded while the
  // recognizer waits for its scheduled restart, and the microphone must not be
  // silently dropped because the stream arrived during that gap.
  if (!el.includeMic.checked || !transcriber?.active
      || el.record.getAttribute('aria-pressed') !== 'true') { stopStream(res.stream); return; }

  try {
    if (!mic) mic = new MicTranscriber({ onStateChange: onMicState, onUpdate: onMicUpdate });
    if (mic.running) { stopStream(res.stream); return; }
    const started = await mic.start(res.stream, {
      lang,
      processLocally,
      // The meeting's clock, so merged turns land where they were spoken.
      t0: transcriber?.t0 || 0,
    });
    if (!started.ok) { disableMic(started.reason, started.error); return; }
    setMicHint('Your microphone is being transcribed into the saved file, and shown live when You is on.', false);
  } catch (e) {
    stopStream(res.stream);
    disableMic('failed', String(e && e.message ? e.message : e));
  }
}

function setMicHint(text, denied) {
  el.micHint.textContent = text;
  el.micHint.classList.toggle('denied', !!denied);
}

/**
 * The microphone indicator in the toolbar.
 *
 * One glance should answer "is my voice being saved?". The states are distinct
 * because the remedies are distinct, and each carries its meaning in the
 * accessible name and tooltip rather than in colour alone:
 *
 *   off              the option is unticked — nothing to fix
 *   needs-permission no grant yet; pressing it opens the page that can ask
 *   recording        actually transcribing into the saved file
 *   blocked          Chrome is refusing; only Chrome's own UI can undo that
 *   error            it failed for some other reason, named in the hint
 */
function setMicIndicator(permissionState) {
  let state = 'off';
  let label = 'Microphone off. Your own speech is not saved.';

  if (el.includeMic.checked) {
    if (mic?.running) {
      state = 'recording';
      label = 'Microphone on. Your speech is being added to the saved transcript.';
    } else if (permissionState === 'denied') {
      state = 'blocked';
      label = 'Microphone blocked by Chrome. Allow it from the address-bar icon.';
    } else if (micBlocked) {
      state = 'error';
      label = el.micHint.textContent;
    } else if (permissionState !== 'granted') {
      state = 'needs-permission';
      label = 'Allow microphone so your own speech is saved';
    } else {
      state = 'off';
      label = 'Microphone ready. It starts with the next recording.';
    }
  }

  el.micStatus.dataset.state = state;
  el.micStatus.setAttribute('aria-label', label);
  el.micStatus.title = label;
  // Only one state has an action behind it; the others are status, not buttons.
  el.micStatus.disabled = state !== 'needs-permission';
}

/**
 * Reflect the real permission state in the preferences row.
 *
 * Called on load and whenever the option is ticked, so the panel never implies
 * the microphone is working when the grant does not exist.
 */
async function refreshMicPermission() {
  const state = await MicTranscriber.permissionState();
  micGranted = state === 'granted';
  el.micGrant.hidden = !el.includeMic.checked || micGranted;
  setMicIndicator(state);
  if (!el.includeMic.checked) return state;
  // Permission is not recognition health. Keep a terminal reason until a
  // deliberate retry or a successful microphone start clears micBlocked.
  if (micBlocked) return state;
  showIssue('microphone');
  if (micGranted) {
    setMicHint('Your own speech is added to the downloaded transcript, and shown '
      + 'live when You is on.', false);
  } else if (state === 'denied') {
    setMicHint('Chrome is blocking the microphone for TabScribe. Allow it from the '
      + 'address-bar icon, then press Record again.', true);
  } else {
    setMicHint('Your own speech is added to the downloaded transcript, and shown '
      + 'live when You is on. Chrome needs to ask for the microphone once.', false);
  }
  return state;
}

/**
 * Open the page that can actually ask. A side panel cannot show the prompt, so
 * this is the only way to obtain the grant (measured — see mic-permission.js).
 */
async function openMicPermissionPage() {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL('mic-permission.html') });
  } catch (e) {
    setMicHint(`Could not open the microphone page: ${e && e.message ? e.message : e}`, true);
  }
}

/**
 * The permission page reports its outcome through chrome.storage.local (see
 * mic-permission.js report()), and promises the user that TabScribe will use
 * the microphone "automatically from now on". This document is usually still
 * open when that lands, so it re-reads the real permission state rather than
 * trusting the report, and — if a meeting is being recorded with the option on
 * — opens the microphone now instead of on some later Record press. With a
 * grant in hand getUserMedia cannot prompt, so no gesture is needed.
 */
async function onMicGrantReported(changes, area) {
  if (area !== 'local' || !changes.micGrant) return;
  // "granted" means getUserMedia just succeeded on that page: a device-busy or
  // denied failure recorded earlier this session no longer describes anything,
  // and keeping it would make Start skip the microphone the user just allowed.
  if (changes.micGrant.newValue?.outcome === 'granted') micBlocked = false;
  const state = await refreshMicPermission();
  if (state !== 'granted' || !el.includeMic.checked || !transcriber?.active
      || el.record.getAttribute('aria-pressed') !== 'true' || mic?.running) return;
  // The meeting's settings, not the controls: those apply at the next recording.
  const { lang, processLocally } = transcriber.options;
  attachMic(requestMicStream(), lang, processLocally);
}
chrome.storage.onChanged.addListener(onMicGrantReported);

/**
 * The microphone died on its own — permission revoked mid-session, device
 * unplugged, recognizer gave up. Without this the panel keeps claiming the
 * microphone is being transcribed when it no longer is.
 */
function onMicState(state) {
  if (state.running) micBlocked = false;
  else if (state.reason || state.error) {
    disableMic(state.reason || 'failed', state.error);
  }
  // Whatever happened, the toolbar indicator must stop claiming the old state.
  refreshMicPermission();
  if (state.running || micBlocked) return;
  // A clean stop while the option is still on: do not leave the success wording
  // standing, since nothing is being captured any more.
  if (el.includeMic.checked && !el.micHint.classList.contains('denied')
      && /being transcribed/.test(el.micHint.textContent)) {
    setMicHint('The microphone stopped. Your own speech is no longer being added.', false);
  }
}

/**
 * Report a microphone failure where the control lives, and stop retrying it.
 *
 * The status line is reserved for the meeting transcription; a microphone
 * problem must never read like a recognition failure. The checkbox is left ON:
 * the user asked for this, and a transient problem (device busy, prompt
 * dismissed) should not silently revoke the setting for every future meeting.
 * Only this session stops trying, via micBlocked.
 */
function onMicUpdate() {
  // With You on, your lines are drawn as they arrive; render() schedules the saves.
  const store = lastStore || transcriber?.store;
  if (showingMic() && store) { render(store); return; }
  scheduleAutosave();
  scheduleHistorySave();
}

function disableMic(reason, error = '') {
  micBlocked = true;
  const message = MIC_MESSAGES[reason] || MIC_MESSAGES.failed;
  setMicHint(`${message} The meeting transcript is unaffected.`, true);
  const remedy = reason === 'no-device'
    ? 'Connect a microphone, then turn the microphone off and on in Preferences to retry.'
    : reason === 'device-busy'
      ? 'Close other apps using the microphone, then turn the microphone off and on in Preferences to retry.'
      : 'To retry, turn the microphone off and on in Preferences.';
  showIssue('microphone', `${el.micHint.textContent} ${remedy}`);
  setMicIndicator(micGranted ? 'granted' : 'unknown');
  if (error) console.warn('TabScribe microphone:', reason, error);
}

/** The file text: the meeting alone, or merged with the user's own speech. */
function transcriptText(meeting, microphone) {
  const timestamps = el.timestamps.checked;
  if (!el.includeMic.checked || !microphone || microphone.isEmpty()) {
    return meeting.toText({ timestamps });
  }
  try {
    return mergeTranscripts(meeting, microphone, { timestamps });
  } catch (e) {
    // The output boundary must disclose any fallback; never claim mic inclusion.
    throw new Error(`Microphone text could not be included: ${e?.message || e}. Both transcripts are kept`);
  }
}

/** A History session's transcript stores, read back from its saved text. */
function storedTranscript(data) {
  const meeting = new TranscriptStore();
  meeting.restore(data.snapshot);
  let microphone = null;
  if (data.micText != null) {
    microphone = new TranscriptStore();
    microphone.restore(data.micText);
  }
  return { meeting, microphone };
}

// Only the latest selection may own fallback writes and feedback.
let clipboardRequestId = 0;

async function writeClipboard(text, requestId) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // A delayed rejection must not replace a newer successful clipboard write.
    if (requestId !== clipboardRequestId) return false;
    // The Clipboard API refuses to write from an unfocused document; fall back to
    // a scratch textarea, which does not disturb the transcript selection because
    // the previous selection is restored afterwards.
    //
    // Selecting the scratch element also moves KEYBOARD FOCUS. Restoring the
    // ranges brought the highlight back but left focus on the body, so the
    // reader's next Tab started from the top of the panel. Focus is restored
    // alongside the selection, and in a `finally` so a throwing execCommand
    // cannot stand the user in a stripped state or leak the scratch node.
    const sel = window.getSelection();
    const saved = [];
    for (let i = 0; i < sel.rangeCount; i += 1) saved.push(sel.getRangeAt(i).cloneRange());
    const previouslyFocused = document.activeElement;

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    try {
      document.body.appendChild(ta);
      ta.select();
      return document.execCommand('copy');
    } catch (e2) {
      return false;
    } finally {
      ta.remove();
      sel.removeAllRanges();
      for (const range of saved) sel.addRange(range);
      // preventScroll: returning focus must not also move the reader's view.
      if (previouslyFocused && previouslyFocused.isConnected
          && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus({ preventScroll: true });
      }
    }
  }
}

/*
 * There is deliberately no beforeunload handler.
 *
 * An earlier version showed Chrome's "You have unsaved progress" dialog. It was
 * removed at the user's request after session recovery was added. Neither copy
 * is a guarantee: the autosave lasts only as long as the browser session, and
 * History is written at most every 30 seconds, so Chrome ending abruptly can
 * lose the last seconds of a session. Failed writes are reported.
 *
 * It also never fired in the side panel — Chrome destroys that document without
 * running the prompt — so keeping it would have meant a warning that appeared in
 * one view and not the other.
 */

/** Local time: the name people look for in Downloads. A UTC stamp can carry the wrong hour or date. */
function transcriptFileName(startedAt) {
  const at = new Date(startedAt);
  const pad = (n) => String(n).padStart(2, '0');
  return `transcript-${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
    + `-${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}.txt`;
}

/** Ask Chrome to save `text` as `name`. False, with the reason shown, when it could not. */
function saveTextFile(name, text) {
  let url = null;
  try {
    // Losing a meeting to a silent failure is the worst outcome this UI has,
    // so the one unavoidable output path reports when it did not work.
    url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
  } catch (e) {
    if (url) { try { URL.revokeObjectURL(url); } catch (e2) { /* nothing to revoke */ } }
    showIssue('download', `Could not save the transcript: ${e && e.message ? e.message : e}. `
      + 'Select the text and press Ctrl+C, then paste it somewhere safe.');
    return false;
  }
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* already released */ } }, 5000);
  return true;
}

/**
 * Download a History entry. The session on screen is written from memory, so
 * the file has everything said so far; any other session from History.
 *
 * An anchor starts a request and can observe neither completion nor a save
 * dialog the user dismissed, so the acknowledgement says the download was
 * requested, not that the file is on disk.
 */
async function downloadHistoryEntry(entry, control) {
  let meeting, microphone;
  if (entry.id === session?.id) {
    meeting = transcriber?.store ?? new TranscriptStore();
    microphone = mic?.store ?? null;
  } else {
    try {
      const data = await history.load(entry.id);
      if (!data) throw new Error('its text is missing');
      ({ meeting, microphone } = storedTranscript(data));
    } catch (e) {
      showIssue('download', `Could not read this session from History: ${e?.message || e}.`);
      return false;
    }
  }
  let text, microphoneWarning = '';
  try { text = transcriptText(meeting, microphone); } catch (e) {
    // The optional channel must not block export of the core meeting.
    text = meeting.toText({ timestamps: el.timestamps.checked });
    microphoneWarning = `This download contains meeting audio only. ${e?.message || e}.`;
  }
  if (!text) {
    confirmAction('Nothing to download', 'Nothing to download yet.', control);
    return false;
  }
  const name = transcriptFileName(entry.startedAt);
  if (!saveTextFile(name, text)) return false;
  showIssue('download');
  showIssue('microphone-export', microphoneWarning);
  const withMic = !microphoneWarning && el.includeMic.checked && microphone && !microphone.isEmpty();
  confirmAction('Download requested', `Download requested: ${name}${withMic ? ', including your microphone' : ''}`
    + `${microphoneWarning ? ', meeting only' : ''}. Check Chrome’s downloads.`, control);
  return true;
}

// The ONLY caller with a live user activation, and so the only one that may ask
// for the microphone. Wrapped rather than passed directly: the click event
// object would otherwise arrive as the options argument.
// One control: press to start, press again to stop. gesture:true only here,
// because this is the sole caller with a live user activation.
el.record.addEventListener('click', () => {
  if (el.record.getAttribute('aria-pressed') === 'true') return stop();
  return start({ gesture: true });
});
el.undoClear.addEventListener('click', () => { void undoHistoryDelete(); });
el.undoDismiss.addEventListener('click', () => {
  historyUndo = null;
  el.undoBar.hidden = true;
});
// Another TabScribe view (a panel in another window) saved or deleted a session.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some((key) => key.startsWith('historyMeta:'))) {
    void refreshHistory();
  }
});
// One control, two directions. In the panel it pops out; in the window it goes
// back. The sidebar request is issued FIRST and synchronously, because
// sidePanel.open() needs the click's user activation and backToSidebar() awaits
// several things before it would otherwise get there.
el.popout.addEventListener('click', () => {
  if (!IS_WINDOW) return popOut();
  const pendingOpen = requestSidebarOpen();
  return backToSidebar(pendingOpen);
});
el.downloadModel.addEventListener('click', downloadModelNow);
el.retryModel.addEventListener('click', retryModel);
el.historyBtn.addEventListener('click', () => setHistoryOpen(el.historyView.hidden));
el.prefsBtn.addEventListener('click', (event) => {
  const opening = el.prefsPanel.hidden;
  setPrefsOpen(opening);
  // Keyboard and assistive-tech activation enters the disclosed settings.
  // Pointer activation leaves the user's transcript selection alone.
  if (opening && event.detail === 0) {
    el.prefsPanel.scrollTop = 0;
    el.lang.focus({ preventScroll: true });
  }
});
for (const control of [el.theme, el.fontSize]) {
  control.addEventListener('change', () => {
    const values = {theme: el.theme.value, fontSize: Number(el.fontSize.value)};
    applyReadingPrefs(values);
    prefs.set(values);
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  // Escape closes History, then Preferences, one at a time, and leaves focus on
  // the control that opened it, so Enter opens it again.
  if (!el.historyView.hidden) {
    setHistoryOpen(false);
    el.historyBtn.focus();
    event.preventDefault();
  } else if (!el.prefsPanel.hidden) {
    setPrefsOpen(false);
    el.prefsBtn.focus();
    event.preventDefault();
  }
});
el.copyToast.addEventListener('change', savePrefsFromUi);
el.timestamps.addEventListener('change', () => {
  savePrefsFromUi();
  if (lastStore) render(lastStore);
});
el.autoscroll.addEventListener('change', savePrefsFromUi);
el.includeMic.addEventListener('change', () => {
  // With the microphone off nothing new could appear under You, so it goes off too.
  if (!el.includeMic.checked && showingMic()) {
    setShowingMic(false);
    rebuildTranscript();
  }
  savePrefsFromUi();
  if (el.includeMic.checked) {
    // A deliberate re-tick is the user asking to try again.
    micBlocked = false;
    // Ticking is a gesture, but a gesture is not enough in a side panel: without
    // a stored grant the request is auto-rejected with no prompt. Ask for the
    // stream only when the grant already exists; otherwise show the button that
    // opens the page which CAN prompt.
    if (micGranted && transcriber?.active && !mic?.running) {
      // The meeting's settings, not the controls: those apply at the next recording.
      const { lang, processLocally } = transcriber.options;
      attachMic(requestMicStream(), lang, processLocally);
    }
    refreshMicPermission();
  } else if (mic) {
    // Turning it off releases the microphone immediately. Text already captured
    // is kept: the user may re-enable before saving, and silently discarding it
    // on a stray click would be the destructive choice.
    mic.stop({ flushMs: 0 });
    setMicHint('Microphone off. Your own speech will not be added to the saved file.', false);
    el.micGrant.hidden = true;
  } else {
    setMicHint('Microphone off. Your own speech will not be added to the saved file.', false);
    el.micGrant.hidden = true;
  }
});
el.micGrant.addEventListener('click', openMicPermissionPage);
el.clearScreen.addEventListener('click', clearScreen);
el.you.addEventListener('click', () => {
  const on = !showingMic();
  setShowingMic(on);
  rebuildTranscript();
  if (on && !el.includeMic.checked) {
    // Nothing the microphone did not capture can be shown: You turns it on.
    // The setting's own handler saves both and attaches a running microphone.
    el.includeMic.checked = true;
    el.includeMic.dispatchEvent(new Event('change'));
  } else {
    savePrefsFromUi();
  }
});
el.showHidden.addEventListener('click', showHidden);
// The indicator is only actionable in the state that has an action: no grant yet.
el.micStatus.addEventListener('click', () => {
  if (el.micStatus.dataset.state === 'needs-permission') openMicPermissionPage();
});
el.selectToCopy.addEventListener('change', () => {
  savePrefsFromUi();
  // Turning it on mid-selection should not retroactively copy what is already
  // highlighted — the user did not make that selection under this setting.
  lastAutoCopied = el.selectToCopy.checked
    ? (transcriptSelection()?.toString().trim() || '')
    : '';
});
el.lang.addEventListener('change', () => {
  savePrefsFromUi();
  if (el.localOnly.checked) previewModelState();
});
el.localOnly.addEventListener('change', () => {
  savePrefsFromUi();
  if (el.localOnly.checked) previewModelState();
  else hideModelPanel();
});

/**
 * Warn about the one-time download BEFORE the user presses Start, so a slow
 * connection is not a surprise mid-session. This only reads state; it never starts
 * a download on its own.
 */
let modelPreviewVersion = 0;
async function previewModelState() {
  const version = ++modelPreviewVersion;
  if (!el.localOnly.checked) { hideModelPanel(); return; }
  const lang = el.lang.value;
  let availability;
  try { availability = await Transcriber.availability(lang, true); } catch (e) {
    if (version === modelPreviewVersion) onModelProgress({ phase: 'failed', error: `Could not check the speech model: ${e?.message || e}` }, lang);
    return;
  }
  if (version !== modelPreviewVersion || el.record.getAttribute('aria-pressed') === 'true') return;
  if (availability === 'available') { hideModelPanel(); return; }

  if (availability === 'downloading') {
    onModelProgress({ phase: 'downloading', availability }, lang);
    return;
  }
  if (availability === 'downloadable') {
    showModelPanel({
      title: 'First run needs a one-time download',
      body: `Transcribing ${langName(lang)} on-device needs Chrome's speech model — ` +
            'roughly 300 MB, downloaded once. Download it now, or press Record and it ' +
            'will download automatically; on a slow connection expect several minutes.',
      state: 'Not downloaded yet',
      phase: 'idle',
      hint: false,
    });
    el.downloadModel.hidden = false;
    el.retryModel.hidden = true;
    return;
  }
  onModelProgress({ phase: availability === 'unsupported' ? 'unsupported' : 'unavailable',
                    availability }, lang);
}

// Arm capture immediately: the panel opened because the user just clicked the
// toolbar action, and that invocation is what authorises tabCapture. Waiting until
// Start risks losing the grant, and a stream id minted now would expire during a
// first-run model download.
//
// In window mode the transcript handed over by the side panel is restored first, so
// the text is on screen even if arming turns out to be slow.
async function init() {
  // Preferences first, before anything reads a control. Applying them later
  // makes the UI visibly flip, and worse, the model check and capture arming
  // below would run against defaults rather than the user's chosen values.
  prefs.onError(({ operation, error }) => {
    showIssue(`prefs-${operation}`, error ? operation === 'load'
      ? `Saved preferences could not be loaded: ${error}. Defaults are in use with the microphone kept off for safety; check Preferences before recording.`
      : `Preferences could not be saved: ${error}. This view uses your choices, but they may reset when reopened. Change a preference to retry.`
      : '');
    // A later write re-read the saved values successfully: the controls were
    // showing the safety fallback, so bring them back to what the user saved
    // (plus the change they just made). Language and mode apply at the next
    // recording; the microphone starts with the next Record.
    if (operation === 'load' && !error && prefs.isLoaded()) {
      applyPrefs(prefs.get());
      void refreshMicPermission();
    }
  });
  applyPrefs(await prefs.load());
  // The view-switch control names the view it goes TO, not the one it is in.
  // Both states route through the same mapping: setting only the window case
  // here left a fresh panel on the HTML's hardcoded name while a reclaimed one
  // used the mapping's, so identical views announced differently.
  setPopoutLabel(IS_WINDOW ? 'sidebar' : 'window');
  // Read the real grant state before anything reports on the microphone. This
  // never prompts; it only decides whether Start may open the microphone and
  // whether the "Allow microphone…" button is offered.
  await refreshMicPermission();

  // Is the worker the same build as this document? One round trip, on a
  // message every worker has always answered, so an old worker replies too —
  // just without a version. Checked before anything that depends on the newer
  // messages, so a mismatch is reported here rather than surfacing later as a
  // hand-off that silently fails.
  try {
    const hello = await chrome.runtime.sendMessage({ type: 'GET_TARGET' });
    if (replyIsStale(hello)) noteStaleWorker('startup', hello);
  } catch (e) { /* the worker may be waking; the switch path re-checks */ }

  // Either view may be handed a transcript. The window receives one when the
  // user pops out; the side panel receives one when they press Sidebar to come
  // back. Claiming it in only one direction is what made the switch back stop
  // recording: the panel fell through to the autosave, which carries text but no
  // resume flag, so the meeting quietly ended.
  //
  // When a switch is genuinely in flight the window says so BEFORE its teardown,
  // so the wait tracks the actual hand-off rather than a guess at how long a
  // recognizer takes to flush. A fixed timer was the second version of this bug:
  // fast enough in a warm test, too short for a real meeting.
  let handoffWait = 0;
  if (!IS_WINDOW) {
    try {
      const pending = await chrome.runtime.sendMessage({ type: 'GET_SWITCH_PENDING' });
      if (pending?.ok && pending.pending) handoffWait = SWITCH_HANDOFF_WAIT_MS;
    } catch (e) { /* no worker answer: do not wait */ }
  }
  // Say so while waiting: this is the one path where the panel can sit for a
  // couple of seconds before showing anything, and an empty panel reads as a
  // lost meeting.
  if (handoffWait) setStatus('Bringing the transcript back…');
  let handoff = await claimHandoff({ waitMs: handoffWait });
  if (handoff.failed) {
    // Read-only recovery is safe even when ownership could not be confirmed.
    // Keep a validated handoff instead of replacing it with an older autosave.
    if (!handoff.restored) await restoreAutosave();
    return;
  }
  if (handoffWait || handoff.received) {
    switchLog('init claim', {waited: handoffWait, ...handoff});
  }

  // A pop-out hand-off carries its own text; otherwise pick up whatever the last
  // panel document left behind. Closing the side panel destroys it without any
  // warning from Chrome, so this is what keeps a meeting from disappearing.
  let restored = false;
  if (!handoff.received) {
    restored = await restoreAutosave();
  }

  await refreshTarget();
  // Retry here specifically: when this document was opened by the view switch,
  // the other view may still be releasing the tab. Every other caller wants the
  // immediate answer.
  const cap = await armCapture({ retries: handoff.received ? 6 : 0 });
  if (handoff.received) switchLog('init arm', cap);

  if (!cap.ok) {
    // A restored transcript is still here even when this tab cannot be captured
    // — reopening the panel on the wrong tab must not read as "your text is
    // gone". Say both things, in that order.
    const carried = restored ? 'Earlier transcript restored. ' : '';
    if (cap.needsInvocation) {
      setStatus(carried
        + 'Click the TabScribe toolbar icon on the tab you want to transcribe.');
    } else {
      setStatus(carried + (cap.error || 'Could not capture this tab\'s audio.'),
                !restored);
    }
    return;
  }

  if (handoff.resume) {
    // The other view was transcribing when the user switched; pick up where it
    // left off rather than making them press Record again.
    //
    // allowMic: there is no live gesture here — this document was just created —
    // but the microphone grant is stored, so getUserMedia cannot prompt and the
    // gesture would protect nothing. Without this the microphone was dropped on
    // every switch, and the indicator went green to grey with no explanation.
    await start({ allowMic: true });
    if (el.includeMic.checked && micGranted && !mic?.running) {
      setMicHint('The microphone did not reopen. Press Record twice to retry it.', false);
    }
    return;
  }
  if (restored) {
    setStatus(restoredStatus());
    return;
  }
  setStatus(handoff.received
    ? (IS_WINDOW
        ? 'Moved to this window. Press Record to continue transcribing.'
        : 'Back in the sidebar. Press Record to continue transcribing.')
    : 'Ready. Press Record to transcribe this tab.');

  // Surface the one-time download requirement up front rather than at Start.
  previewModelState();
}

// init() returns early on several paths, so the one thing that must be said
// regardless of how it ended is said here, after it: a worker from an older
// build than this document. Every later feature quietly misbehaves against
// one, and the user cannot tell that from any other bug.
init().catch((error) => {
  setRecording(false);
  el.record.disabled = false;
  setState('error');
  showIssue('startup', `TabScribe could not finish opening: ${error?.message || error}. Select any text and press Ctrl+C, or download it from History before reopening TabScribe.`);
}).finally(() => {
  if (workerStale) setStatus(STALE_WORKER_MESSAGE, true);
});
