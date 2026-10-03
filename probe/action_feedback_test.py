"""Acknowledgement and focus survive the paths that used to disturb them.

Recognition status and copy/download acknowledgement are separate channels, so
confirming a copy must not overwrite what capture is doing. The clipboard
fallback must return keyboard focus as well as the visible selection.

Real Chrome, real clipboard, real fixture transcript. The transcript text is a
UI fixture, not recognition evidence.
"""
import sys
import tempfile
import time

from focus_test import click
from ux_test import UI

ANNOUNCED = "(document.getElementById('actionLog') || {}).textContent || ''"


def failing_state(ui):
    """Put the panel in a genuine recognition error, via the real Record path."""
    click(ui, 'recordBtn')
    ui.chrome.wait_for_js(
        ui.sid, "document.getElementById('status').classList.contains('error')", timeout=15)
    return ui.js("document.getElementById('status').textContent")


def acknowledgement(ui):
    ui.size(380, 700)
    ui.fixture(3)
    ui.capture_store()
    ui.chrome.send('Browser.grantPermissions',
                   permissions=['clipboardReadWrite', 'clipboardSanitizedWrite'])
    ui.chrome.send('Target.activateTarget', targetId=ui.tid)
    ui.chrome.send('Emulation.setFocusEmulationEnabled', session_id=ui.sid, enabled=True)
    ui.js("""(() => {
      const t = document.getElementById('copyToast');
      t.checked = false; t.dispatchEvent(new Event('change'));
    })()""")

    # Selection copy must leave recognition failures visible and stay quiet.
    failed = failing_state(ui)
    ui.check('the panel really is reporting a recognition failure',
             'error' in ui.js("document.getElementById('status').className"), failed)
    ui.js("navigator.clipboard.writeText('__NOT_COPIED__')")
    announced_before = ui.js(ANNOUNCED)
    selected = ui.select_transcript()
    ui.js("document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))")
    time.sleep(.4)
    after = ui.js("""({
      text: document.getElementById('status').textContent,
      isError: document.getElementById('status').classList.contains('error'),
      announced: """ + ANNOUNCED + """,
      toastShown: document.getElementById('toast').classList.contains('show'),
      markedControls: document.querySelectorAll('button.did').length,
    })""")
    copied = ui.js('navigator.clipboard.readText()')
    ui.check('selection copy wrote the exact transcript selection to the real clipboard',
             bool(selected) and copied == selected, copied)
    ui.check('a copy does not overwrite the recognition status',
             after['text'] == failed, {'before': failed, **after})
    ui.check('and does not clear the recognition error',
             after['isError'] is True, after)
    ui.check('with the toast off, selection copy has no visual acknowledgement',
             after['markedControls'] == 0 and not after['toastShown'], after)
    ui.check('with the toast off, selection copy makes no live-region announcement',
             after['announced'] == announced_before, after)

    # Download still acknowledges the explicit action, independently of capture.
    ui.js("(() => { const l = document.getElementById('actionLog'); if (l) l.textContent = ''; })()")
    expected = ui.js('fixtureStore.toText()')
    with tempfile.TemporaryDirectory(prefix='tabscribe-feedback-dl-') as directory:
        written = ui.download_and_read(directory)
    ui.check('the acknowledged download contains the entire transcript',
             bool(expected) and written == expected, written)
    saved = ui.js("""({
      text: document.getElementById('status').textContent,
      isError: document.getElementById('status').classList.contains('error'),
      announced: """ + ANNOUNCED + """,
      done: document.getElementById('downloadBtn').classList.contains('did'),
    })""")
    ui.check('a download does not overwrite the recognition status',
             saved['text'] == failed and saved['isError'] is True, saved)
    ui.check('the download acknowledges itself and is announced',
             saved['done'] is True and 'download' in saved['announced'].lower(), saved)

    # That download also cleared the transcript. Take it back: the failure below
    # is about a download that breaks while building the file, which needs text
    # to build from — against an empty panel it would report "nothing to
    # download" and this check would pass for the wrong reason.
    ui.undo_clear()
    ui.check('Undo restores the transcript the download cleared',
             ui.js("document.querySelectorAll('.seg').length") == 3)

    # --- a real failure must still reach the status line --------------------
    ui.js("""(() => {
      window.__realCreate = URL.createObjectURL;
      URL.createObjectURL = () => { throw new Error('disk is full'); };
    })()""")
    click(ui, 'downloadBtn')
    time.sleep(.4)
    broke = ui.js("""({
      text: document.getElementById('issues').innerText,
      isError: !document.getElementById('issues').hidden,
    })""")
    ui.check('a failed download reports independently of recognition status',
             broke['isError'] is True and 'could not save' in broke['text'].lower(), broke)
    ui.js("URL.createObjectURL = window.__realCreate")

    # --- with the toast ON, nothing changes about the status ---------------
    ui.js("""(() => {
      const t = document.getElementById('copyToast');
      t.checked = true; t.dispatchEvent(new Event('change'));
      document.getElementById('status').textContent = 'Listening…';
      document.getElementById('status').classList.remove('error');
    })()""")
    ui.js("navigator.clipboard.writeText('__TOAST_SENTINEL__')")
    selected = ui.js("""(() => {
      document.getElementById('transcript').focus({preventScroll: true});
      const range = document.createRange();
      range.selectNodeContents(document.querySelectorAll('.seg .txt')[1]);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
      return getSelection().toString();
    })()""")
    time.sleep(.4)
    quiet = ui.js("""({
      text: document.getElementById('status').textContent,
      toastShown: document.getElementById('toast').classList.contains('show'),
    })""")
    ui.check('with the toast on, the toast confirms and the status is left alone',
             quiet['toastShown'] is True and quiet['text'] == 'Listening…', quiet)
    ui.check('the optional toast accompanies a real clipboard write',
             bool(selected) and ui.js('navigator.clipboard.readText()') == selected)

    # The toast stays decorative; explicit actions have a separate live region.
    channels = ui.js("""(() => {
      const live = [...document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')]
        .filter((e) => e.getAttribute('aria-hidden') !== 'true')
        .map((e) => e.id || e.className);
      return {live, toastHidden: document.getElementById('toast').getAttribute('aria-hidden')};
    })()""")
    ui.check('the toast cannot duplicate the explicit-action live region',
             'toast' not in channels['live'] and 'actionLog' in channels['live'], channels)
    ui.check('the Undo receipt is not a second live region beside the action log',
             'undoLabel' not in channels['live'], channels)


def fallback_focus(ui):
    """The clipboard fallback runs when the document is not focused."""
    ui.fixture(3)
    ui.capture_store()
    ui.chrome.send('Browser.grantPermissions',
                   permissions=['clipboardReadWrite', 'clipboardSanitizedWrite'])
    ui.chrome.send('Target.activateTarget', targetId=ui.tid)
    ui.chrome.send('Emulation.setFocusEmulationEnabled', session_id=ui.sid, enabled=True)
    # Force the real fallback: the modern API rejects exactly as it does from an
    # unfocused document, and execCommand actually performs the copy.
    ui.js("navigator.clipboard.writeText('__FALLBACK_SENTINEL__')")
    ui.js("window.__realWrite = navigator.clipboard.writeText.bind(navigator.clipboard); navigator.clipboard.writeText = () => Promise.reject(new Error('not focused'))")

    picked = ui.js("""(() => {
      document.getElementById('transcript').focus();
      const node = document.querySelector('.seg .txt').firstChild;
      const start = node.data.indexOf('We discussed');
      const r = document.createRange();
      r.setStart(node, start); r.setEnd(node, start + 'We discussed the roadmap'.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      return {focused: document.activeElement.id, text: s.toString()};
    })()""")
    ui.check('the transcript holds keyboard focus and a selection',
             picked['focused'] == 'transcript' and picked['text'] == 'We discussed the roadmap',
             picked)

    ui.js("document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))")
    time.sleep(.8)
    landed = ui.js("""({
      focused: document.activeElement ? document.activeElement.id : '',
      selection: getSelection().toString(),
      scratch: document.querySelectorAll('textarea').length,
    })""")
    ui.check('the fallback really copied the exact passage',
             ui.js('navigator.clipboard.readText()') == picked['text'], landed)
    ui.check('the fallback leaves keyboard focus where the reader had it',
             landed['focused'] == 'transcript', landed)
    ui.check('and restores the visible selection',
             landed['selection'] == picked['text'], landed)
    ui.check('and leaves no scratch element behind',
             landed['scratch'] == 0, landed)

    # A fallback that cannot copy must not strand focus either.
    failed_selection = ui.js("""(() => {
      window.__realExec = document.execCommand;
      document.execCommand = () => { throw new Error('denied'); };
      document.getElementById('transcript').focus();
      const range = document.createRange();
      range.selectNodeContents(document.querySelectorAll('.seg .txt')[1]);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      return getSelection().toString();
    })()""")
    ui.js("document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))")
    time.sleep(.5)
    refused = ui.js("""({
      focused: document.activeElement ? document.activeElement.id : '',
      selection: getSelection().toString(),
      scratch: document.querySelectorAll('textarea').length,
      isError: !document.getElementById('issues').hidden && document.getElementById('issues').innerText.toLowerCase().includes('copy failed'),
    })""")
    ui.check('a failed copy still returns focus and cleans up',
             refused['focused'] == 'transcript' and refused['scratch'] == 0, refused)
    ui.check('a failed copy preserves the passage for native Ctrl+C',
             bool(failed_selection) and refused['selection'] == failed_selection, refused)
    ui.check('a failed copy does not replace the prior real clipboard content',
             ui.js('navigator.clipboard.readText()') == picked['text'])
    ui.check('and a failed copy is reported as an error',
             refused['isError'] is True, refused)
    ui.js("document.execCommand = window.__realExec; navigator.clipboard.writeText = window.__realWrite")


if __name__ == '__main__':
    ui = UI()
    try:
        acknowledgement(ui)
        fallback_focus(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('action-feedback'))
