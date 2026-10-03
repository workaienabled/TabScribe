import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const start = source.indexOf("  if (msg?.type === 'GET_STREAM_ID') {");
const end = source.indexOf("  if (msg?.type === 'GET_TARGET') {", start);
assert.ok(start >= 0 && end > start, 'capture request handler exists');

async function request({ storedId = 42, explicitId = 42, lookupFails = false,
  storageReadFails = false, storageWriteFails = false } = {}) {
  const session = { targetTabId: storedId, targetTabTitle: 'Saved meeting title' };
  let captured;
  const chrome = {
    storage: { session: {
      get: async () => {
        if (storageReadFails) throw new Error('metadata read failed');
        return { ...session };
      },
      set: async data => {
        if (storageWriteFails) throw new Error('target write failed');
        Object.assign(session, data);
      },
    } },
    tabs: {
      get: async id => {
        if (lookupFails) throw new Error('Tab details unavailable');
        return { id, title: `Current meeting ${id}` };
      },
      query: async () => [{ id: 66, title: 'Active tab' }],
    },
    tabCapture: { getMediaStreamId: async ({ targetTabId }) => { captured = targetTabId; return 'test-stream'; } },
  };
  const context = vm.createContext({ chrome, TARGET_KEY: 'targetTabId',
    validChromeId: id => Number.isInteger(id) && id >= 0 });
  vm.runInContext(`function handler(msg, sendResponse) { ${source.slice(start, end)} }`, context);
  const reply = await new Promise(resolve => context.handler({ type: 'GET_STREAM_ID', tabId: explicitId }, resolve));
  return { reply, session, captured };
}

test('an explicit capture target retains its current title in the reply and session', async () => {
  const { reply, session, captured } = await request();
  assert.equal(reply.ok, true);
  assert.equal(reply.title, 'Current meeting 42');
  assert.equal(session.targetTabTitle, reply.title);
  assert.equal(captured, 42);
});

test('a failed title lookup preserves the saved title for that same tab', async () => {
  const { reply, session } = await request({ lookupFails: true });
  assert.equal(reply.ok, true);
  assert.equal(reply.title, 'Saved meeting title');
  assert.equal(session.targetTabTitle, reply.title);
});

test('a different capture target cannot inherit a saved title from another tab', async () => {
  const { reply, captured } = await request({ explicitId: 51, lookupFails: true });
  assert.equal(reply.ok, true);
  assert.equal(reply.title, '');
  assert.equal(captured, 51);
});

test('a failed optional saved-title read does not block an explicit capture target', async () => {
  const { reply, session, captured } = await request({ storageReadFails: true });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.streamId, 'test-stream');
  assert.equal(reply.tabId, 42);
  assert.equal(reply.title, 'Current meeting 42');
  assert.equal(captured, 42);
  assert.equal(session.targetTabId, 42);
  assert.equal(session.targetTabTitle, reply.title);
});

test('an explicit target can be captured when both title lookups fail', async () => {
  const { reply, session, captured } = await request({ storageReadFails: true, lookupFails: true });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.title, '');
  assert.equal(captured, 42);
  assert.equal(session.targetTabTitle, '');
});

test('a required saved-target read failure still prevents capture without an explicit target', async () => {
  const { reply, session, captured } = await request({ explicitId: null, storageReadFails: true });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'metadata read failed');
  assert.equal(captured, undefined);
  assert.equal(session.targetTabTitle, 'Saved meeting title');
});

test('a target storage write failure is still reported after capture', async () => {
  const { reply, session, captured } = await request({ storageWriteFails: true });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'target write failed');
  assert.equal(captured, 42);
  assert.equal(session.targetTabTitle, 'Saved meeting title');
});
