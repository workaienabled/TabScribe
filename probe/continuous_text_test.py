"""Uniform transcript color, original line breaks, and live-selection checks.

Recognition events are explicit fixtures; the renderer, browser selection,
clipboard, and download are real. Run on a private DISPLAY.
"""
import json
import sys
import tempfile
import time

from ux_test import UI


RENDER = "document.getElementById('tsToggle').dispatchEvent(new Event('change'))"


def continuous(ui):
    ui.fixture(1)
    ui.capture_store()
    ui.js(f"fixtureStore.clear(); fixtureStore.update(0, 'First sentence.', true, 0); fixtureStore.update(1, 'Live words.', false, 1000); {RENDER}")
    ui.size(360, 620)
    for theme in ('dark', 'light'):
        ui.js(f"document.getElementById('themeSel').value='{theme}'; document.getElementById('themeSel').dispatchEvent(new Event('change'))")
        colors = ui.js("[...document.querySelectorAll('.seg .txt')].map(e => getComputedStyle(e).color)")
        expected = 'rgb(255, 255, 255)' if theme == 'dark' else 'rgb(31, 31, 31)'
        ui.check(f'{theme}: incoming and final text use the same readable color',
                 colors == [expected, expected], colors)
    position = ui.js("""(() => {
      const [a,b] = document.querySelectorAll('.seg .txt');
      window.liveNode = b.firstChild;
      const r = document.createRange(); r.selectNodeContents(a);
      const x = r.getBoundingClientRect(); r.selectNodeContents(b);
      const y = r.getBoundingClientRect();
      return {firstY:x.y, nextY:y.y, firstRight:x.right, nextX:y.x};
    })()""")
    ui.check('new speech retains a separate line with the original paragraph spacing',
             position['nextY'] > position['firstY'] + 21.75 and position['nextX'] == 16, position)
    ui.js(f"fixtureStore.update(1, 'Live words.', true, 1000); {RENDER}")
    settled = ui.js("""(() => {
      const n = document.querySelectorAll('.seg .txt')[1].firstChild;
      const r = document.createRange(); r.selectNodeContents(n);
      const b = r.getBoundingClientRect();
      return {sameNode:n===liveNode,x:b.x,y:b.y};
    })()""")
    ui.check('finalization keeps the same text node and screen position',
             settled == {'sameNode': True, 'x': position['nextX'], 'y': position['nextY']}, settled)
    ui.chrome.send('Browser.grantPermissions', permissions=['clipboardReadWrite', 'clipboardSanitizedWrite'])
    ui.chrome.send('Target.activateTarget', targetId=ui.tid)
    ui.chrome.send('Emulation.setFocusEmulationEnabled', session_id=ui.sid, enabled=True)
    ui.js("navigator.clipboard.writeText('__CONTINUOUS_SENTINEL__')")
    selected = ui.js("""(() => {
      const [a,b] = document.querySelectorAll('.seg .txt');
      const r = document.createRange(); r.setStart(a.firstChild,0); r.setEnd(b.firstChild,b.firstChild.length);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
      return getSelection().toString();
    })()""")
    time.sleep(.3)
    copied = ui.js('navigator.clipboard.readText()')
    ui.check('a passage spanning recognition segments retains its line break when copied',
             selected == copied == 'First sentence.\nLive words.', {'selection':selected,'clipboard':copied})
    ui.js("getSelection().removeAllRanges(); document.getElementById('themeSel').value='dark'; document.getElementById('themeSel').dispatchEvent(new Event('change'))")
    ui.shot('continuous-text-dark')


def punctuation_and_lines(ui):
    text = 'First sentence. Yes, really!\nNext line: “keep this”; don\'t change it?'
    ui.js(f"fixtureStore.clear(); fixtureStore.update(0, {json.dumps(text)}, true, 0); {RENDER}")
    rendered = ui.js("document.querySelector('.seg .txt').innerText")
    ui.check('punctuated multiline speech renders verbatim', rendered == text, rendered)
    line_positions = ui.js("""(() => {
      const n = document.querySelector('.seg .txt').firstChild;
      const r = document.createRange(); r.setStart(n,0); r.setEnd(n,1);
      const first = r.getBoundingClientRect();
      const start = n.data.indexOf('Next line'); r.setStart(n,start); r.setEnd(n,start+1);
      const next = r.getBoundingClientRect();
      return {firstX:first.x, firstY:first.y, nextX:next.x, nextY:next.y};
    })()""")
    ui.check('an embedded newline starts a new visible line',
             line_positions['nextX'] == line_positions['firstX']
             and line_positions['nextY'] > line_positions['firstY'], line_positions)
    ui.js("navigator.clipboard.writeText('__PUNCTUATION_SENTINEL__')")
    ui.js("""(() => {
      const r = document.createRange(); r.selectNodeContents(document.querySelector('.seg .txt'));
      getSelection().removeAllRanges(); getSelection().addRange(r);
      document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
    })()""")
    time.sleep(.3)
    selected_copy = ui.js('navigator.clipboard.readText()')
    ui.check('selected copy preserves punctuation and the embedded newline', selected_copy == text, selected_copy)
    ui.js('getSelection().removeAllRanges()')
    time.sleep(.1)
    selected_all = ui.select_transcript()
    full_copy = ui.native_copy()
    ui.check('native Ctrl+C preserves every punctuation mark and embedded newline',
             selected_all == full_copy == text, full_copy)
    # Whole-transcript export retains its existing flowed format without timestamps.
    expected = text.replace('\n', ' ')
    with tempfile.TemporaryDirectory(prefix='tabscribe-punctuation-download-') as directory:
        downloaded = ui.download_and_read(directory)
        ui.check('download preserves every punctuation mark', downloaded == expected, downloaded)
        ui.undo_clear()
    ui.shot('punctuation-and-lines-dark')


def stable_selection(ui):
    ui.js(f"fixtureStore.clear(); fixtureStore.update(0, 'Short prefix.', false, 0); fixtureStore.update(1, 'Select this live passage.', false, 1000); {RENDER}")
    before = ui.js("""(() => {
      const n = document.querySelectorAll('.seg .txt')[1].firstChild;
      const r = document.createRange(); r.setStart(n,0); r.setEnd(n,11);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      const b = r.getBoundingClientRect();
      window.selectedNode = n;
      return {text:getSelection().toString(),x:b.x,y:b.y,scroll:document.getElementById('transcript').scrollTop};
    })()""")
    ui.js(f"fixtureStore.update(0, 'A much longer corrected prefix that would reflow the selected passage onto another line.', true, 0); fixtureStore.update(1, 'Select this corrected live passage.', true, 1000); fixtureStore.update(2, 'New speech can still arrive.', true, 2000); {RENDER}")
    after = ui.js("""(() => {
      const r = getSelection().getRangeAt(0), b = r.getBoundingClientRect();
      return {text:getSelection().toString(),x:b.x,y:b.y,scroll:document.getElementById('transcript').scrollTop};
    })()""")
    ui.check('corrections before and inside a selection do not move its words', before == after, {'before':before,'after':after})
    ui.check('appending after a selection keeps its node and shows new speech', ui.js("selectedNode === document.querySelectorAll('.seg .txt')[1].firstChild && document.querySelectorAll('.seg .txt')[2].textContent === 'New speech can still arrive.'"))
    ui.js('getSelection().removeAllRanges()')
    time.sleep(.15)
    ui.check('held corrections appear when selection clears', ui.js("document.querySelectorAll('.seg .txt')[0].textContent.startsWith('A much longer') && document.querySelectorAll('.seg .txt')[1].textContent === 'Select this corrected live passage.'"))

    # A pointer press precedes a non-collapsed selection. Speech keeps arriving
    # in that gap, so a drag that starts later can reach the newest words.
    ui.js(f"fixtureStore.clear(); fixtureStore.update(0, 'Drag from here before the next update.', false, 0); {RENDER}")
    # The reader is at the live end (an earlier Undo in this run left it at the top).
    ui.js("(() => { const t = document.getElementById('transcript'); t.scrollTop = t.scrollHeight;"
          " t.dispatchEvent(new Event('scroll')); })()")
    point = ui.js("""(() => {
      const r = document.querySelector('.seg .txt').getBoundingClientRect();
      return {x:r.x+2,y:r.y+r.height/2};
    })()""")
    ui.chrome.send('Input.dispatchMouseEvent', session_id=ui.sid, type='mousePressed',
                   button='left', clickCount=1, **point)
    ui.check('native pointer press begins with a collapsed selection', ui.js('getSelection().isCollapsed'))
    ui.js(f"fixtureStore.update(0, 'Drag from here before the next update arrives.', true, 0); fixtureStore.update(1, 'Incoming speech. '.repeat(150), true, 1000); {RENDER}")
    pressed = ui.js("""(() => {
      const t = document.getElementById('transcript').getBoundingClientRect();
      const first = document.querySelector('.seg').getBoundingClientRect();
      return {first: document.querySelector('.seg .txt').textContent, rows: document.querySelectorAll('.seg').length,
              pressLineVisible: first.top >= t.top && first.top < t.bottom};
    })()""")
    ui.check('a pointer press does not pause speech, and keeps the pressed line in view',
             pressed == {'first': 'Drag from here before the next update arrives.', 'rows': 2, 'pressLineVisible': True}, pressed)
    ui.chrome.send('Input.dispatchMouseEvent', session_id=ui.sid, type='mouseReleased',
                   button='left', clickCount=1, **point)
    time.sleep(.15)
    ui.check('releasing a click without selection leaves the latest speech in place', ui.js("document.querySelectorAll('.seg').length === 2 && document.querySelector('.seg .txt').textContent.endsWith('arrives.')"))


def back_to_live_applies_held(ui):
    """Back to live applies corrections held for a selection before it jumps."""
    ui.size(360, 420)
    rows = ''.join(f"fixtureStore.update({i}, 'Settled sentence number {i} keeps the transcript long enough to scroll.', true, {i * 1000});" for i in range(14))
    ui.js(f"fixtureStore.clear(); {rows} fixtureStore.update(14, 'Select this last line now.', false, 14000); {RENDER}")
    ui.js("document.getElementById('autoscroll').checked=false; document.getElementById('autoscroll').dispatchEvent(new Event('change'))")
    # Select near the live end, then scroll up to read history; the selection stays.
    ui.js("""(() => {
      const t = document.getElementById('transcript'); t.scrollTop = t.scrollHeight;
      const rows = document.querySelectorAll('.seg .txt'), node = rows[rows.length - 1].firstChild;
      const r = document.createRange(); r.setStart(node, 0); r.setEnd(node, 11);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      t.scrollTop = 0;
    })()""")
    time.sleep(.2)
    # The line before the selection grows; that correction waits for the selection.
    corrected = ('Settled sentence number 13, corrected with many more words. ' * 4).strip()
    ui.js(f"fixtureStore.update(13, {json.dumps(corrected)}, true, 13000); fixtureStore.update(15, 'Brand new speech after the selection.', true, 15000); {RENDER}")
    held = ui.js("({selected: getSelection().toString(), row: document.querySelectorAll('.seg .txt')[13].textContent, jump: !document.getElementById('jumpLatestBtn').hidden})")
    ui.check('a correction before the selected line is held while Back to live is offered',
             held == {'selected': 'Select this',
                      'row': 'Settled sentence number 13 keeps the transcript long enough to scroll.',
                      'jump': True}, held)
    ui.chrome.send('Browser.grantPermissions', permissions=['clipboardReadWrite', 'clipboardSanitizedWrite'])
    ui.js("navigator.clipboard.writeText('__BACK_TO_LIVE_SENTINEL__')")
    ui.js("document.getElementById('jumpLatestBtn').click()")
    time.sleep(.2)
    live = ui.js("""(() => {
      const t = document.getElementById('transcript'), rows = [...document.querySelectorAll('.seg .txt')];
      return {atEnd: t.scrollHeight - t.scrollTop - t.clientHeight < 2, corrected: rows[13].textContent,
        last: rows.at(-1).textContent, selection: getSelection().toString(),
        autoscroll: document.getElementById('autoscroll').checked};
    })()""")
    ui.check('Back to live applies held corrections and reaches the real end with Auto-scroll off',
             live['atEnd'] and live['corrected'] == corrected
             and live['last'] == 'Brand new speech after the selection.' and live['selection'] == '', live)
    ui.check('Back to live keeps the Auto-scroll preference and the clipboard',
             live['autoscroll'] is False
             and ui.js('navigator.clipboard.readText()') == '__BACK_TO_LIVE_SENTINEL__', live)
    ui.js("document.getElementById('autoscroll').checked=true; document.getElementById('autoscroll').dispatchEvent(new Event('change'))")


if __name__ == '__main__':
    ui = UI()
    try:
        continuous(ui)
        punctuation_and_lines(ui)
        stable_selection(ui)
        back_to_live_applies_held(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('continuous-text'))
