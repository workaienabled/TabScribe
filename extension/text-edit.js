/**
 * Change a live transcript line in place, editing only the text that changed.
 *
 * Assigning a text node's whole `data` is one replacement of the entire string,
 * and the DOM then moves every selection endpoint inside that node to offset 0:
 * a passage the user is selecting loses its start. Applying separate edits, last
 * edit first, lets the DOM's own range bookkeeping keep each endpoint on the same
 * character. The edits are found word by word and then narrowed to the characters
 * that differ, so punctuation added to a word inserts only the punctuation. An
 * endpoint moves only when the characters before it are replaced, and then to the
 * start of the replacement.
 */

const TOKEN = /\s+|[^\s]+/g;
// Above this many table cells, edit the whole span between the shared leading
// and trailing words as one change rather than building a large LCS table.
const MAX_CELLS = 250000;

/**
 * Edits that turn `prev` into `next`, as `{at, remove, insert}` against `prev`'s
 * offsets, in ascending order. Words and whitespace runs are matched as units;
 * each edit is then narrowed to the characters that differ.
 */
export function textEdits(prev, next) {
  if (prev === next) return [];
  const a = prev.match(TOKEN) || [];
  const b = next.match(TOKEN) || [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  let at = 0;
  for (let i = 0; i < start; i += 1) at += a[i].length;
  const oldMid = a.slice(start, endA), newMid = b.slice(start, endB);
  const n = oldMid.length, m = newMid.length;
  if (n * m > MAX_CELLS) return [narrow(prev, { at, remove: oldMid.join('').length, insert: newMid.join('') })];

  // Longest common subsequence of the changed middle, filled from the end.
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i][j] = oldMid[i] === newMid[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const edits = [];
  let i = 0, j = 0, pos = at, run = null;
  while (i < n || j < m) {
    if (i < n && j < m && oldMid[i] === newMid[j]) {
      if (run) { edits.push(run); run = null; }
      pos += oldMid[i].length; i += 1; j += 1;
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      run = run || { at: pos, remove: 0, insert: '' };
      run.insert += newMid[j]; j += 1;
    } else {
      run = run || { at: pos, remove: 0, insert: '' };
      run.remove += oldMid[i].length; pos += oldMid[i].length; i += 1;
    }
  }
  if (run) edits.push(run);
  return edits.map((edit) => narrow(prev, edit));
}

/**
 * Leave out the characters an edit's removed and inserted text share at either
 * end. 'today' becoming 'today.' then inserts '.', where replacing the whole word
 * would pull a selection ending after 'today' back to its start.
 *
 * A word inserted between two others ('please answer' to 'please briefly answer')
 * goes in before the space that precedes it: the DOM keeps an endpoint at an
 * insertion point ahead of the inserted text, so a selection starting at 'answer'
 * would otherwise take in 'briefly '. A selection that ends after such a space
 * takes the word in instead, but an end usually sits at the end of a word.
 */
function narrow(prev, { at, remove, insert }) {
  const removed = prev.slice(at, at + remove);
  const most = Math.min(removed.length, insert.length);
  let head = 0;
  while (head < most && removed[head] === insert[head]) head += 1;
  let tail = 0;
  while (tail < most - head && removed[removed.length - 1 - tail] === insert[insert.length - 1 - tail]) tail += 1;
  at += head;
  remove = removed.length - head - tail;
  insert = insert.slice(head, insert.length - tail);
  while (remove === 0 && at > 0) {
    const space = prev[at - 1];
    if (!/\s/.test(space) || !insert.endsWith(space)) break;
    at -= 1;
    insert = space + insert.slice(0, -1);
  }
  return { at, remove, insert };
}

/** Make `node.data` equal `next` through in-place edits. */
export function applyText(node, next) {
  if (node.data === next) return;
  const edits = textEdits(node.data, next);
  for (let k = edits.length - 1; k >= 0; k -= 1) {
    node.replaceData(edits[k].at, edits[k].remove, edits[k].insert);
  }
  // The edits are exact by construction; never leave a line wrong if they are not.
  if (node.data !== next) node.data = next;
}
