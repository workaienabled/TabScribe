import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Transcriber, TranscriptStore } from '../extension/transcriber.js';
import { MicTranscriber, mergeTranscripts } from '../extension/mic.js';
import { isSessionMeta } from '../extension/history.js';

const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');

// Run the production session functions unchanged. History storage, timers, the
// clock and the DOM are controlled boundaries; transcript stores are real.
function controller(names, bindings) {
  const functions = names.map(name => {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'));
    assert.ok(match, `production function ${name} exists`);
    return match[0];
  });
  const context = vm.createContext(bindings);
  vm.runInContext(functions.join('\n'), context, { filename: 'sidepanel-history.js' });
  return context;
}

function element() {
  return {
    textContent: '', hidden: false, disabled: false, style: {}, checked: false,
    focus() {}, contains: () => false, replaceChildren(...children) { this.children = children; },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  };
}

function fakeHistory() {
  const saved = new Map();
  const calls = [];
  let failing = false;
  let n = 0;
  return {
    calls, saved,
    fail(on = true) { failing = on; },
    isSessionMeta,
    createSessionId: () => `id-${++n}`,
    async save(meta, data) {
      calls.push(['save', structuredClone(meta), structuredClone(data)]);
      if (failing) throw new Error('QUOTA_BYTES quota exceeded');
      saved.set(meta.id, { meta: structuredClone(meta), data: structuredClone(data) });
    },
    async remove(id) {
      calls.push(['remove', id]);
      const entry = saved.get(id);
      saved.delete(id);
      return entry ? structuredClone(entry) : null;
    },
    async restore(entry) {
      calls.push(['restore', entry.meta.id]);
      saved.set(entry.meta.id, structuredClone(entry));
    },
    async load(id) { return structuredClone(saved.get(id)?.data ?? null); },
    async list() { return [...saved.values()].map(v => structuredClone(v.meta)); },
  };
}

// The recovery copy's store, chrome.storage.session.
function sessionArea() {
  const items = new Map();
  return {
    items,
    async set(values) { for (const [key, value] of Object.entries(values)) items.set(key, structuredClone(value)); },
    async remove(key) { items.delete(key); },
    async get(key) { return items.has(key) ? { [key]: structuredClone(items.get(key)) } : {}; },
  };
}

const FUNCTIONS = ['hasTranscriptText', 'sessionData', 'newSession', 'adoptSession', 'scheduleHistorySave',
  'saveSession', 'beginSession', 'endSession', 'resetTranscript', 'restoreStoredTranscript',
  'deleteHistoryEntry', 'undoHistoryDelete', 'storedTranscript', 'transcriptText',
  'flushAutosave', 'scheduleAutosave', 'restoreAutosave', 'claimSession', 'releaseSession'];

// Each setup() is one TabScribe view. Views made from the same `shared` use one
// History, one recovery copy and one lock space, as views in one browser do;
// Node's Web Locks stand in for Chrome's, under a name prefix per browser.
let browsers = 0;

function setup({ recording = false, title = 'Weekly sync – Google Meet', shared = {} } = {}) {
  const clock = { now: 1_700_000_000_000 };
  class FakeDate extends Date { static now() { return clock.now; } }
  const timers = new Map();
  let nextTimer = 0;
  const issues = new Map();
  const history = shared.history ?? fakeHistory();
  const area = shared.area ?? sessionArea();
  const lockSpace = shared.lockSpace ?? `test-browser-${++browsers}:`;
  const el = Object.fromEntries(['transcript', 'empty', 'jumpLatest', 'undoBar', 'undoLabel',
    'timestamps', 'includeMic'].map(name => [name, element()]));
  el.undoBar.hidden = true;
  el.includeMic.checked = true;
  let h;
  const transcriber = new Transcriber({ onUpdate: store => h.render(store) });
  const mic = new MicTranscriber({ onUpdate: () => h.render(transcriber.store) });
  transcriber.t0 = mic.t0 = 100000;
  h = controller(FUNCTIONS, {
    el, history, transcriber, mic, Date: FakeDate, TranscriptStore, MicTranscriber, mergeTranscripts,
    session: null, historyTimer: null, historySaved: false, historyUndo: null,
    HISTORY_SAVE_MS: 30000, HISTORY_LATE_SAVE_MS: 1200, targetTitle: title, savedText: '',
    handedOff: false, handoffBlocked: false, switching: false,
    nodes: new Map(), arrival: new Map(), screenHidden: new Set(), heldUpdates: false, following: true,
    autosaveTimer: null, lastStore: null,
    AUTOSAVE_KEY: 'liveTranscript', autosaveQueue: Promise.resolve(), autosaveBlocked: false,
    chrome: { storage: { session: area } },
    locks: navigator.locks, AbortSignal, SESSION_LOCK: `${lockSpace}session:`, SESSION_CLAIM_WAIT_MS: 50,
    ownedSessions: new Map(), sessionReleases: new Map(),
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    window: { getSelection: () => ({ anchorNode: null, removeAllRanges() {} }) },
    showIssue(key, message) { if (message) issues.set(key, message); else issues.delete(key); },
    confirmAction() {}, refreshSelectionUi() {}, refreshHistory: async () => {},
    onMicState() {}, onMicUpdate() {},
    ensureTranscriber: () => transcriber,
    recordingInProgress: () => recording,
    render(store) {
      h.lastStore = store;
      el.transcript.textContent = store.liveSegments().map(s => s.text).join(' ');
      h.scheduleAutosave();
      h.scheduleHistorySave();
    },
  });
  const say = (text, at = 1000) => transcriber.store.update(transcriber.store.segments.length, text, true, at);
  const fire = async () => {
    const pending = [...timers.entries()];
    timers.clear();
    for (const [, t] of pending) await t.fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  // What a reopened panel would restore, once every issued write has landed.
  const copy = async () => {
    await h.autosaveQueue;
    return area.items.get('liveTranscript') ?? null;
  };
  return { h, el, history, transcriber, mic, clock, timers, issues, say, fire, copy,
    shared: { history, area, lockSpace },
    setRecording(on) { recording = on; },
    // Chrome releases a closed view's locks.
    close() { for (const id of [...(h.ownedSessions?.keys() ?? [])]) h.releaseSession(id); } };
}

test('Record opens a session named after the tab being transcribed', async () => {
  const { h, clock } = setup();
  await h.beginSession();
  assert.deepEqual({ ...h.session }, {
    id: 'id-1', title: 'Weekly sync – Google Meet', startedAt: clock.now, updatedAt: clock.now, endedAt: null,
  });
});

test('Record while a session is still open continues it', async () => {
  const { h, say } = setup();
  await h.beginSession();
  say('First words.');
  await h.beginSession();
  assert.equal(h.session.id, 'id-1');
  assert.equal(h.transcriber.store.toText(), 'First words.');
});

test('Stop writes the session to History once, with its exact text and end time', async () => {
  const { h, history, clock, say, mic } = setup();
  await h.beginSession();
  say('We agreed to ship on Friday.');
  mic.store.update(0, 'Sounds good to me.', true, 2000);
  clock.now += 5 * 60000;
  await h.endSession();
  const saves = history.calls.filter(([op]) => op === 'save');
  assert.equal(saves.length, 1);
  const [, meta, data] = saves[0];
  assert.equal(meta.endedAt, clock.now);
  assert.equal(meta.updatedAt, clock.now);
  const meeting = new TranscriptStore(); meeting.restore(data.snapshot);
  const microphone = new TranscriptStore(); microphone.restore(data.micText);
  assert.equal(meeting.toText(), 'We agreed to ship on Friday.');
  assert.equal(microphone.toText(), 'Sounds good to me.');
  assert.equal(h.historySaved, true);
});

test('Record after a saved Stop starts an empty screen and a new session', async () => {
  const { h, say, mic } = setup();
  await h.beginSession();
  say('The first meeting.');
  mic.store.update(0, 'My own words.', true, 2000);
  await h.endSession();
  await h.beginSession();
  assert.equal(h.session.id, 'id-2');
  assert.equal(h.session.endedAt, null);
  assert.equal(h.transcriber.store.isEmpty(), true);
  assert.equal(h.mic.hasText(), false);
  assert.equal(h.el.transcript.textContent, '');
});

test('Record after a Stop whose History write failed keeps the text in the same session', async () => {
  const { h, history, issues, say } = setup();
  await h.beginSession();
  say('Do not lose this.');
  history.fail();
  await h.endSession();
  assert.equal(h.historySaved, false);
  assert.match(issues.get('history'), /Could not save this session to History: QUOTA_BYTES quota exceeded/);
  await h.beginSession();
  assert.equal(h.session.id, 'id-1');
  assert.equal(h.session.endedAt, null);
  assert.equal(h.transcriber.store.toText(), 'Do not lose this.');
});

test('Record after a Stop retries the History write and starts fresh once it succeeds', async () => {
  const { h, history, issues, say } = setup();
  await h.beginSession();
  say('Saved on the second try.');
  history.fail();
  await h.endSession();
  history.fail(false);
  await h.beginSession();
  assert.equal(history.saved.get('id-1').meta.endedAt !== null, true);
  assert.equal(h.session.id, 'id-2');
  assert.equal(h.transcriber.store.isEmpty(), true);
  assert.equal(issues.has('history'), false);
});

test('while the session grows, History is written at most once per 30 seconds', async () => {
  const { h, history, timers, say, fire } = setup({ recording: true });
  await h.beginSession();
  for (const words of ['One.', 'Two.', 'Three.']) { say(words); h.render(h.transcriber.store); }
  // The recovery copy has its own 1.2-second timer.
  const historyTimers = () => [...timers.values()].filter(timer => timer.ms === 30000);
  assert.equal(historyTimers().length, 1);
  assert.equal(history.calls.length, 0);
  await fire();
  const saves = history.calls.filter(([op]) => op === 'save');
  assert.equal(saves.length, 1);
  assert.equal(saves[0][1].endedAt, null);
  say('Four.'); h.render(h.transcriber.store);
  assert.equal(historyTimers().length, 1);
});

test('an open History tab lists the session being recorded once it has text', async () => {
  const { h, say } = setup();
  let redraws = 0;
  h.refreshHistory = async () => { redraws += 1; };
  await h.beginSession();
  const before = redraws;
  say('First words.');
  h.render(h.transcriber.store);
  assert.ok(redraws > before, 'History is redrawn without waiting for the 30-second write');
});

test('a session with no text writes nothing to History', async () => {
  const { h, history } = setup();
  await h.beginSession();
  await h.endSession();
  assert.deepEqual(history.calls, []);
});

test('a document that handed its session to another view writes no more History', async () => {
  const { h, history, say } = setup();
  await h.beginSession();
  say('Handed over.');
  h.handedOff = true;
  assert.equal(await h.saveSession(), false);
  await h.endSession();
  assert.deepEqual(history.calls, []);
});

test('a restored session keeps its id and is not written again until it changes', async () => {
  const { h, history, timers } = setup();
  const meta = { id: 'from-window', title: 'Standup', startedAt: 5, updatedAt: 9, endedAt: null };
  const snapshot = { epoch: 0, segments: [{ key: '0:0', text: 'Carried over.', isFinal: true, startedAt: 0 }] };
  h.restoreStoredTranscript({ snapshot, micText: null, session: meta });
  assert.deepEqual({ ...h.session }, meta);
  assert.equal(timers.size, 0, 'neither History nor the recovery copy is rewritten with what was read');
  assert.deepEqual(history.calls, []);
});

test('restored text from an earlier version without a session gets one and is saved', async () => {
  const { h, history, fire } = setup();
  const snapshot = { epoch: 0, segments: [{ key: '0:0', text: 'Older autosave.', isFinal: true, startedAt: 0 }] };
  h.restoreStoredTranscript({ snapshot, micText: null, savedText: '' });
  assert.equal(h.session.id, 'id-1');
  await fire();
  assert.equal(history.saved.get('id-1').meta.title, 'Weekly sync – Google Meet');
});

test('deleting the session on screen clears the screen; Undo brings back the screen and its entry', async () => {
  const { h, history, el, say } = setup();
  await h.beginSession();
  say('Keep this meeting.');
  await h.endSession();
  await h.deleteHistoryEntry('id-1');
  assert.equal(history.saved.has('id-1'), false);
  assert.equal(h.session, null);
  assert.equal(h.transcriber.store.isEmpty(), true);
  assert.equal(el.undoBar.hidden, false);
  await h.undoHistoryDelete();
  assert.equal(history.saved.has('id-1'), true);
  assert.equal(h.session.id, 'id-1');
  assert.equal(h.transcriber.store.toText(), 'Keep this meeting.');
  assert.equal(el.undoBar.hidden, true);
  assert.equal(h.historySaved, true);
});

test('Undo after a new recording has started puts back the History entry only', async () => {
  const { h, history, say } = setup();
  await h.beginSession();
  say('The deleted meeting.');
  await h.endSession();
  await h.deleteHistoryEntry('id-1');
  await h.beginSession();
  say('A new meeting.');
  await h.undoHistoryDelete();
  assert.equal(history.saved.get('id-1').data.snapshot.segments[0].text, 'The deleted meeting.');
  assert.equal(h.session.id, 'id-2');
  assert.equal(h.transcriber.store.toText(), 'A new meeting.');
});

test('a session on screen that never reached History is put there by Undo of its delete', async () => {
  const { h, history, say } = setup();
  await h.beginSession();
  say('Not saved yet.');
  await h.deleteHistoryEntry('id-1');
  await h.beginSession();
  await h.undoHistoryDelete();
  assert.equal(history.saved.get('id-1').data.snapshot.segments[0].text, 'Not saved yet.');
});

test('the session being recorded cannot be deleted', async () => {
  const { h, history, say } = setup({ recording: true });
  await h.beginSession();
  say('Live.');
  await h.deleteHistoryEntry('id-1');
  assert.equal(h.session.id, 'id-1');
  assert.equal(h.transcriber.store.toText(), 'Live.');
  assert.equal(history.calls.some(([op]) => op === 'remove'), false);
});

test('deleting a stored session leaves the screen alone; Undo restores the entry', async () => {
  const { h, history, say } = setup();
  history.saved.set('old', { meta: { id: 'old', title: 'Old', startedAt: 1, updatedAt: 2, endedAt: 3 },
    data: { snapshot: { epoch: 0, segments: [] }, micText: null } });
  await h.beginSession();
  say('On screen.');
  await h.deleteHistoryEntry('old');
  assert.equal(history.saved.has('old'), false);
  assert.equal(h.transcriber.store.toText(), 'On screen.');
  await h.undoHistoryDelete();
  assert.equal(history.saved.has('old'), true);
});

test('a stored session downloads merged with your speech, or meeting-only when excluded', () => {
  const { h, el } = setup();
  const meeting = new TranscriptStore();
  meeting.update(0, 'Hello everyone.', true, 0);
  meeting.update(1, 'Next topic.', true, 4000);
  const microphone = new TranscriptStore();
  microphone.update(0, 'Hi, thanks.', true, 2000);
  const data = { snapshot: meeting.serialize(), micText: microphone.serialize() };
  const fileText = () => { const stores = h.storedTranscript(data); return h.transcriptText(stores.meeting, stores.microphone); };
  assert.equal(fileText(), 'Meeting: Hello everyone.\nYou: Hi, thanks.\nMeeting: Next topic.');
  el.includeMic.checked = false;
  assert.equal(fileText(), 'Hello everyone. Next topic.');
  el.timestamps.checked = true;
  assert.equal(fileText(), '[00:00] Hello everyone.\n[00:04] Next topic.');
});

// The recovery copy is what a reopened panel restores, and it carries the
// session: whether Record continues a session or starts a new one depends on it.
// stop() renders before endSession() when recognition stops cleanly, and that
// render's write lands after the end is set. A failed stop skips the render.
test('Stop records the session end in the recovery copy, also when no render follows', async () => {
  const { h, say, copy, fire } = setup();
  await h.beginSession();
  say('Closing remarks.');
  h.render(h.transcriber.store);
  await fire(); // the debounced copy written while recording
  assert.equal((await copy()).session.endedAt, null);
  await h.endSession();
  await fire();
  const saved = await copy();
  assert.equal(saved.session.id, h.session.id);
  assert.notEqual(saved.session.endedAt, null, 'a reopened panel must not continue a stopped session');
  assert.equal(saved.session.endedAt, h.session.endedAt);
});

test('deleting the session on screen deletes its recovery copy', async () => {
  const { h, say, copy, fire } = setup();
  await h.beginSession();
  say('Confidential remark.');
  await h.endSession();
  assert.match(JSON.stringify(await copy()), /Confidential remark/);
  await h.deleteHistoryEntry(h.session.id);
  await fire(); // the debounced write; page hide issues it too
  assert.equal(await copy(), null, 'a reopened panel must not bring the deleted text back');
});

// The debounced write would empty the copy 1.2 s later; a panel opened before
// then would restore what was just deleted, and Record there would save it again.
test('deleting the session on screen deletes its recovery copy at once', async () => {
  const { h, say, copy } = setup();
  await h.beginSession();
  say('Confidential remark.');
  await h.endSession();
  await h.deleteHistoryEntry(h.session.id);
  assert.equal(await copy(), null, 'no timer has fired, and the copy is already gone');
});

test('a delete that fails leaves the recovery copy of the text put back on screen', async () => {
  const { h, say, copy, history } = setup();
  await h.beginSession();
  say('Confidential remark.');
  await h.endSession();
  history.remove = async () => { throw new Error('IO error'); };
  await h.deleteHistoryEntry(h.session.id);
  assert.match(JSON.stringify(await copy()), /Confidential remark/);
});

test('Undo of deleting the session on screen writes its recovery copy back', async () => {
  const { h, say, copy, fire } = setup();
  await h.beginSession();
  say('Confidential remark.');
  await h.endSession();
  const id = h.session.id;
  await h.deleteHistoryEntry(id);
  await fire();
  assert.equal(await copy(), null);
  await h.undoHistoryDelete();
  await fire();
  const back = await copy();
  assert.ok(back, 'the restored screen has a recovery copy again');
  assert.match(JSON.stringify(back.snapshot), /Confidential remark/);
  assert.equal(back.session.id, id);
  assert.notEqual(back.session.endedAt, null);
});

test('Record after Stop starts the recovery copy afresh', async () => {
  const { h, say, copy, fire } = setup();
  await h.beginSession();
  say('First meeting.');
  await h.endSession();
  assert.match(JSON.stringify(await copy()), /First meeting/);
  await h.beginSession();
  await fire();
  assert.equal(await copy(), null, 'the stopped session is in History, and the screen is empty');
});

test('Record after Stop empties the recovery copy at once', async () => {
  const { h, say, copy } = setup();
  await h.beginSession();
  say('First meeting.');
  await h.endSession();
  await h.beginSession();
  assert.equal(await copy(), null, 'no timer has fired; the stopped session is in History');
});

// Chrome answers stop() with one more final result, after Stop has written
// History. That last version must reach History as well.
const savedText = (history, id) => {
  const entry = history.saved.get(id);
  const store = new TranscriptStore();
  store.restore(entry.data.snapshot);
  return store.toText();
};

test('speech that finalizes after Stop is written to History soon after', async () => {
  const { h, say, fire, history } = setup();
  await h.beginSession();
  say('The budget is');
  await h.endSession();
  const id = h.session.id;
  assert.equal(savedText(history, id), 'The budget is');
  h.transcriber.store.update(0, 'The budget is approved.', true, 1000);
  h.render(h.transcriber.store);
  await fire();
  assert.equal(savedText(history, id), 'The budget is approved.');
});

test('Record right after a late final saves it before clearing the screen', async () => {
  const { h, say, history } = setup();
  await h.beginSession();
  say('The budget is');
  await h.endSession();
  const id = h.session.id;
  h.transcriber.store.update(0, 'The budget is approved.', true, 1000);
  h.render(h.transcriber.store);
  await h.beginSession(); // Record, before any timer fires
  assert.notEqual(h.session.id, id, 'a new session');
  assert.equal(savedText(history, id), 'The budget is approved.');
});

test('a late final that lands during the Stop write still reaches History before Record', async () => {
  const { h, say, history } = setup();
  await h.beginSession();
  say('The budget is');
  const realSave = history.save;
  let release;
  history.save = async (meta, data) => {
    history.save = realSave;
    await new Promise(resolve => { release = resolve; });
    return realSave(meta, data);
  };
  const stopping = h.endSession();
  const id = h.session.id;
  h.transcriber.store.update(0, 'The budget is approved.', true, 1000);
  h.render(h.transcriber.store);
  release();
  await stopping;
  await h.beginSession();
  assert.equal(savedText(history, id), 'The budget is approved.');
});

test('Record after a Stop that heard nothing starts its own session and clock', async () => {
  const { h, clock } = setup();
  await h.beginSession();
  const silent = h.session.id;
  await h.endSession();
  clock.now += 10 * 60_000;
  await h.beginSession();
  assert.notEqual(h.session.id, silent, 'a new session');
  assert.equal(h.session.startedAt, clock.now, 'its clock starts at this Record');
  assert.equal(h.session.endedAt, null);
});

test('a final that lands during the write on Record still starts a new session', async () => {
  const { h, say, history } = setup();
  await h.beginSession();
  say('The budget is');
  await h.endSession();
  const id = h.session.id;
  h.transcriber.store.update(0, 'The budget is approved.', true, 1000);
  h.render(h.transcriber.store);
  const realSave = history.save;
  let release;
  history.save = async (meta, data) => {
    history.save = realSave;
    await new Promise(resolve => { release = resolve; });
    return realSave(meta, data);
  };
  const recording = h.beginSession(); // Record, while History has the late final pending
  h.transcriber.store.update(1, 'Next item.', true, 2000); // lands during that write
  h.render(h.transcriber.store);
  release();
  await recording;
  assert.notEqual(h.session.id, id, 'a new session');
  assert.equal(h.session.endedAt, null);
  assert.equal(savedText(history, id), 'The budget is approved. Next item.');
});

test('an Undo that cannot put a stored session back keeps it for another try, and says so', async () => {
  const { h, el, history, issues } = setup();
  const stored = new TranscriptStore();
  stored.update(0, 'Budget approved.', true, 1000);
  await history.save({ id: 'old', title: 'Earlier call', startedAt: 1, updatedAt: 2, endedAt: 3 },
    { snapshot: stored.serialize(), micText: null });
  const announced = [];
  h.confirmAction = (toast, status) => announced.push(status);
  await h.deleteHistoryEntry('old');
  const restore = history.restore;
  history.restore = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  await h.undoHistoryDelete();
  assert.match(issues.get('history') ?? '', /Could not put the session back in History/);
  assert.ok(!announced.some(s => /restored/i.test(s)), announced.join(' | '));
  assert.equal(el.undoBar.hidden, false, 'Undo is still offered');
  history.restore = restore;
  await h.undoHistoryDelete();
  assert.equal(history.saved.get('old')?.data.snapshot.segments[0].text, 'Budget approved.');
  assert.equal(el.undoBar.hidden, true);
  assert.match(announced.at(-1), /restored/i);
});

test('an Undo that puts the screen back but cannot write History keeps Undo, and says so', async () => {
  const { h, el, say, history, issues } = setup();
  await h.beginSession();
  say('Budget approved.');
  await h.endSession();
  const id = h.session.id;
  const announced = [];
  h.confirmAction = (toast, status) => announced.push(status);
  await h.deleteHistoryEntry(id);
  const restore = history.restore;
  history.restore = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  await h.undoHistoryDelete();
  assert.equal(h.hasTranscriptText(), true, 'the screen is back');
  assert.match(issues.get('history') ?? '', /Could not put the session back in History/);
  assert.ok(!announced.some(s => /restored/i.test(s)), announced.join(' | '));
  assert.equal(el.undoBar.hidden, false, 'Undo is still offered: History does not hold the session');
  history.restore = restore;
  await h.undoHistoryDelete();
  assert.equal(savedText(history, id), 'Budget approved.');
  assert.equal(el.undoBar.hidden, true);
  assert.match(announced.at(-1), /restored/i);
});

test('deleting a session another view already deleted offers no Undo', async () => {
  const { h, el } = setup();
  await h.deleteHistoryEntry('gone');
  assert.equal(el.undoBar.hidden, true);
  assert.equal(h.historyUndo, null);
});

// Two views at once. One view writes each session: the one that shows it.

test('a second view does not take over a session another view is showing', async () => {
  const a = setup();
  await a.h.beginSession();
  a.say('Only the first view writes this.');
  await a.h.flushAutosave();
  const b = setup({ shared: a.shared });
  assert.equal(await b.h.restoreAutosave(), false);
  assert.equal(b.h.session, null);
  assert.equal(b.h.transcriber.store.isEmpty(), true);
  assert.equal((await a.copy()).session.id, 'id-1', 'the recovery copy stays with the first view');
});

test('a view adopts a session once the view that showed it has closed', async () => {
  const a = setup();
  await a.h.beginSession();
  a.say('Carried over after closing.');
  await a.h.flushAutosave();
  a.close();
  const b = setup({ shared: a.shared });
  assert.equal(await b.h.restoreAutosave(), true);
  assert.equal(b.h.session.id, 'id-1');
  assert.equal(b.h.transcriber.store.toText(), 'Carried over after closing.');
});

for (const recording of [true, false]) {
  test(`a session ${recording ? 'being recorded' : 'stopped'} in another view cannot be deleted from this one`, async () => {
    const a = setup({ recording });
    await a.h.beginSession();
    a.say('Shown in the first view.');
    if (recording) await a.h.saveSession();
    else await a.h.endSession();
    const b = setup({ shared: a.shared });
    await b.h.deleteHistoryEntry('id-1');
    assert.equal(a.history.saved.has('id-1'), true);
    assert.equal(b.h.historyUndo, null);
    assert.equal(b.el.undoBar.hidden, true);
    assert.match(b.issues.get('history'), /open in another TabScribe view/);
    assert.equal(a.h.transcriber.store.toText(), 'Shown in the first view.');
  });
}

test('a session can be deleted from another view once the view showing it has closed', async () => {
  const a = setup();
  await a.h.beginSession();
  a.say('Closed, then deleted elsewhere.');
  await a.h.endSession();
  a.close();
  const b = setup({ shared: a.shared });
  await b.h.deleteHistoryEntry('id-1');
  assert.equal(a.history.saved.has('id-1'), false);
  assert.equal(b.el.undoBar.hidden, false);
  assert.equal(b.issues.has('history'), false);
});

test('deleting a stored session deletes a recovery copy left with it, so no view brings it back', async () => {
  const a = setup();
  await a.h.beginSession();
  a.say('Left in the recovery copy.');
  await a.h.endSession();
  await a.h.flushAutosave();
  a.close();
  const b = setup({ shared: a.shared });
  await b.h.deleteHistoryEntry('id-1');
  assert.equal(await b.copy(), null);
  const c = setup({ shared: a.shared });
  assert.equal(await c.h.restoreAutosave(), false);
  assert.equal(c.h.session, null);
});

test('deleting a stored session leaves the recovery copy of another session alone', async () => {
  const a = setup();
  await a.h.beginSession();
  a.say('Stored and closed.');
  await a.h.endSession();
  a.close();
  const b = setup({ shared: a.shared });
  await b.h.beginSession();
  b.say('Still on screen.');
  await b.h.flushAutosave();
  await b.h.deleteHistoryEntry('id-1');
  assert.equal((await b.copy()).session.id, 'id-2');
});

test('two views deleting the same stored session at once leave one Undo', async (t) => {
  // The real History module, once per view, over storage that answers each
  // call in a later turn, as chrome.storage does.
  const items = new Map();
  const later = () => new Promise(setImmediate);
  globalThis.chrome = { storage: { local: {
    async get(keys) {
      await later();
      return Object.fromEntries([keys].flat().filter(k => items.has(k)).map(k => [k, structuredClone(items.get(k))]));
    },
    async set(values) { await later(); for (const [k, v] of Object.entries(values)) items.set(k, structuredClone(v)); },
    async remove(keys) { await later(); for (const k of [keys].flat()) items.delete(k); },
    async getKeys() { await later(); return [...items.keys()]; },
  } } };
  t.after(() => { delete globalThis.chrome; });
  const historyA = await import('../extension/history.js?view=a');
  const historyB = await import('../extension/history.js?view=b');
  await historyA.save({ id: 'old', title: 'Old', startedAt: 1, updatedAt: 2, endedAt: 3 },
    { snapshot: { epoch: 0, segments: [] }, micText: null });
  const a = setup({ shared: { history: historyA } });
  const b = setup({ shared: { history: historyB, area: a.shared.area, lockSpace: a.shared.lockSpace } });
  await Promise.all([a.h.deleteHistoryEntry('old'), b.h.deleteHistoryEntry('old')]);
  assert.equal([a.h.historyUndo, b.h.historyUndo].filter(Boolean).length, 1);
  assert.equal(items.size, 0);
});
