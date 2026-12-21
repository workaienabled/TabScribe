/**
 * Session History: one entry per recording session, from Record until Stop.
 *
 * Stored in chrome.storage.local, so it stays in this browser profile on this
 * computer until the user deletes it. It is never uploaded, and it is not
 * synced: chrome.storage.sync is not used. Uninstalling the extension deletes
 * it. The manifest's unlimitedStorage permission lifts the 10 MB cap that a
 * long History would otherwise reach.
 *
 * Each session has two keys: its details under "historyMeta:<id>" and its
 * transcript under "historyText:<id>". Listing reads the details only, and no
 * key is shared between sessions, so two panels recording in two windows never
 * rewrite each other's entries. A save writes both keys in one storage call.
 *
 * Within one document, operations run in order through one queue, so a delete
 * issued after a save of the same session is not undone by that save. Across
 * documents, sidepanel.js lets only the view that holds a session's lock save
 * or delete that session.
 */

const META = 'historyMeta:';
const TEXT = 'historyText:';

let queue = Promise.resolve();

function serial(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

/** Whether a value is a well-formed session record. */
export function isSessionMeta(entry) {
  return !!entry && typeof entry === 'object'
    && typeof entry.id === 'string' && entry.id !== ''
    && typeof entry.title === 'string'
    && Number.isFinite(entry.startedAt) && Number.isFinite(entry.updatedAt)
    && (entry.endedAt === null || Number.isFinite(entry.endedAt));
}

function cleanMeta({ id, title, startedAt, updatedAt, endedAt }) {
  return { id, title, startedAt, updatedAt, endedAt };
}

/** A new session id: lowercase letters, digits and dashes. */
export function createSessionId() {
  return crypto.randomUUID();
}

/** Session details, newest session first. Entries that fail validation are skipped. */
export function list() {
  return serial(async () => {
    const keys = (await chrome.storage.local.getKeys()).filter((k) => k.startsWith(META));
    if (!keys.length) return [];
    const got = await chrome.storage.local.get(keys);
    return keys.map((k) => got?.[k])
      .filter((entry, i) => isSessionMeta(entry) && META + entry.id === keys[i])
      .map(cleanMeta)
      .sort((a, b) => b.startedAt - a.startedAt);
  });
}

/**
 * Write a session's details and text, adding it or replacing the earlier copy.
 * Rejects with the storage error; the earlier copy then stays as it was.
 */
export function save(meta, data) {
  return serial(async () => {
    const entry = cleanMeta(meta);
    if (!isSessionMeta(entry)) throw new Error('Invalid History entry');
    await chrome.storage.local.set({ [META + entry.id]: entry, [TEXT + entry.id]: data });
  });
}

/** A session's text as saved, or null when it is not stored. */
export function load(id) {
  return serial(async () => {
    const got = await chrome.storage.local.get(TEXT + id);
    return got?.[TEXT + id] ?? null;
  });
}

/**
 * Delete a session. Resolves to `{meta, data}` for restore(), or null when no
 * such session is listed.
 */
export function remove(id) {
  return serial(async () => {
    const got = await chrome.storage.local.get([META + id, TEXT + id]);
    const meta = got?.[META + id];
    if (!isSessionMeta(meta) || meta.id !== id) return null;
    await chrome.storage.local.remove([META + id, TEXT + id]);
    return { meta: cleanMeta(meta), data: got[TEXT + id] ?? null };
  });
}

/** Put back a session returned by remove(). */
export function restore({ meta, data }) {
  if (data != null) return save(meta, data);
  return serial(async () => {
    const entry = cleanMeta(meta);
    if (!isSessionMeta(entry)) throw new Error('Invalid History entry');
    await chrome.storage.local.set({ [META + entry.id]: entry });
  });
}
