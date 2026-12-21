"""Robustness checks for the merge review, in real isolated Chrome.

These exercise error and hand-off paths that the feature tests do not: selection
copy stays silent with its toast off, explicit downloads still acknowledge, a
failed download must say so, the pop-out control must not contradict its
accessible name, and a second pop-out click must focus the existing window
rather than attempting a second capture of an already-captured tab.

Transcript text is an explicit UI fixture, not speech evidence.
Run with DISPLAY pointing at a private Xvfb: python3 probe/robustness_test.py
"""
import sys
import tempfile
import time
import argparse

from ux_test import UI


def click(ui, element):
    rect = ui.js(f"(() => {{ const r=document.getElementById('{element}').getBoundingClientRect(); return {{x:r.x+r.width/2,y:r.y+r.height/2}}; }})()")
    for kind in ['mousePressed', 'mouseReleased']:
        ui.chrome.send('Input.dispatchMouseEvent', session_id=ui.sid, type=kind,
                       button='left', clickCount=1, **rect)


def robustness(ui):
    ui.size(380, 700)
    ui.fixture(3)
    ui.capture_store()
    ui.chrome.send('Browser.grantPermissions', permissions=['clipboardReadWrite', 'clipboardSanitizedWrite'])
    ui.chrome.send('Target.activateTarget', targetId=ui.tid)
    ui.chrome.send('Emulation.setFocusEmulationEnabled', session_id=ui.sid, enabled=True)

    # Selection copy remains functional and quiet with the toast silenced.
    ui.js("""(() => {
      const t = document.getElementById('copyToast');
      t.checked = false; t.dispatchEvent(new Event('change'));
      document.getElementById('status').textContent = '';
    })()""")
    time.sleep(.2)
    ui.js("navigator.clipboard.writeText('__NOT_COPIED__')")
    announced_before = ui.js("document.getElementById('actionLog').textContent")
    selected = ui.select_transcript()
    ui.js("document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))")
    time.sleep(.4)

    copied = ui.js("navigator.clipboard.readText()")
    # The acknowledgement deliberately does NOT go to the status line: that line
    # belongs to recognition, and a copy used to erase "Listening" and any
    # recognition error with it. See action_feedback_test.py.
    ack = ui.js("""({
      announced: (document.getElementById('actionLog') || {}).textContent || '',
      markedControls: document.querySelectorAll('button.did').length,
      toastShown: document.getElementById('toast').classList.contains('show'),
      status: document.getElementById('status').textContent,
    })""")
    ui.check('selection copy with the toast off makes no visual or spoken announcement',
             ack['announced'] == announced_before and ack['markedControls'] == 0
             and not ack['toastShown'] and ack['status'] == '', ack)
    ui.check('selection copy with the toast off still copies the exact transcript',
             bool(selected) and copied == selected, copied)

    ui.js("document.getElementById('status').textContent = ''")
    expected = ui.js('fixtureStore.toText()')
    with tempfile.TemporaryDirectory(prefix='tabscribe-robustness-dl-') as directory:
        written = ui.download_and_read(directory)
    ui.check('Download writes the complete transcript to disk',
             bool(expected) and written == expected, written)
    downloaded = ui.js("""({
      announced: (document.getElementById('actionLog') || {}).textContent || '',
      done: document.getElementById('downloadBtn').classList.contains('did'),
    })""")
    ui.check('Download acknowledges its request independently of the optional toast',
             'download' in downloaded['announced'].lower() and downloaded['done'],
             downloaded)

    # Download cleared what it saved. Restore it, or the failure injected below
    # would hit the empty-transcript path and prove nothing about a broken save.
    ui.undo_clear()

    # --- a failed download must not be silent --------------------------------
    ui.js("""(() => {
      window.__realCreate = URL.createObjectURL;
      URL.createObjectURL = () => { throw new Error('disk is full'); };
      document.getElementById('status').textContent = '';
    })()""")
    click(ui, 'downloadBtn')
    time.sleep(.4)
    failed = ui.js("""({
      text: document.getElementById('issues').innerText,
      isError: !document.getElementById('issues').hidden,
    })""")
    ui.check('a failed Download reports the failure instead of doing nothing',
             bool(failed['text'].strip()) and failed['isError'], failed)
    ui.js("URL.createObjectURL = window.__realCreate")

    # --- the quiet toast must not sit on top of the recovery bar -------------
    ui.js("""(() => {
      const t = document.getElementById('copyToast');
      t.checked = true; t.dispatchEvent(new Event('change'));
      document.getElementById('undoBar').hidden = false;
      const toast = document.getElementById('toast');
      toast.hidden = false; toast.classList.add('show');
    })()""")
    time.sleep(.2)
    overlap = ui.js("""(() => {
      const a = document.getElementById('toast').getBoundingClientRect();
      const b = document.getElementById('undoBar').getBoundingClientRect();
      return {overlaps: !(a.bottom <= b.top || a.top >= b.bottom), toast: a.bottom, undo: b.top};
    })()""")
    ui.check('the Copied toast never covers the Undo bar', not overlap['overlaps'], overlap)
    ui.js("""(() => {
      document.getElementById('undoBar').hidden = true;
      const toast = document.getElementById('toast');
      toast.classList.remove('show'); toast.hidden = true;
    })()""")

    # --- pop-out hand-off: accessible name, and focus instead of re-capture ---
    click(ui, 'popoutBtn')
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('recordBtn').disabled === true", timeout=15)
    handed = ui.js("""(() => {
      const b = document.getElementById('popoutBtn');
      return {label: b.getAttribute('aria-label'),
              aria: b.getAttribute('aria-label'),
              status: document.getElementById('status').textContent};
    })()""")
    ui.check('the pop-out accessible name matches its visible label after hand-off',
             handed['label'] == handed['aria'], handed)

    ui.js("document.getElementById('status').textContent = ''")
    click(ui, 'popoutBtn')
    time.sleep(1.2)
    again = ui.js("""(() => ({
      status: document.getElementById('status').textContent,
      isError: document.getElementById('status').classList.contains('error'),
      startDisabled: document.getElementById('recordBtn').disabled,
      label: document.getElementById('popoutBtn').getAttribute('aria-label'),
      popoutDisabled: document.getElementById('popoutBtn').disabled,
    }))()""")
    # Re-arming is impossible while the window holds the tab, so a second click
    # must focus that window rather than fail trying to capture the tab twice.
    ui.check('a second pop-out click does not report a capture error',
             not again['isError'] and 'active stream' not in again['status'].lower(), again)
    ui.check('a second pop-out click leaves the hand-off state intact',
             again['startDisabled'] and 'front' in (again['label'] or '').lower()
             and not again['popoutDisabled'], again)


def review(ui):
    """Findings from the independent merge review, each reproduced first."""
    ui.size(380, 700)

    # A pending Undo must not survive the hand-off. The window now owns the
    # transcript; a dead panel resurrecting a divergent copy would let the user
    # download text the live view no longer has.
    ui.fixture(3)
    ui.capture_store()
    ui.js("""(() => {
      document.getElementById('prefsBtn').click();
      document.getElementById('clearBtn').click();
      const bar = document.getElementById('confirmBar');
      if (bar && !bar.hidden) document.getElementById('confirmDeleteBtn').click();
    })()""")
    time.sleep(.3)
    ui.check('Clear offers Undo before the hand-off',
             ui.js("!document.getElementById('undoBar').hidden"))
    click(ui, 'popoutBtn')
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('status').textContent.includes('Moved to')", timeout=20)
    ui.check('handing the tab over drops the pending Undo',
             ui.js("document.getElementById('undoBar').hidden"))

    # Earlier versions stored whether Preferences was open. Settings is a view of
    # its own now, and the panel opens on the transcript whatever was stored.
    ui.js("chrome.storage.local.set({prefs: {prefsOpen: true}})")
    ui.chrome.send('Page.reload', session_id=ui.sid)
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('status').textContent.length > 0")
    opened = ui.js("({settings: !document.getElementById('prefsPanel').hidden, transcript: !document.getElementById('transcriptView').hidden})")
    ui.check('a stored open-Preferences flag from an earlier version does not open Settings',
             opened == {'settings': False, 'transcript': True}, opened)

    # Optional panels must never push the core Download control off-screen.
    # Settings replaces the transcript view, so the model notice is the optional
    # panel that can share it.
    ui.size(320, 380)
    ui.js("""(() => {
      document.getElementById('transcriptTab').click();
      document.getElementById('modelPanel').hidden = false;
    })()""")
    time.sleep(.3)
    fits = ui.js("""(() => {
      const d = document.getElementById('downloadBtn').getBoundingClientRect();
      const t = document.getElementById('transcript').getBoundingClientRect();
      return {downloadBottom: d.bottom, downloadTop: d.top,
              viewport: innerHeight, transcript: t.height};
    })()""")
    ui.check('Download stays on screen with the model notice open in a short window',
             fits['downloadBottom'] <= fits['viewport'] + 1 and fits['downloadTop'] >= 0,
             fits)

    # Failure messages must name controls that exist.
    labels = ui.js("""(() => {
      const rows = [...document.querySelectorAll('.controls')];
      return {rows: rows.length,
              save: rows.some(row => /\\bSave\\b/.test(row.innerText + ' ' +
                [...row.querySelectorAll('[aria-label]')]
                  .map(e => e.getAttribute('aria-label')).join(' '))),
              download: document.getElementById('downloadBtn').getAttribute('aria-label')};
    })()""")
    ui.check('no control is named Save', labels['rows'] == 2 and not labels['save'], labels)

    # The only irreversible control in the undo bar must say what it does.
    ui.check('Discard recovery copy is named for its effect',
             ui.js("document.getElementById('undoDismiss').getAttribute('aria-label') === 'Discard recovery copy'"),
             ui.js("document.getElementById('undoDismiss').getAttribute('aria-label')"))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('stage', nargs='?', default='robustness',
                        choices=['robustness', 'review'])
    args = parser.parse_args()
    ui = UI()
    try:
        globals()[args.stage](ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish(args.stage))
