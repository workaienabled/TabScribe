"""The "You" toggle in the real panel: your own speech, shown live on request.

The tab's and the microphone's recognizers are scripted, and tab capture, the
microphone stream and its permission are stubbed, all before the panel loads.
The panel, its controller, its preferences and chrome.storage are real. The
clipboard and the downloaded file are read back, so no check trusts the UI's
own account of what it copied or saved.
"""
import json
import sys
import tempfile
import time

from ux_test import UI, native_copy

BOOT = r"""
(() => {
  window.recognizers = [];
  class Recognition {
    static async available() { return 'available'; }
    static async install() { return true; }
    constructor() {
      // The microphone's recognizer is the one mic.js creates.
      this.who = /\/mic\.js/.test(new Error().stack) ? 'mic' : 'tab';
      recognizers.push(this);
      this.results = [];
    }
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
  const silence = () => {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const source = ctx.createConstantSource(); source.offset.value = 0;
    source.connect(dest); source.start();
    return dest.stream;
  };
  // Tab capture and the microphone both get silence: speech is scripted above.
  navigator.mediaDevices.getUserMedia = async () => silence();
  navigator.mediaDevices.enumerateDevices = async () =>
    [{ kind: 'audioinput', deviceId: 'default', groupId: 'fixture', label: 'Fixture microphone' }];
  // The state a user reaches by allowing the microphone once.
  const query = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = desc => desc?.name === 'microphone'
    ? Promise.resolve({ state: 'granted', onchange: null }) : query(desc);
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (msg, ...args) => {
    if (msg?.type === 'GET_STREAM_ID') return Promise.resolve({ok: true, streamId: 'fixture', tabId: 1,
      title: 'Weekly planning – Google Meet', workerVersion: window.PROTOCOL_VERSION});
    return send(msg, ...args);
  };
})();
"""

# Each line as the reader sees it, label included.
ROWS = "[...document.querySelectorAll('#transcript .seg')].map(row => row.innerText.trim())"
PRESSED = "document.getElementById('youBtn')?.getAttribute('aria-pressed')"
STORED = "chrome.storage.local.get('prefs').then(got => got.prefs || {})"


def reload(ui):
    ui.chrome.send('Page.reload', session_id=ui.sid)
    ui.chrome.wait_for_js(ui.sid, "!!window.recognizers && !document.getElementById('recordBtn').disabled"
                          " && /Ready|restored|Press Record/.test(document.getElementById('status').textContent)",
                          timeout=20)


def boot(ui):
    # Native Ctrl+C is read back from the real clipboard.
    ui.chrome.send('Browser.grantPermissions', permissions=['clipboardReadWrite', 'clipboardSanitizedWrite'])
    ui.chrome.send('Page.enable', session_id=ui.sid)
    ui.chrome.send('Page.addScriptToEvaluateOnNewDocument', session_id=ui.sid, source=BOOT)
    reload(ui)


def record(ui):
    ui.js("document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "recognizers.some(r => r.who === 'tab') && /Listening/.test("
                          "document.getElementById('status').textContent)", timeout=10)
    ui.chrome.wait_for_js(ui.sid, "recognizers.some(r => r.who === 'mic')", timeout=10)


def say(ui, who, text):
    ui.js(f"recognizers.filter(r => r.who === {json.dumps(who)}).at(-1).say({json.dumps(text)})")
    # A few milliseconds apart, so every line has its own start time.
    time.sleep(.05)


def settle(ui, text, timeout=5):
    """Wait until `text` is on screen, or give up; the check that follows decides."""
    deadline = time.monotonic() + timeout
    probe = f"document.getElementById('transcript').textContent.includes({json.dumps(text)})"
    while time.monotonic() < deadline and not ui.js(probe):
        time.sleep(.1)


def you(ui, on):
    if ui.js(PRESSED) != ('true' if on else 'false'):
        ui.js("document.getElementById('youBtn').click()")
    ui.chrome.wait_for_js(ui.sid, f"{PRESSED} === {json.dumps('true' if on else 'false')}", timeout=5)
    time.sleep(.2)


def default_off(ui):
    ui.check('You is on screen, beside Clear screen, and off by default',
             ui.js(PRESSED) == 'false'
             and ui.js("document.getElementById('youBtn').nextElementSibling === document.getElementById('clearScreenBtn')"
                       " && document.getElementById('youBtn').parentElement.classList.contains('controls')")
             and ui.js(STORED).get('showMic') is not True)


def live_lines(ui, downloads):
    record(ui)
    say(ui, 'tab', 'Welcome everyone.')
    settle(ui, 'Welcome')
    say(ui, 'mic', 'Thanks for having me.')
    time.sleep(.3)
    ui.check('with You off, only the meeting is shown, as before, without labels',
             ui.js(ROWS) == ['Welcome everyone.'], ui.js(ROWS))

    you(ui, True)
    ui.check('turning You on shows your lines too, each line labelled',
             ui.js(ROWS) == ['Meeting: Welcome everyone.', 'You: Thanks for having me.'], ui.js(ROWS))
    ui.check('You stays on for the next panel', ui.js(STORED).get('showMic') is True, ui.js(STORED))

    say(ui, 'tab', 'First item is the budget.')
    say(ui, 'mic', 'I have the numbers.')
    settle(ui, 'numbers')
    ui.check('new lines from either side are added live, at the end',
             ui.js(ROWS) == ['Meeting: Welcome everyone.', 'You: Thanks for having me.',
                             'Meeting: First item is the budget.', 'You: I have the numbers.'], ui.js(ROWS))
    colours = ui.js("""(() => {
      const rows = [...document.querySelectorAll('#transcript .seg')];
      const style = el => getComputedStyle(el).color;
      return {meeting: style(rows[0].querySelector('.who')), you: style(rows[1].querySelector('.who')),
              speech: [...new Set(rows.map(r => style(r.querySelector('.txt'))))],
              accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()};
    })()""")
    ui.check('the labels set You apart in the accent colour; the speech keeps one colour',
             colours['meeting'] != colours['you'] and len(colours['speech']) == 1
             and colours['you'] not in colours['speech'], colours)

    # A line that arrives while a passage is selected goes after it and moves nothing.
    held = ui.js("""(() => {
      const row = document.querySelectorAll('#transcript .seg')[1];
      row.dataset.probe = 'held';
      const range = document.createRange();
      range.selectNodeContents(row);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      return getSelection().toString();
    })()""")
    say(ui, 'mic', 'Second point.')
    settle(ui, 'Second point')
    after = ui.js("""({selected: getSelection().toString(),
      same: document.querySelectorAll('#transcript .seg')[1].dataset.probe === 'held'})""")
    ui.check('a line arriving during a selection leaves the selected line and its selection in place',
             after['same'] and after['selected'] == held and ui.js(ROWS)[-1] == 'You: Second point.',
             {'held': held, **after})

    shown = ui.js(ROWS)
    ui.js("""(() => {
      const rows = document.querySelectorAll('#transcript .seg');
      const range = document.createRange();
      range.setStartBefore(rows[0].firstChild);
      range.setEnd(rows[rows.length - 1], rows[rows.length - 1].childNodes.length);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    })()""")
    copied = native_copy(ui.chrome, ui.sid, ui.tid)
    ui.check('a copied passage carries the You: and Meeting: labels',
             copied.strip().split('\n') == shown, copied)
    ui.js("getSelection().removeAllRanges()")

    expected = '\n'.join(['Meeting: Welcome everyone.', 'You: Thanks for having me.',
                          'Meeting: First item is the budget.', 'You: I have the numbers.', 'You: Second point.'])
    with_you = ui.download_and_read(downloads)
    ui.check('the download is the merged file, as before', with_you == expected, with_you)
    you(ui, False)
    ui.check('turning You off shows the meeting alone again, without labels',
             ui.js(ROWS) == ['Welcome everyone.', 'First item is the budget.'], ui.js(ROWS))
    without = ui.download_and_read(downloads)
    ui.check('You changes only the screen: the file is byte-identical either way', without == with_you, without)


def remembered(ui, downloads):
    you(ui, True)
    reload(ui)
    ui.check('a reopened panel keeps You on and labels the restored lines',
             ui.js(PRESSED) == 'true' and ui.js(ROWS)[:2] == ['Meeting: Welcome everyone.',
                                                             'You: Thanks for having me.'], ui.js(ROWS))
    # Record continues the restored session on a new clock, so this line starts
    # "earlier" than every restored one. It still goes at the end.
    record(ui)
    say(ui, 'tab', 'Back after reopening.')
    settle(ui, 'reopening')
    rows = ui.js(ROWS)
    ui.check('a line recorded after reopening goes after the restored lines',
             rows[-1] == 'Meeting: Back after reopening.' and rows[0] == 'Meeting: Welcome everyone.', rows)
    text = ui.download_and_read(downloads)
    ui.check('the saved file keeps a recording continued after reopening in order',
             text.split('\n') == ['Meeting: Welcome everyone.', 'You: Thanks for having me.',
                                   'Meeting: First item is the budget.', 'You: I have the numbers.',
                                   'You: Second point.', 'Meeting: Back after reopening.'], text)


def coupling(ui):
    # You is on. The microphone setting off turns You off: nothing new could appear.
    ui.js("document.getElementById('prefsBtn').click()")
    ui.js("document.getElementById('includeMic').click()")
    time.sleep(.3)
    stored = ui.js(STORED)
    ui.check('turning the microphone off in Preferences turns You off',
             ui.js(PRESSED) == 'false' and stored.get('includeMic') is False and stored.get('showMic') is False,
             stored)
    ui.js("document.getElementById('prefsBtn').click()")
    you(ui, True)
    stored = ui.js(STORED)
    ui.check('turning You on turns the microphone setting back on',
             ui.js("document.getElementById('includeMic').checked") and stored.get('includeMic') is True
             and stored.get('showMic') is True, stored)


def clearing(ui):
    # You is on, and the reopened panel is recording.
    ui.js("document.getElementById('clearScreenBtn').click()")
    time.sleep(.2)
    say(ui, 'mic', 'After the clear.')
    settle(ui, 'After the clear')
    you(ui, False)
    you(ui, True)
    ui.check('Clear screen clears your lines as well, also after You is turned off and on',
             ui.js(ROWS) == ['You: After the clear.'], ui.js(ROWS))


def your_lines_alone(ui):
    # Record after Stop starts an empty screen; only you speak, enough to scroll.
    mics = ui.js("recognizers.filter(r => r.who === 'mic').length")
    ui.js("document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "!document.getElementById('recordBtn').disabled"
                          " && /Stopped/.test(document.getElementById('status').textContent)", timeout=10)
    ui.js("document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, f"recognizers.filter(r => r.who === 'mic').length > {mics}"
                          " && /Listening/.test(document.getElementById('status').textContent)", timeout=10)
    for i in range(60):
        say(ui, 'mic', f'My own point number {i}, while the meeting stays silent.')
    settle(ui, 'number 59')
    ui.js("document.getElementById('transcript').scrollTop = 0")
    time.sleep(.4)
    # The check means nothing unless the lines overflow the transcript.
    shown = ui.js("(() => { const t = document.getElementById('transcript');"
                  " return { rows: t.querySelectorAll('.seg').length,"
                  " overflow: t.scrollHeight > t.clientHeight,"
                  " jump: !document.getElementById('jumpLatestBtn').hidden }; })()")
    ui.check('Back to live is offered when your own lines alone fill the view',
             shown['rows'] == 60 and shown['overflow'] and shown['jump'], shown)
    ui.js("document.getElementById('jumpLatestBtn').click()")
    time.sleep(.4)
    end = ui.js("(() => { const t = document.getElementById('transcript');"
                " return t.scrollHeight - t.scrollTop - t.clientHeight < 2; })()")
    ui.check('Back to live returns to your latest line', end, end)


if __name__ == '__main__':
    ui = UI()
    try:
        with tempfile.TemporaryDirectory() as downloads:
            boot(ui)
            default_off(ui)
            live_lines(ui, downloads)
            remembered(ui, downloads)
            coupling(ui)
            clearing(ui)
            your_lines_alone(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('you'))
