"""Two TabScribe views at once: one writes each session, the one showing it.

Real panel documents run side by side, as the side panels of two windows do,
with the scripted recognizer and silent tab capture of history_test.py. History
and the recovery copy are read from storage directly.
"""
import sys
import time

from history_test import BOOT, LIST, STORED, boot, record, reload, say, stop, history
from ux_test import UI

COPY = "chrome.storage.session.get('liveTranscript').then(r => r.liveTranscript?.session?.id ?? null)"
SHOWN = "document.getElementById('transcript').textContent"


def open_view(ui):
    """Another panel document, booted like the first; it becomes the current one."""
    ui.tid, ui.sid = ui.chrome.new_tab(f'chrome-extension://{ui.ext_id}/sidepanel.html')
    ui.chrome.send('Page.enable', session_id=ui.sid)
    ui.chrome.send('Page.addScriptToEvaluateOnNewDocument', session_id=ui.sid, source=BOOT)
    reload(ui)
    return ui.tid, ui.sid


def copied(ui, timeout=10):
    """The session in the recovery copy, once the debounced autosave has written it."""
    deadline = time.time() + timeout
    while (session_id := ui.js(COPY)) is None and time.time() < deadline:
        time.sleep(.2)
    return session_id


def use(ui, view):
    ui.tid, ui.sid = view


def close(ui, view):
    ui.chrome.send('Target.closeTarget', targetId=view[0])
    time.sleep(.5)


def delete(ui, session_id):
    history(ui)
    ui.js(f"document.querySelector('[data-session-id=\"{session_id}\"] .history-delete').click()")
    time.sleep(2.5)
    return {'undo': ui.js("!document.getElementById('undoBar').hidden"),
            'issue': ui.js("document.getElementById('issues').textContent"),
            'stored': [s['id'] for s in ui.js(STORED)]}


def two_views(ui):
    boot(ui)
    a = (ui.tid, ui.sid)
    record(ui)
    say(ui, 'Only the first view writes this.')
    session_id = copied(ui)
    ui.check('the first view recording has its session in the recovery copy', bool(session_id), session_id)

    b = open_view(ui)
    ui.check('a second view does not take over the session the first is recording',
             ui.js("document.querySelectorAll('#transcript .seg').length") == 0
             and 'restored' not in ui.js("document.getElementById('status').textContent"),
             ui.js("document.getElementById('status').textContent"))
    use(ui, a)
    stop(ui)
    ui.check('the first view still writes its session on Stop',
             [s['text'] for s in ui.js(STORED)] == ['Only the first view writes this.'], ui.js(STORED))

    use(ui, b)
    refused = delete(ui, session_id)
    ui.check('the second view cannot delete the session the first is showing',
             refused['stored'] == [session_id] and not refused['undo']
             and 'open in another TabScribe view' in refused['issue'], refused)
    use(ui, a)
    ui.check('the first view keeps showing it', 'Only the first view writes this.' in ui.js(SHOWN))

    close(ui, a)
    c = open_view(ui)
    ui.check('once the first view has closed, a new view adopts its session',
             'Only the first view writes this.' in ui.js(SHOWN)
             and 'restored' in ui.js("document.getElementById('status').textContent"),
             ui.js("document.getElementById('status').textContent"))
    use(ui, b)
    still = delete(ui, session_id)
    ui.check('the session that view adopted cannot be deleted from the second view either',
             still['stored'] == [session_id] and not still['undo'], still)

    close(ui, c)
    use(ui, b)
    done = delete(ui, session_id)
    ui.check('with no view showing it, the second view deletes it, with Undo',
             done['stored'] == [] and done['undo'], done)
    ui.check('the recovery copy left with it is deleted too', ui.js(COPY) is None, ui.js(COPY))
    d = open_view(ui)
    ui.check('a view opened afterwards does not bring the deleted session back',
             ui.js("document.querySelectorAll('#transcript .seg').length") == 0
             and [e['id'] for e in history(ui)] == [], ui.js(LIST))
    close(ui, d)
    use(ui, b)


if __name__ == '__main__':
    ui = UI()
    try:
        two_views(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('two-views'))
