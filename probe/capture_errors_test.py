"""Audio failures must release resources and retain the real reason."""
import sys
import time

from ux_test import UI
from error_paths_test import prepare, reload, snapshot
from transfer_errors_test import begin


BUSY_MESSAGE = (
    "Error: This tab's audio is already being captured by another process. "
    "Try closing the extension, reloading the page, and reopening the extension."
)


def active_stream(ui):
    # BOOT is already installed by prepare(). Intercept the real worker reply
    # shape before init(), not a fabricated recognizer failure after startup.
    ui.chrome.send('Page.addScriptToEvaluateOnNewDocument', session_id=ui.sid, source="""
      (() => {
        fault.captureBusy = true;
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (msg, ...args) => {
          if (msg?.type === 'GET_STREAM_ID' && fault.captureBusy) {
            return Promise.resolve({ok:false, error:'Cannot capture a tab with an active stream.', workerVersion:window.PROTOCOL_VERSION});
          }
          return send(msg, ...args);
        };
      })();
    """)
    ui.chrome.send('Page.reload', session_id=ui.sid)
    ui.chrome.wait_for_js(ui.sid, "!!window.fault && document.getElementById('status').classList.contains('error')")
    data = snapshot(ui)
    ui.check('first-open capture conflict explains the cause and safe recovery',
             data['status'] == BUSY_MESSAGE, data)
    ui.check('capture conflict leaves Record usable without starting recognition',
             not data['disabled'] and data['pressed'] == 'false' and ui.js('recognizers.length') == 0, data)
    ui.size(280, 460)
    ui.check('capture recovery instructions fit the narrow panel', ui.js("""(() => {
      const r = document.getElementById('status').getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
    })()"""))
    ui.shot('capture-busy')

    ui.js("document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('status').classList.contains('error') && document.getElementById('recordBtn').getAttribute('aria-pressed') === 'false'")
    data = snapshot(ui)
    ui.check('Record retry keeps the same actionable capture-conflict message',
             data['status'] == BUSY_MESSAGE and not data['disabled'], data)

    ui.js("fault.captureBusy = false; document.getElementById('includeMic').checked = false; document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "recognizers.length > 0 && document.getElementById('dot').dataset.state === 'listening'")
    data = snapshot(ui)
    ui.check('Record recovers after the competing capture is released',
             data['pressed'] == 'true' and not data['error'] and 'captured' not in data['status'], data)
    ui.check('capture-conflict recovery has no unhandled exceptions', not data['unhandled'], data)


def run(ui):
    prepare(ui)
    ui.js("captureTracks.forEach(t=>t.stop()); fault.graphThrows=true; document.getElementById('recordBtn').click()")
    time.sleep(.25)
    data=snapshot(ui)
    ui.check('audio graph failure keeps the specific reason visible',
             data['error'] and 'Audio graph construction failed' in data['status'], data)
    ui.check('failed graph construction releases the captured stream',
             ui.js("captureTracks.length === 2 && captureTracks.every(t=>t.readyState==='ended')"), data)

    reload(ui)
    ui.js("""captureTracks.forEach(t=>t.stop());
      Object.defineProperty(AudioContext.prototype, 'state', {configurable:true, get(){return 'suspended'}});
      AudioContext.prototype.resume=async()=>{throw new Error('Audio output blocked')};
      document.getElementById('recordBtn').click();""")
    time.sleep(.3)
    data=snapshot(ui)
    ui.check('a blocked audio context cannot claim Listening',
             data['error'] and 'Audio output blocked' in data['status'] and data['pressed']=='false', data)
    ui.check('blocked audio cleanup releases all captured tracks',
             ui.js("captureTracks.length === 2 && captureTracks.every(t=>t.readyState==='ended')"), data)

    reload(ui)
    begin(ui)
    ui.js("captureTracks.at(-1).dispatchEvent(new Event('ended'))")
    ui.chrome.wait_for_js(ui.sid, "!document.getElementById('recordBtn').disabled", timeout=6)
    data=snapshot(ui)
    ui.check('unexpected tab-audio ending retains its reason after Stop finishes',
             'Tab audio ended' in data['status'] and 'toolbar' in data['status'] and data['pressed']=='false', data)
    ui.check('audio-failure paths do not throw unhandled exceptions', not data['unhandled'], data)
    active_stream(ui)


if __name__=='__main__':
    ui=UI()
    try: run(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('capture-errors'))
