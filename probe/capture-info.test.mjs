import test from 'node:test';
import assert from 'node:assert/strict';
import { CaptureInfo } from '../extension/capture-info.js';

function fixture({ analyserFailure = false, readFailure = false, getTab } = {}) {
  const el = Object.fromEntries(['box', 'title', 'site', 'audio'].map(key =>
    [key, { textContent: '', style: {}, dataset: {}, hidden: false }]));
  let listener, amplitude = 0, reads = 0, sourceDisconnects = 0, analyserDisconnects = 0;
  const tabs = { onUpdated: { addListener(fn) { listener = fn; } },
    get: getTab || (async id => ({ id, title: 'Meeting', url: 'https://meet.example.test/secret?token=private' })) };
  const info = new CaptureInfo(el, tabs);
  const track = { readyState: 'live', muted: false,
    stop() { assert.fail('diagnostics must never stop capture'); } };
  const analyser = { fftSize: 0,
    getFloatTimeDomainData(samples) {
      reads += 1;
      if (readFailure) throw new Error('Analysis unavailable');
      samples.fill(amplitude);
    },
    disconnect() { analyserDisconnects += 1; },
  };
  const context = { state: 'running',
    createMediaStreamSource() { return { connect() {}, disconnect() { sourceDisconnects += 1; } }; },
    createAnalyser() {
      if (analyserFailure) throw new Error('Analysis unavailable');
      return analyser;
    },
    close() { assert.fail('diagnostics must never close the audio context'); },
  };
  const stream = { getAudioTracks: () => [track] };
  return { el, info, track, context, stream,
    update: (...args) => listener(...args), sound: value => { amplitude = value; },
    counts: () => ({ reads, sourceDisconnects, analyserDisconnects }) };
}

test('metadata displays the captured tab, not a URL path or secret query', async () => {
  const f = fixture();
  await f.info.setTarget(42, 'Fallback');
  assert.equal(f.el.title.textContent, 'Meeting');
  assert.equal(f.el.site.textContent, 'meet.example.test');
  f.update(51, { title: 'Other tab' }, { title: 'Other tab', url: 'https://other.example.test' });
  assert.equal(f.el.title.textContent, 'Meeting');
  f.update(42, { title: 'Updated meeting' }, { title: 'Updated meeting', url: 'https://meet.example.test/new' });
  assert.equal(f.el.title.textContent, 'Updated meeting');
});

for (const status of ['loading', 'complete']) {
  test(`a permission-scrubbed ${status} update clears stale source metadata`, async () => {
    const f = fixture();
    await f.info.setTarget(42);
    try {
      f.info.connect(f.stream, f.context);
      f.sound(0.02); f.info.sample();
      f.update(51, { status }, { id: 51, status });
      assert.equal(f.el.title.textContent, 'Meeting');
      assert.equal(f.el.site.textContent, 'meet.example.test');

      f.update(42, { status }, { id: 42, status });
      assert.equal(f.el.title.textContent, 'Tab title unavailable');
      assert.equal(f.el.site.textContent, '');
      assert.equal(f.el.site.hidden, true);
      f.info.sample();
      assert.equal(f.el.audio.dataset.state, 'audio');
      assert.equal(f.track.readyState, 'live');
      assert.equal(f.context.state, 'running');
      assert.equal(f.counts().sourceDisconnects, 0);
      assert.equal(f.counts().analyserDisconnects, 0);
    } finally { f.info.disconnect(); }
  });

  test(`a permission-scrubbed ${status} update invalidates pending metadata`, async () => {
    let resolveTab;
    const f = fixture({ getTab: () => new Promise(resolve => { resolveTab = resolve; }) });
    const pending = f.info.setTarget(42, 'Meeting before navigation');
    f.update(42, { status }, { id: 42, status });
    resolveTab({ id: 42, title: 'Late old title', url: 'https://old.example.test' });
    await pending;
    assert.equal(f.el.title.textContent, 'Tab title unavailable');
    assert.equal(f.el.site.textContent, '');
    assert.equal(f.el.site.hidden, true);
  });
}

test('late metadata cannot relabel a newer capture target', async () => {
  const pending = new Map();
  const f = fixture({ getTab: id => new Promise(resolve => pending.set(id, resolve)) });
  const old = f.info.setTarget(42, 'First');
  const current = f.info.setTarget(51, 'Second');
  pending.get(51)({ title: 'Second current', url: 'https://second.example.test' });
  await current;
  pending.get(42)({ title: 'First late', url: 'https://first.example.test' });
  await old;
  assert.equal(f.el.title.textContent, 'Second current');
  assert.equal(f.el.site.textContent, 'second.example.test');
});

test('metadata failure retains the known title without retaining another tab site', async () => {
  const f = fixture({ getTab: async () => { throw new Error('Metadata unavailable'); } });
  f.el.site.textContent = 'earlier.example.test';
  await assert.doesNotReject(f.info.setTarget(42, 'Known meeting'));
  assert.equal(f.el.title.textContent, 'Known meeting');
  assert.equal(f.el.site.textContent, '');
  assert.equal(f.el.site.hidden, true);
});

test('local and restricted page URLs never expose file paths', async () => {
  const f = fixture({ getTab: async () => ({ title: 'Local audio', url: 'file:///private/meeting.wav' }) });
  await f.info.setTarget(42);
  assert.equal(f.el.site.textContent, '');
  assert.equal(f.el.site.hidden, true);
});

test('sound, silence, muted input, suspended output, and ended input remain distinct', () => {
  const f = fixture();
  try {
    f.info.connect(f.stream, f.context);
    assert.equal(f.el.audio.dataset.state, 'silent');
    f.sound(0.02); f.info.sample();
    assert.equal(f.el.audio.dataset.state, 'audio');
    f.track.muted = true; f.info.sample();
    assert.equal(f.el.audio.dataset.state, 'paused');
    f.track.muted = false; f.context.state = 'suspended'; f.info.sample();
    assert.equal(f.el.audio.dataset.state, 'paused');
    f.sound(0); f.context.state = 'running'; f.info.sample();
    assert.equal(f.el.audio.dataset.state, 'silent');
    f.track.readyState = 'ended'; f.info.sample();
    assert.equal(f.el.audio.dataset.state, 'disconnected');
  } finally { f.info.disconnect(); }
});

for (const fault of ['analyserFailure', 'readFailure']) {
  test(`${fault} affects diagnostics only, not the source stream or playback`, () => {
    const f = fixture({ [fault]: true });
    try {
      assert.doesNotThrow(() => f.info.connect(f.stream, f.context));
      assert.equal(f.el.audio.dataset.state, 'unavailable');
      assert.equal(f.track.readyState, 'live');
      assert.equal(f.context.state, 'running');
      assert.equal(f.counts().sourceDisconnects, 1);
      assert.doesNotThrow(() => f.info.sample());
    } finally { f.info.disconnect(); }
  });
}

test('hidden diagnostics stop sampling, and teardown releases only diagnostic nodes', () => {
  const f = fixture();
  f.info.connect(f.stream, f.context);
  const reads = f.counts().reads;
  f.el.box.style.display = 'none';
  f.info.sample();
  assert.equal(f.counts().reads, reads);
  f.info.disconnect();
  assert.equal(f.info.timer, null);
  assert.equal(f.counts().sourceDisconnects, 1);
  assert.equal(f.counts().analyserDisconnects, 1);
  assert.equal(f.track.readyState, 'live');
  assert.equal(f.context.state, 'running');
  assert.equal(f.el.audio.dataset.state, 'disconnected');
});
