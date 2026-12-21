"""Live text keeps arriving while the user holds a selection with the mouse.

The workflow: press at the start of a sentence that is still being spoken,
hold while the speaker finishes it, then drag to its end and release. The
selection must start where the user pressed, the words must keep appearing
during the hold, and select-to-copy must put exactly the sentence on the real
clipboard.

Recognition results are explicit fixtures fed through the real store and
renderer; the mouse input, selection and clipboard are real. Run on a private
DISPLAY: python3 probe/live_selection_test.py
"""
import json
import sys
import time

from ux_test import UI

RENDER = "document.getElementById('tsToggle').dispatchEvent(new Event('change'))"
ROW_TEXT = "[...document.querySelectorAll('.seg .txt')].map(e => e.textContent)"
SETTLED = [f'Settled sentence {i}, said earlier in the meeting.' for i in range(10)]


def feed(ui, rows):
    """Replace the fixture store with these (text, isFinal) rows and render."""
    updates = ''.join(f'fixtureStore.update({i}, {json.dumps(t)}, {json.dumps(final)}, {i * 1000});'
                      for i, (t, final) in enumerate(rows))
    ui.js(f'fixtureStore.clear(); {updates} {RENDER}')


def update(ui, index, text, final):
    ui.js(f'fixtureStore.update({index}, {json.dumps(text)}, {json.dumps(final)}, {index * 1000}); {RENDER}')


def point(ui, row, offset=0, end=False):
    """Viewport point of a character in a transcript row (or just before its end)."""
    return ui.js(f"""(() => {{
      const n = document.querySelectorAll('.seg .txt')[{row}].firstChild;
      const at = {'n.length - 1' if end else offset};
      const r = document.createRange(); r.setStart(n, at); r.setEnd(n, at + 1);
      const b = r.getClientRects()[0];
      return {{x: {'b.right - 1' if end else 'b.left + 1'}, y: b.top + b.height / 2}};
    }})()""")


def mouse(ui, kind, p, buttons=1):
    ui.chrome.send('Input.dispatchMouseEvent', session_id=ui.sid, type=kind, x=p['x'], y=p['y'],
                   button='left', buttons=buttons, clickCount=1)


def press(ui, p):
    mouse(ui, 'mousePressed', p)
    mouse(ui, 'mouseMoved', {'x': p['x'] + 4, 'y': p['y']})
    time.sleep(.1)


def release(ui, p):
    mouse(ui, 'mouseMoved', p)
    time.sleep(.1)
    mouse(ui, 'mouseReleased', p, buttons=0)
    time.sleep(.4)  # select-to-copy runs when the gesture settles


def at_live_end(ui):
    return ui.js("(() => { const t = document.getElementById('transcript');"
                 " return t.scrollHeight - t.scrollTop - t.clientHeight < 2; })()")


def clear_selection(ui):
    ui.js('getSelection().removeAllRanges()')
    time.sleep(.15)


def setup(ui):
    ui.fixture(1)
    ui.capture_store()
    # Short enough that the rows arriving during the hold overflow the view, so
    # following them would scroll the line where the press began out of sight.
    ui.size(360, 340)
    ui.chrome.send('Browser.grantPermissions', permissions=['clipboardReadWrite', 'clipboardSanitizedWrite'])
    ui.chrome.send('Target.activateTarget', targetId=ui.tid)
    ui.chrome.send('Emulation.setFocusEmulationEnabled', session_id=ui.sid, enabled=True)


def hold_until_sentence_ends(ui):
    feed(ui, [(t, True) for t in SETTLED] + [('So the next step is', False)])
    ui.js("document.getElementById('transcript').scrollTop = 1e6")
    time.sleep(.2)
    ui.js("navigator.clipboard.writeText('__LIVE_SELECTION_SENTINEL__')")
    press(ui, point(ui, 10))
    update(ui, 10, 'So the next step is to ship', False)
    during = ui.js(f'{ROW_TEXT}[10]')
    ui.check('words keep appearing while the mouse button is held',
             during == 'So the next step is to ship', during)
    update(ui, 10, 'So the next step is to ship the beta on Friday.', True)
    update(ui, 11, 'Then we review the metrics.', True)
    time.sleep(.2)
    shown = ui.js(f'{ROW_TEXT}.length')
    ui.check('the view keeps following the live end during the hold',
             shown == 12 and at_live_end(ui), {'rows': shown, 'at_end': at_live_end(ui)})
    for i in range(12, 17):
        update(ui, i, f'Follow-up line {i} arrives while the button is still held.', True)
    time.sleep(.2)
    start_in_view = ui.js("""(() => {
      const t = document.getElementById('transcript').getBoundingClientRect();
      const r = document.querySelectorAll('.seg')[10].getBoundingClientRect();
      return {rowTop: r.top, viewTop: t.top, rows: document.querySelectorAll('.seg').length};
    })()""")
    ui.check('following stops before the line where the selection starts leaves the view',
             start_in_view['rows'] == 17 and start_in_view['rowTop'] >= start_in_view['viewTop'],
             start_in_view)
    update(ui, 2, 'A much longer correction of an earlier settled sentence, which would reflow it.', True)
    held = ui.js(f'{ROW_TEXT}[2]')
    ui.check('a correction to a line before the selection waits', held == SETTLED[2], held)
    release(ui, point(ui, 10, end=True))
    copied = ui.js('navigator.clipboard.readText()')
    ui.check('select-to-copy writes exactly the finished sentence from where the press began',
             copied == 'So the next step is to ship the beta on Friday.', copied)
    after_release = ui.js(f"""(() => {{
      const t = document.getElementById('transcript'), before = t.scrollTop;
      for (let i = 17; i < 21; i += 1) fixtureStore.update(i, `Speech ${{i}} after the release.`, true, i * 1000);
      {RENDER};
      return {{before, after: t.scrollTop, jump: !document.getElementById('jumpLatestBtn').hidden}};
    }})()""")
    ui.check('after release, new speech does not scroll a selection away',
             after_release['before'] == after_release['after'] and after_release['jump'], after_release)
    clear_selection(ui)
    ui.check('the held correction appears once the selection clears',
             ui.js(f'{ROW_TEXT}[2]').startswith('A much longer correction'))


def correction_before_the_press_point(ui):
    feed(ui, [(t, True) for t in SETTLED[:3]] + [('We will ship it on Monday and then', False)])
    ui.js("navigator.clipboard.writeText('__CORRECTION_SENTINEL__')")
    start = ui.js(f"{ROW_TEXT}[3].indexOf('ship')")
    press(ui, point(ui, 3, start))
    update(ui, 3, "We'll ship it on Monday and then review it.", True)
    release(ui, point(ui, 3, end=True))
    copied = ui.js('navigator.clipboard.readText()')
    ui.check('a correction earlier in the same line does not move the start of the selection',
             copied == 'ship it on Monday and then review it.', copied)
    clear_selection(ui)


def punctuation_keeps_the_selected_words(ui):
    """Chrome's final result adds punctuation its interim results left out."""
    feed(ui, [(t, True) for t in SETTLED[:3]] + [('Ship the beta on Friday', False)])
    ui.js("""(() => {
      const n = document.querySelectorAll('.seg .txt')[3].firstChild;
      const r = document.createRange(); r.setStart(n, n.data.indexOf('beta')); r.setEnd(n, n.length);
      getSelection().removeAllRanges(); getSelection().addRange(r);
    })()""")
    update(ui, 3, 'Ship the beta on Friday.', True)
    selected = ui.js('getSelection().toString()')
    ui.check('punctuation added as a line is finalized keeps the selected words selected',
             selected == 'beta on Friday', selected)
    clear_selection(ui)


def backward_drag_is_not_scrolled(ui):
    feed(ui, [(t, True) for t in SETTLED])
    ui.js("document.getElementById('transcript').scrollTop = 1e6")
    time.sleep(.2)
    press(ui, point(ui, 9, end=True))
    mouse(ui, 'mouseMoved', point(ui, 8))
    time.sleep(.1)
    before = ui.js("document.getElementById('transcript').scrollTop")
    for i in range(10, 14):
        update(ui, i, f'New speech {i} while the user selects backwards.', True)
    after = ui.js("document.getElementById('transcript').scrollTop")
    shown = ui.js(f'{ROW_TEXT}.length')
    ui.check('selecting backwards is not scrolled out from under the pointer',
             before == after and shown == 14, {'before': before, 'after': after, 'rows': shown})
    release(ui, point(ui, 8))
    clear_selection(ui)


if __name__ == '__main__':
    ui = UI()
    try:
        setup(ui)
        hold_until_sentence_ends(ui)
        correction_before_the_press_point(ui)
        punctuation_keeps_the_selected_words(ui)
        backward_drag_is_not_scrolled(ui)
        ui.shot('live-selection')
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('live-selection'))
