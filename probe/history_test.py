"""Session History in the real panel: Record to Stop is one entry, kept locally.

Speech comes from a scripted recognizer and tab capture from a silent stub,
injected before the panel loads (the same boundaries error_paths_test.py fakes);
the panel, its controller and chrome.storage are real. Downloads are read back
from disk, and storage is read directly, so neither check trusts the UI's word.
"""
import json
import sys
import tempfile
import time

from ux_test import UI

BOOT = r"""
(() => {
  window.recognizers = [];
  class Recognition {
    static async available() { return 'available'; }
    static async install() { return true; }
    constructor() { recognizers.push(this); this.results = []; }
    start() { queueMicrotask(() => this.onstart?.()); }
    stop() { queueMicrotask(() => this.onend?.()); }
    abort() { queueMicrotask(() => this.onend?.()); }
    // One final result per call, as Chrome delivers a finished utterance.
    say(text) {
      const result = Object.assign([{ transcript: text }], { isFinal: true });
      this.results.push(result);
      this.onresult?.({ resultIndex: this.results.length - 1, results: this.results });
    }
  }
  window.SpeechRecognition = Recognition;
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    if (!constraints?.audio?.mandatory) return gum(constraints);
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const source = ctx.createConstantSource(); source.offset.value = 0;
    source.connect(dest); source.start();
    return dest.stream;
  };
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (msg, ...args) => {
    if (msg?.type === 'GET_STREAM_ID') return Promise.resolve({ok: true, streamId: 'fixture', tabId: 1,
      title: 'Weekly planning – Google Meet', workerVersion: window.PROTOCOL_VERSION});
    return send(msg, ...args);
  };
})();
"""

LIST = """[...document.querySelectorAll('#historyList .history-item')].map(item => ({
  id: item.dataset.sessionId,
  title: item.querySelector('.history-title').textContent,
  when: item.querySelector('.history-when').textContent,
  download: !!item.querySelector('.history-download'),
  remove: !!item.querySelector('.history-delete'),
}))"""

STORED = """(async () => {
  const all = await chrome.storage.local.get(null);
  const sessions = Object.keys(all).filter(k => k.startsWith('historyMeta:')).map(k => all[k]);
  const text = id => (all['historyText:' + id]?.snapshot?.segments || []).map(s => s.text).join(' ');
  return sessions.sort((a, b) => b.startedAt - a.startedAt)
    .map(s => ({ id: s.id, title: s.title, ended: s.endedAt !== null, text: text(s.id) }));
})()"""


def boot(ui):
    ui.chrome.send('Page.enable', session_id=ui.sid)
    ui.chrome.send('Page.addScriptToEvaluateOnNewDocument', session_id=ui.sid, source=BOOT)
    reload(ui)


def reload(ui):
    ui.chrome.send('Page.reload', session_id=ui.sid)
    ui.chrome.wait_for_js(ui.sid, "!!window.recognizers && !document.getElementById('recordBtn').disabled"
                          " && /Ready|restored|Press Record/.test(document.getElementById('status').textContent)",
                          timeout=20)
    ui.js("document.getElementById('includeMic').checked = false")


def record(ui):
    count = ui.js('recognizers.length')
    ui.js("document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, f"recognizers.length > {count} && /Listening/.test("
                          "document.getElementById('status').textContent)", timeout=10)


def say(ui, text):
    ui.js(f"recognizers.at(-1).say({json.dumps(text)})")
    ui.chrome.wait_for_js(ui.sid, f"document.getElementById('transcript').textContent.includes({json.dumps(text)})")


def stop(ui):
    ui.js("document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "/^Stopped/.test(document.getElementById('status').textContent)", timeout=10)


def history(ui):
    ui.open_history()
    time.sleep(.2)
    return ui.js(LIST)


def lifecycle(ui, downloads):
    boot(ui)
    record(ui)
    say(ui, 'Welcome to the planning meeting.')
    live = history(ui)
    ui.check('the session being recorded is listed, named after its tab, with Download only',
             len(live) == 1 and live[0]['title'] == 'Weekly planning – Google Meet'
             and live[0]['download'] and not live[0]['remove'] and live[0]['when'].endswith('recording'), live)
    ui.check('History says where it is kept',
             ui.js("document.querySelector('.history-note').textContent")
             == 'History is kept in this browser until you delete it.')
    ui.show_transcript()
    text = ui.download_and_read(downloads)
    ui.check('downloading the live session writes what was said so far', text == 'Welcome to the planning meeting.', text)
    ui.check('downloading clears nothing', ui.js("document.querySelectorAll('.seg').length") == 1)
    say(ui, 'Agenda item one.')
    text = ui.download_and_read(downloads)
    ui.check('speech after a download is in the next download',
             text == 'Welcome to the planning meeting. Agenda item one.', text)

    stop(ui)
    ui.check('Stop says the session is saved', ui.js("document.getElementById('status').textContent")
             == 'Stopped. Saved in History.')
    stored = ui.js(STORED)
    ui.check('Stop wrote the session to this browser\'s local storage with its exact text',
             len(stored) == 1 and stored[0]['ended']
             and stored[0]['text'] == 'Welcome to the planning meeting. Agenda item one.'
             and stored[0]['title'] == 'Weekly planning – Google Meet', stored)
    ui.check('nothing is written to synced storage', ui.js("chrome.storage.sync.get(null)") == {})
    # Speech came just before Stop, so the last debounced write predates the end.
    reload(ui)
    ui.check('a panel reopened right after Stop knows the session ended',
             ui.js("document.getElementById('status').textContent")
             == 'Earlier transcript restored. Press Record to start a new session.',
             ui.js("document.getElementById('status').textContent"))
    first = history(ui)
    ui.check('a stopped session can be deleted', len(first) == 1 and first[0]['remove'], first)
    ui.show_transcript()

    record(ui)
    ui.check('Record after Stop starts an empty screen', ui.js("document.querySelectorAll('.seg').length") == 0)
    say(ui, 'Second meeting about the launch.')
    stop(ui)
    both = history(ui)
    stored = ui.js(STORED)
    ui.check('each recording is its own entry, newest first',
             [s['text'] for s in stored] == ['Second meeting about the launch.',
                                             'Welcome to the planning meeting. Agenda item one.']
             and [e['id'] for e in both] == [s['id'] for s in stored], {'list': both, 'stored': stored})
    ui.show_transcript()
    text = ui.download_and_read(downloads, entry=1)
    ui.check('an earlier session downloads from History with its own text',
             text == 'Welcome to the planning meeting. Agenda item one.', text)
    return [s['id'] for s in stored]


def deleting(ui, ids):
    newest, older = ids
    history(ui)
    ui.js(f"document.querySelector('[data-session-id=\"{older}\"] .history-delete').click()")
    ui.chrome.wait_for_js(ui.sid, "!document.getElementById('undoBar').hidden")
    time.sleep(.2)
    ui.check('Delete removes the entry from the list and from storage at once, with no question',
             [e['id'] for e in ui.js(LIST)] == [newest] and [s['id'] for s in ui.js(STORED)] == [newest]
             and ui.js("!document.getElementById('confirmBar')"))
    ui.check('the screen keeps the session it shows', ui.js("document.getElementById('transcript').textContent")
             .count('Second meeting about the launch.') == 1)
    ui.js("document.getElementById('undoClearBtn').click()")
    time.sleep(.4)
    ui.check('Undo puts the deleted session back in the list and in storage',
             [e['id'] for e in ui.js(LIST)] == ids and [s['id'] for s in ui.js(STORED)] == ids)

    ui.js(f"document.querySelector('[data-session-id=\"{newest}\"] .history-delete').click()")
    ui.chrome.wait_for_js(ui.sid, "!document.getElementById('undoBar').hidden")
    ui.show_transcript()
    ui.check('deleting the session on screen clears the screen', ui.js("document.querySelectorAll('.seg').length") == 0)
    # Let the recovery copy follow the empty screen before Undo; the reopen in
    # the next step then shows whether Undo wrote it back.
    time.sleep(3)
    ui.js("document.getElementById('undoClearBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "document.querySelectorAll('.seg').length === 1")
    ui.check('Undo brings it back on screen and in History',
             ui.js("document.getElementById('transcript').textContent").count('Second meeting about the launch.') == 1
             and [s['id'] for s in ui.js(STORED)] == ids)


def reopening(ui, ids):
    reload(ui)
    ui.check('reopening the panel restores the stopped session and says what Record will do',
             ui.js("document.getElementById('status').textContent")
             == 'Earlier transcript restored. Press Record to start a new session.'
             and ui.js("document.getElementById('transcript').textContent").count('Second meeting about the launch.') == 1)
    ui.check('History outlives the panel', [e['id'] for e in history(ui)] == ids)

    # A panel closed mid-session: the session continues when it reopens.
    ui.show_transcript()
    record(ui)
    say(ui, 'Third meeting, interrupted.')
    reload(ui)
    stored = ui.js(STORED)
    ui.check('a session cut off by closing the panel was written on the way out',
             len(stored) == 3 and stored[0]['text'] == 'Third meeting, interrupted.' and not stored[0]['ended'], stored)
    record(ui)
    say(ui, 'And it continues.')
    stop(ui)
    stored = ui.js(STORED)
    ui.check('Record after reopening continues the same session',
             len(stored) == 3 and stored[0]['text'] == 'Third meeting, interrupted. And it continues.'
             and stored[0]['ended'], stored)


def layout(ui):
    for width, height in ((280, 320), (360, 720)):
        ui.size(width, height)
        history(ui)
        shape = ui.js("""(() => {
          const rows = [...document.querySelectorAll('#historyList .history-item')];
          const buttons = rows.flatMap(r => [...r.querySelectorAll('button')]).map(b => b.getBoundingClientRect());
          const view = document.getElementById('historyView').getBoundingClientRect();
          return {rows: rows.length, targets: buttons.every(r => r.width >= 28 && r.height >= 28),
                  inside: buttons.every(r => r.right <= innerWidth && r.left >= 0),
                  overflow: document.documentElement.scrollWidth > innerWidth,
                  scrolls: getComputedStyle(document.getElementById('historyView')).overflowY,
                  bottom: view.bottom, height: innerHeight};
        })()""")
        ui.check(f'{width}x{height}: History rows keep 28px targets, inside the panel, scrolling on their own',
                 shape['rows'] == 3 and shape['targets'] and shape['inside'] and not shape['overflow']
                 and shape['scrolls'] == 'auto' and shape['bottom'] <= shape['height'] + 0.5, shape)
    ui.show_transcript()


def deleted_stays_deleted(ui):
    # Stopped above, the third session is on screen. Deleting it must also
    # delete the recovery copy a reopened panel restores from. The wait lets any
    # debounced write land first, so only the delete itself can remove the copy.
    entries = history(ui)
    time.sleep(3)
    ui.js(f"document.querySelector('[data-session-id=\"{entries[0]['id']}\"] .history-delete').click()")
    ui.chrome.wait_for_js(ui.sid, "!document.getElementById('undoBar').hidden")
    time.sleep(.3)
    reload(ui)
    ui.check('a deleted session does not come back when the panel reopens',
             ui.js("document.querySelectorAll('#transcript .seg').length") == 0
             and 'restored' not in ui.js("document.getElementById('status').textContent")
             and [e['id'] for e in history(ui)] == [e['id'] for e in entries[1:]],
             ui.js("document.getElementById('status').textContent"))


if __name__ == '__main__':
    ui = UI()
    try:
        with tempfile.TemporaryDirectory() as downloads:
            ids = lifecycle(ui, downloads)
            deleting(ui, ids)
            reopening(ui, ids)
            layout(ui)
            deleted_stays_deleted(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('history'))
