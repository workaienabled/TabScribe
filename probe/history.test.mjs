import test from 'node:test';
import assert from 'node:assert/strict';

let instance = 0;

/**
 * A chrome.storage.local stand-in that keeps structured copies, records every
 * call, and lets a test delay or fail individual calls. `load()` imports a
 * fresh copy of history.js against the same storage, as a second panel would.
 */
async function fixture(t, { delayGet = 0, failSet = null } = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  let data = {};
  const calls = [];
  const local = {
    // Reads take their snapshot when called and deliver it later, as the real
    // storage does, so a write landing in between is not seen by that read.
    async get(keys) {
      calls.push(['get', keys == null ? null : [].concat(keys)]);
      const wanted = keys == null ? Object.keys(data) : [].concat(keys);
      const result = Object.fromEntries(wanted.filter((k) => k in data).map((k) => [k, structuredClone(data[k])]));
      if (delayGet) await new Promise((resolve) => setTimeout(resolve, delayGet));
      return result;
    },
    async getKeys() {
      calls.push(['getKeys']);
      const result = Object.keys(data);
      if (delayGet) await new Promise((resolve) => setTimeout(resolve, delayGet));
      return result;
    },
    async set(items) {
      calls.push(['set', Object.keys(items)]);
      if (failSet && failSet(items)) throw new Error('QUOTA_BYTES quota exceeded');
      for (const [k, v] of Object.entries(items)) data[k] = structuredClone(v);
    },
    async remove(keys) {
      calls.push(['remove', [].concat(keys)]);
      for (const k of [].concat(keys)) delete data[k];
    },
  };
  globalThis.chrome = { storage: { local } };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else delete globalThis.chrome;
  });
  const load = () => import(`../extension/history.js?history-test=${++instance}`);
  const history = await load();
  return { history, load, calls, data: () => data, setData: (d) => { data = d; } };
}

const meta = (id, startedAt, extra = {}) => ({
  id, title: `Meeting ${id}`, startedAt, updatedAt: startedAt + 60000, endedAt: null, ...extra,
});
const text = (words) => ({ snapshot: { segments: [{ text: words }] }, micText: null });

test('a saved session is listed and its text reads back', async (t) => {
  const { history } = await fixture(t);
  await history.save(meta('a', 1000), text('hello there'));
  assert.deepEqual(await history.list(), [meta('a', 1000)]);
  assert.deepEqual(await history.load('a'), text('hello there'));
});

test("a session's details and text are written by one storage call", async (t) => {
  const { history, calls } = await fixture(t);
  await history.save(meta('a', 1000), text('hello'));
  const sets = calls.filter(([op]) => op === 'set');
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0][1].sort(), ['historyMeta:a', 'historyText:a']);
});

test('sessions are listed newest first, and saving again updates in place', async (t) => {
  const { history } = await fixture(t);
  await history.save(meta('old', 1000), text('one'));
  await history.save(meta('new', 5000), text('two'));
  await history.save(meta('old', 1000, { endedAt: 90000, updatedAt: 90000 }), text('one more'));
  const listed = await history.list();
  assert.deepEqual(listed.map((e) => e.id), ['new', 'old']);
  assert.equal(listed[1].endedAt, 90000);
  assert.deepEqual(await history.load('old'), text('one more'));
});

test('listing reads session details only, never the transcripts', async (t) => {
  const { history, calls } = await fixture(t);
  await history.save(meta('a', 1000), text('a long meeting'));
  await history.save(meta('b', 2000), text('another one'));
  calls.length = 0;
  await history.list();
  const read = calls.filter(([op]) => op === 'get').flatMap(([, keys]) => keys ?? ['<everything>']);
  assert.ok(read.length > 0);
  assert.ok(read.every((key) => key.startsWith('historyMeta:')), read.join(', '));
});

test('delete removes the entry in one call and returns what Undo needs to put it back', async (t) => {
  const { history, data, calls } = await fixture(t);
  await history.save(meta('a', 1000), text('keep me'));
  await history.save(meta('b', 2000), text('other'));
  calls.length = 0;
  const removed = await history.remove('a');
  assert.deepEqual(calls.filter(([op]) => op === 'remove'), [['remove', ['historyMeta:a', 'historyText:a']]]);
  assert.deepEqual(removed, { meta: meta('a', 1000), data: text('keep me') });
  assert.deepEqual((await history.list()).map((e) => e.id), ['b']);
  assert.equal(await history.load('a'), null);
  assert.deepEqual(Object.keys(data()).sort(), ['historyMeta:b', 'historyText:b']);
  await history.restore(removed);
  assert.deepEqual((await history.list()).map((e) => e.id), ['b', 'a']);
  assert.deepEqual(await history.load('a'), text('keep me'));
});

test('deleting an unknown session changes nothing and returns null', async (t) => {
  const { history } = await fixture(t);
  await history.save(meta('a', 1000), text('x'));
  assert.equal(await history.remove('missing'), null);
  assert.deepEqual((await history.list()).map((e) => e.id), ['a']);
});

test('malformed entries are skipped rather than breaking the list', async (t) => {
  const { history, setData } = await fixture(t);
  setData({
    'historyMeta:good': meta('good', 1000),
    'historyMeta:num': { id: 7 },
    'historyMeta:null': null,
    'historyMeta:str': 'x',
    'historyMeta:bad': { ...meta('bad', 2000), startedAt: 'yesterday' },
    'historyMeta:notitle': { ...meta('notitle', 3000), title: undefined },
    // A details record must be stored under its own id.
    'historyMeta:elsewhere': meta('other', 4000),
    unrelated: { id: 'u' },
  });
  assert.deepEqual((await history.list()).map((e) => e.id), ['good']);
});

test('an entry whose text is missing is still listed, and loading it returns null', async (t) => {
  const { history, setData } = await fixture(t);
  setData({ 'historyMeta:orphan': meta('orphan', 1000) });
  assert.deepEqual((await history.list()).map((e) => e.id), ['orphan']);
  assert.equal(await history.load('orphan'), null);
});

test('overlapping saves do not lose each other', async (t) => {
  const { history } = await fixture(t, { delayGet: 5 });
  await Promise.all([
    history.save(meta('a', 1000), text('a')),
    history.save(meta('b', 2000), text('b')),
    history.save(meta('c', 3000), text('c')),
  ]);
  assert.deepEqual((await history.list()).map((e) => e.id), ['c', 'b', 'a']);
});

test("two panels saving at once do not lose each other's session", async (t) => {
  // A side panel in each of two windows, each recording its own tab. They share
  // the storage but not each other's queue.
  const { history, load } = await fixture(t, { delayGet: 5 });
  const other = await load();
  await Promise.all([
    history.save(meta('first-window', 1000), text('one')),
    other.save(meta('second-window', 2000), text('two')),
  ]);
  assert.deepEqual((await history.list()).map((e) => e.id), ['second-window', 'first-window']);
});

test('a delete issued after a save of the same session wins', async (t) => {
  const { history } = await fixture(t, { delayGet: 5 });
  await history.save(meta('a', 1000), text('first'));
  await Promise.all([history.save(meta('a', 1000), text('second')), history.remove('a')]);
  assert.deepEqual(await history.list(), []);
  assert.equal(await history.load('a'), null);
});

test('a failed write is reported to the caller and later writes still work', async (t) => {
  let fail = true;
  const { history } = await fixture(t, { failSet: () => fail });
  await assert.rejects(history.save(meta('a', 1000), text('a')), /quota/);
  fail = false;
  await history.save(meta('b', 2000), text('b'));
  assert.deepEqual((await history.list()).map((e) => e.id), ['b']);
});

test('session ids are distinct strings', async (t) => {
  const { history } = await fixture(t);
  const ids = new Set(Array.from({ length: 200 }, () => history.createSessionId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, /^[a-z0-9-]+$/);
});
