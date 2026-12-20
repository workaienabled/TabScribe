import test from 'node:test';
import assert from 'node:assert/strict';
import { textEdits, applyText } from '../extension/text-edit.js';

// A text node with the DOM's "replace data" bookkeeping for boundary points
// (a selection's anchor or focus inside this node), per the DOM standard.
class TextNode {
  constructor(data) { this.data = data; this.points = []; this.calls = 0; }
  point(offset) { const p = { offset }; this.points.push(p); return p; }
  replaceData(offset, count, data) {
    this.calls += 1;
    this.data = this.data.slice(0, offset) + data + this.data.slice(offset + count);
    for (const p of this.points) {
      if (p.offset > offset && p.offset <= offset + count) p.offset = offset;
      else if (p.offset > offset + count) p.offset += data.length - count;
    }
  }
}

function edited(before, after) {
  const node = new TextNode(before);
  applyText(node, after);
  return node;
}

test('every edit produces exactly the new text', () => {
  const cases = [
    ['', 'Hello there.'], ['Hello there.', ''], ['same text', 'same text'],
    ['So the next step is', 'So the next step is to ship the beta on Friday.'],
    ['We will ship it on Monday and then', "We'll ship it on Monday and then review it."],
    ['one two three four', 'one 2 three 4 five'], ['a  b\nc', 'a b\n\nc d'],
    ['Put the dog on the bike.', 'Put the doll under the kite.'],
  ];
  for (const [before, after] of cases) assert.equal(edited(before, after).data, after, `${before} -> ${after}`);
});

test('random rewrites always land on the new text', () => {
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const words = ['the', 'beta', 'ship', 'Friday.', 'we', "we'll", 'on', 'and', 'then', 'review', '\n', 'it,'];
  const sentence = () => Array.from({ length: rand(14) }, () => words[rand(words.length)]).join(rand(4) ? ' ' : '  ');
  for (let i = 0; i < 500; i += 1) {
    const before = sentence(), after = sentence();
    assert.equal(edited(before, after).data, after);
  }
});

test('an unchanged line is not touched', () => {
  assert.equal(edited('Nothing changes here.', 'Nothing changes here.').calls, 0);
  assert.deepEqual(textEdits('abc', 'abc'), []);
});

test('a selection start at the beginning of a growing line stays there', () => {
  const node = new TextNode('So the next step is');
  const anchor = node.point(0);
  applyText(node, 'So the next step is to ship');
  applyText(node, 'So the next step is to ship the beta on Friday.');
  assert.equal(anchor.offset, 0);
});

test('a correction before the selection start keeps the start on the same word', () => {
  const node = new TextNode('We will ship it on Monday and then');
  const anchor = node.point(node.data.indexOf('ship'));
  applyText(node, "We'll ship it on Monday and then review it.");
  assert.equal(node.data.slice(anchor.offset), 'ship it on Monday and then review it.');
});

test('text after the selection end can change without moving the end', () => {
  const node = new TextNode('Select this live passage.');
  const start = node.point(0), end = node.point(11);
  applyText(node, 'Select this corrected live passage.');
  assert.equal(node.data.slice(start.offset, end.offset), 'Select this');
});

test('when the selected word itself is replaced, the start moves to that word', () => {
  const node = new TextNode('Put the dog on the bike.');
  const anchor = node.point(node.data.indexOf('dog') + 1);
  applyText(node, 'Put the doll on the bike.');
  assert.equal(node.data.slice(anchor.offset), 'doll on the bike.');
});

test('very long rewrites fall back to one edit between the shared ends', () => {
  const before = `Start ${'alpha beta '.repeat(800)}end.`;
  const after = `Start ${'gamma delta '.repeat(800)}end.`;
  const edits = textEdits(before, after);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].at, 'Start '.length);
  assert.equal(edited(before, after).data, after);
});
