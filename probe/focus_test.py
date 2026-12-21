"""Focused product flow in real isolated Chrome: select/copy, full download.

The transcript is an explicit UI fixture, not speech-recognition evidence. Audio
is exercised separately by e2e_full.py. Downloads are read from a fresh directory;
clipboard writes must replace a sentinel.
"""
import re
import tempfile
import time
from pathlib import Path
import sys
from ux_test import UI, ROOT


def click(ui, element):
    # Native pointer activation, not element.click(): preserves the real user
    # gesture and exercises any selection/focus changes caused by clicking.
    rect = ui.js(f"(() => {{ const r=document.getElementById('{element}').getBoundingClientRect(); return {{x:r.x+r.width/2,y:r.y+r.height/2}}; }})()")
    for kind in ['mousePressed', 'mouseReleased']:
        ui.chrome.send('Input.dispatchMouseEvent', session_id=ui.sid, type=kind,
                       button='left', clickCount=1, **rect)


def focus(ui):
    ui.size(360)
    empty = ui.js("document.getElementById('emptyHint').innerText.toLowerCase()")
    ui.check('empty state explains selection copy, full download, clearing, and Undo',
             all(word in empty for word in ['select','copy','full transcript','download','clear','undo']), empty)
    ui.check('no app Find UI or extra transcript toolbar', ui.js("!document.getElementById('findBtn') && !document.getElementById('findPanel') && !document.querySelector('.transcript-tools')"))
    ui.check('search module removed rather than hidden', not (ROOT/'extension/transcript-search.js').exists())
    ui.check('browser Find shortcut is not intercepted', ui.js("(() => { const e=new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true,cancelable:true}); document.dispatchEvent(e); return !e.defaultPrevented; })()"))
    ui.check('the footer holds status only, no duplicate actions', ui.js("document.querySelectorAll('.footer button').length === 0"))
    ui.check('Download sits in the transcript bar without a Copy button', ui.js("(() => { const r=document.querySelector('.view-bar'); return !document.getElementById('copyBtn') && document.getElementById('downloadBtn').closest('.view-bar') === r; })()"))
    ui.check('Delete is in the transcript bar, away from Clear screen', ui.js("(() => { const row=document.querySelector('.view-bar'), del=document.getElementById('clearBtn'), clr=document.getElementById('clearScreenBtn'); const items=[...row.querySelector('.bar-actions').children]; return row.contains(del) && Math.abs(items.indexOf(del)-items.indexOf(clr)) > 1; })()"))
    ui.check('download names both saving and clearing', ui.js("document.getElementById('downloadBtn').getAttribute('aria-label') === 'Download and clear transcript'"))
    ui.check('no title bar or footer bar', ui.js("!document.querySelector('header.bar') && !document.querySelector('footer.footer')"))
    ui.fixture(3)
    ui.capture_store()
    # The fixture restores a stopped store. Enable the control only to exercise
    # the real Stop handler's output wording; this is not an audio-capture test.
    ui.js("document.getElementById('recordBtn').setAttribute('aria-pressed','true')")
    click(ui, 'recordBtn')
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('status').textContent.startsWith('Stopped.')")
    stopped = ui.js("document.getElementById('status').textContent")
    ui.check('Stop explains selection copying and Download without a Copy button',
             'select text to copy' in stopped and 'Download' in stopped
             and 'use Copy' not in stopped, stopped)
    ui.chrome.send('Browser.grantPermissions', permissions=['clipboardReadWrite','clipboardSanitizedWrite'])
    ui.chrome.send('Target.activateTarget', targetId=ui.tid)
    ui.chrome.send('Emulation.setFocusEmulationEnabled', session_id=ui.sid, enabled=True)
    ui.js("navigator.clipboard.writeText('__NOT_COPIED__')")
    selected = ui.js("""(() => {
      document.getElementById('transcript').focus({preventScroll: true});
      const node=document.querySelector('.seg .txt').firstChild;
      const start=node.data.indexOf('We discussed');
      const r=document.createRange(); r.setStart(node,start); r.setEnd(node,start+'We discussed the roadmap'.length);
      const s=getSelection(); s.removeAllRanges(); s.addRange(r);
      document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
      return s.toString();
    })()""")
    time.sleep(.25)
    copied = ui.js('navigator.clipboard.readText()')
    ui.check('select-to-copy puts the exact passage on the real clipboard', bool(selected) and copied==selected, {'selected':selected,'clipboard':copied})
    ui.check('selection remains available after auto-copy', ui.js('getSelection().toString()') == selected)
    ui.js("document.getElementById('copyToast').checked=false; document.getElementById('copyToast').dispatchEvent(new Event('change')); document.getElementById('selectToCopy').checked=false; document.getElementById('selectToCopy').dispatchEvent(new Event('change')); window.statusBeforeCopy=document.getElementById('status').textContent; window.announcementBeforeCopy=document.getElementById('actionLog').textContent")
    time.sleep(1.2)
    copied = ui.native_copy()
    ui.check('native Ctrl+C copies the exact passage even with select-to-copy disabled',
             copied == selected, {'selected': selected, 'clipboard': copied})
    ui.check('native Ctrl+C preserves selection and focus', ui.js("document.activeElement.id === 'transcript' && getSelection().toString()") == selected)
    ui.check('native copy stays silent and leaves recognition status alone', ui.js("!document.getElementById('toast').classList.contains('show') && document.getElementById('actionLog').textContent === announcementBeforeCopy && document.getElementById('status').textContent === statusBeforeCopy"))
    ui.js("document.getElementById('selectToCopy').checked=true; document.getElementById('selectToCopy').dispatchEvent(new Event('change'))")
    whole = ui.js('fixtureStore.toText()')
    with tempfile.TemporaryDirectory(prefix='tabscribe-download-test-') as directory:
        for timestamps in [False, True]:
            # The filename has one-second precision. Separate destinations avoid
            # mistaking an overwritten same-name file for a missing download.
            destination = Path(directory) / str(timestamps)
            destination.mkdir()
            ui.chrome.send('Browser.setDownloadBehavior', behavior='allow', downloadPath=str(destination))
            ui.js(f"document.getElementById('tsToggle').checked={str(timestamps).lower()}; document.getElementById('tsToggle').dispatchEvent(new Event('change'))")
            # Refresh selection after the explicit formatting change; Download
            # must ignore it and save the whole store, including the final segment.
            ui.js("(() => { const n=document.querySelector('.seg .txt').firstChild; const r=document.createRange();r.setStart(n,0);r.setEnd(n,9);getSelection().removeAllRanges();getSelection().addRange(r); })()")
            expected = ui.js(f'fixtureStore.toText({{timestamps:{str(timestamps).lower()}}})')
            click(ui, 'downloadBtn')
            deadline = time.monotonic()+12
            saved = set()
            while time.monotonic()<deadline:
                saved = set(destination.glob('*.txt'))
                if saved and not list(destination.glob('*.crdownload')):
                    break
                time.sleep(.1)
            text = next(iter(saved)).read_text() if len(saved)==1 else ''
            ui.check(f'Download saves the whole transcript with timestamps={timestamps}',
                     bool(text) and text==expected and 'Segment 3.' in text,
                     {'files':len(saved),'characters':len(text)})
            name = next(iter(saved)).name if len(saved)==1 else ''
            ui.check(f'the file is named by local date and time (timestamps={timestamps})',
                     re.fullmatch(r'transcript-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.txt', name) is not None, name)
            receipt = ui.js("document.getElementById('undoLabel').textContent")
            ui.check(f'the Undo bar names the requested file and says it was cleared, not saved (timestamps={timestamps})',
                     receipt.startswith(f'Download requested: {name}. ') and 'cleared' in receipt
                     and 'Downloaded' not in receipt, receipt)
            if not timestamps:
                for width in (280, 320, 360, 640):
                    ui.size(width, 620)
                    fit = ui.js("""(() => {
                      const label = document.getElementById('undoLabel');
                      const buttons = ['undoClearBtn','undoDismiss'].map(id => document.getElementById(id).getBoundingClientRect());
                      return {inside: buttons.every(r => r.width > 0 && r.left >= 0 && r.right <= innerWidth),
                        overflow: document.documentElement.scrollWidth > innerWidth,
                        clipped: label.scrollWidth > label.clientWidth + 1};
                    })()""")
                    ui.check(f'the Undo receipt wraps with Undo and dismiss visible at {width}px',
                             fit['inside'] and not fit['overflow'] and not fit['clipped'], fit)
                ui.size(360)
            # Each download clears the transcript it saved. Take it back so the
            # next pass writes the same text in the other timestamp format.
            ui.undo_clear()
            ui.check(f'Undo restores the transcript after the timestamps={timestamps} download',
                     ui.js("document.querySelectorAll('.seg').length") == 3)
    ui.js("getSelection().removeAllRanges();document.getElementById('tsToggle').checked=false;document.getElementById('tsToggle').dispatchEvent(new Event('change'));document.getElementById('copyToast').checked=true;document.getElementById('copyToast').dispatchEvent(new Event('change'))")
    time.sleep(.2)
    selected_all = ui.select_transcript()
    copied_all = ui.native_copy()
    ui.check('selecting all speech and native Ctrl+C copy every segment in order',
             bool(selected_all) and copied_all == selected_all
             and ' '.join(copied_all.split()) == whole,
             {'selected': selected_all, 'clipboard': copied_all})
    ui.js("navigator.clipboard.writeText('__WHOLE_SENTINEL__')")
    ui.js("document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))")
    time.sleep(.2)
    ui.check('select-to-copy can copy all speech without a toolbar action',
             ui.js('navigator.clipboard.readText()') == selected_all)
    ui.check('selection copy uses the optional short Copied toast', ui.js("document.getElementById('toast').classList.contains('show') && document.getElementById('toast').textContent==='Copied'"))
    for width in [280,320,360,640]:
        ui.size(width,620)
        ui.check(f'capture and transcript actions stay on screen at {width}px', ui.js("(() => {const rows=[...document.querySelectorAll('.controls')].map(row=>[...row.querySelectorAll('button')].map(e=>e.getBoundingClientRect()));return rows.length===2 && rows.every(buttons=>buttons.every(r=>r.x>=0 && r.right<=innerWidth) && Math.max(...buttons.map(r=>r.top))<Math.min(...buttons.map(r=>r.bottom))) && document.documentElement.scrollWidth<=innerWidth;})()"))
    ui.fixture(80)
    ui.size(360, 420)
    ui.js("document.getElementById('transcript').scrollTop=0")
    time.sleep(.2)
    ui.check('Back to live is contextual and never overlaps transcript text', ui.js("(() => {const b=document.getElementById('jumpLatestBtn'),r=b.getBoundingClientRect(),t=document.getElementById('transcript').getBoundingClientRect();return !b.hidden && b.textContent.includes('Back to live') && r.top>=t.bottom;})()"))
    click(ui,'prefsBtn')
    ui.js("document.getElementById('clearBtn').scrollIntoView({block:'nearest'})")
    # Delete asks first when nothing has been downloaded; this check is about
    # what happens AFTER the delete, so answer the question.
    ui.delete_transcript()
    ui.check('Clear closes Preferences so the recovery action is visible', ui.js("document.getElementById('prefsPanel').hidden && !document.getElementById('undoBar').hidden"))


if __name__=='__main__':
    ui=UI()
    try:
        focus(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('focus'))
