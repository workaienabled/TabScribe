// Shared by the controller tests that run production functions from
// sidepanel.js: the session functions those call, and a History stand-in that
// records every call and keeps structured copies, as chrome.storage does.
import { isSessionMeta } from '../extension/history.js';

export const HISTORY_FUNCTIONS = ['hasTranscriptText', 'sessionData', 'newSession', 'adoptSession',
  'scheduleHistorySave', 'saveSession', 'beginSession', 'endSession', 'resetTranscript',
  'claimSession', 'releaseSession'];

export function fakeHistory() {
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

/**
 * The autosave the session functions rewrite, for harnesses that do not load
 * it themselves: its two functions, and bindings with chrome.storage.session.
 */
export const AUTOSAVE_FUNCTIONS = ['flushAutosave', 'scheduleAutosave'];

export function recoveryCopyBindings() {
  const items = new Map();
  const session = {
    items,
    async set(values) { for (const [key, value] of Object.entries(values)) items.set(key, structuredClone(value)); },
    async remove(key) { items.delete(key); },
    async get(key) { return items.has(key) ? { [key]: structuredClone(items.get(key)) } : {}; },
  };
  return {
    AUTOSAVE_KEY: 'liveTranscript', autosaveTimer: null, autosaveQueue: Promise.resolve(),
    autosaveBlocked: false, chrome: { storage: { session } },
  };
}

// Node's Web Locks stand in for Chrome's. Each harness gets its own lock names,
// as if it were the only TabScribe view in its own browser. Read once: some
// tests replace globalThis.navigator.
const lockManager = navigator.locks;
let browsers = 0;

/** Bindings the session functions read. Spread first, so a harness can override any. */
export function historyBindings(history = fakeHistory()) {
  return {
    locks: lockManager, AbortSignal, SESSION_LOCK: `harness-${++browsers}-session:`,
    SESSION_CLAIM_WAIT_MS: 50, ownedSessions: new Map(), sessionReleases: new Map(),
    history, session: null, historyTimer: null, historySaved: false, historyUndo: null,
    HISTORY_SAVE_MS: 30000, HISTORY_LATE_SAVE_MS: 1200, nodes: new Map(), arrival: new Map(), MIC_KEY: 'you:', screenHidden: new Set(), heldUpdates: false,
    following: true, refreshHistory: async () => {}, refreshSelectionUi() {},
    // resetTranscript() drops a selection inside the cleared text; there is none here.
    window: { getSelection: () => null },
  };
}
