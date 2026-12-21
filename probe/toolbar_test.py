"""The minimal toolbar groups capture controls before transcript actions.

Copy has no toolbar control: selection and native Ctrl+C provide that action.
Clear screen, and Download and Delete on each History entry, remain named
icon-only controls; clearing the view must not remove speech from the
downloaded file. Record and microphone state transitions are checked through
the real controls.

Run with DISPLAY pointing at a private Xvfb.
"""
from html.parser import HTMLParser
from pathlib import Path
import sys
import time

from ux_test import HISTORY_FIRST, UI


def assert_copy_button_removed():
    """The Copy control must be removed from markup, not merely hidden."""
    class ControlsParser(HTMLParser):
        def handle_starttag(self, tag, attrs):
            assert dict(attrs).get('id') != 'copyBtn', 'copyBtn must be removed, not hidden'

    markup = Path(__file__).resolve().parents[1] / 'extension' / 'sidepanel.html'
    ControlsParser().feed(markup.read_text())
    controller = markup.with_name('sidepanel.js').read_text()
    for obsolete in ('use Copy', 'Copy or Download', 'Download or Copy'):
        assert obsolete not in controller, f'guidance still names the removed Copy button: {obsolete}'


def record_toggle(ui):
    """One control, two states. The old pair is gone, not merely hidden."""
    gone = ui.js("""({
      start: !!document.getElementById('startBtn'),
      stop: !!document.getElementById('stopBtn'),
      record: !!document.getElementById('recordBtn'),
    })""")
    ui.check('Start and Stop are replaced by a single Record control',
             gone['record'] and not gone['start'] and not gone['stop'], gone)

    idle = ui.js("""(() => {
      const b = document.getElementById('recordBtn');
      if (!b) return {missing: true};
      return {pressed: b.getAttribute('aria-pressed'),
              label: (b.getAttribute('aria-label') || '').toLowerCase(),
              disabled: b.disabled};
    })()""")
    ui.check('idle Record is not pressed and offers to start',
             idle.get('pressed') == 'false' and 'start' in idle.get('label', ''), idle)
    if idle.get('missing'):
        # Nothing below can mean anything without the control; report the rest as
        # failures rather than crashing on the first null.
        for name in ('pressing Record switches the same control to stop',
                     'pressing it again returns it to the start state'):
            ui.check(name, False, 'recordBtn missing')
        return

    # Drive the real control and read the real result. Arming capture is what
    # lets the click reach the recording path at all; without it this would
    # assert nothing.
    ui.arm_capture()
    live = ui.js("""(async () => {
      document.getElementById('recordBtn').click();
      await new Promise((r) => setTimeout(r, 800));
      const b = document.getElementById('recordBtn');
      return {pressed: b.getAttribute('aria-pressed'),
              label: (b.getAttribute('aria-label') || '').toLowerCase(),
              state: document.getElementById('dot').dataset.state};
    })()""")
    ui.check('pressing Record switches the same control to stop',
             live['pressed'] == 'true' and 'stop' in live['label'], live)

    back = ui.js("""(async () => {
      document.getElementById('recordBtn').click();
      await new Promise((r) => setTimeout(r, 800));
      const b = document.getElementById('recordBtn');
      return {pressed: b.getAttribute('aria-pressed'),
              label: (b.getAttribute('aria-label') || '').toLowerCase()};
    })()""")
    ui.check('pressing it again returns it to the start state',
             back['pressed'] == 'false' and 'start' in back['label'], back)


def icon_actions(ui):
    """Transcript actions share the bar above the transcript, without a Copy button."""
    top = ui.js("""(() => {
      const row = document.querySelector('.view-bar');
      const capture = document.querySelector('.capture-row');
      const inRow = (id) => {
        const el = document.getElementById(id);
        return !!(el && row && el.parentElement === row.querySelector('.bar-actions'));
      };
      const shape = (id) => {
        const el = document.getElementById(id);
        if (!el) return {missing: true};
        return {
          text: el.innerText.trim(),
          hasIcon: !!el.querySelector('svg'),
          name: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
          width: Math.round(el.getBoundingClientRect().width),
          height: Math.round(el.getBoundingClientRect().height),
        };
      };
      return {
        copyAbsent: !document.getElementById('copyBtn'),
        clearInRow: inRow('clearScreenBtn'),
        clearScreen: shape('clearScreenBtn'),
        order: [...row.children].map(el => el.id || el.className),
        actionOrder: [...row.querySelector('.bar-actions').children].map(el => el.id
          || (el.classList.contains('control-spacer') ? 'spacer' : 'separator')),
        captureOrder: [...capture.children].map(el => el.id),
        directButtons: [...row.querySelectorAll('button')].every(el => el.parentElement === row.querySelector('.bar-actions')),
        footerGone: !document.querySelector('footer.footer'),
      };
    })()""")
    ui.check('Copy is removed, not hidden or moved elsewhere', top['copyAbsent'], top)
    ui.check("Clear screen sits directly in the transcript bar's action group",
             top['clearInRow'] and top['directButtons'], top)
    ui.check('the capture row holds Record, the source tab and the view switch',
             top['captureOrder'] == ['recordBtn', 'source', 'popoutBtn'], top['captureOrder'])
    ui.check('the transcript bar puts status first, then the microphone and Clear screen; '
             'Download and Delete live in History',
             top['order'] == ['status', 'bar-actions']
             and top['actionOrder'] == ['micStatusBtn', 'youBtn', 'clearScreenBtn'],
             [top['order'], top['actionOrder']])
    ui.check('the footer bar is gone entirely',
             top['footerGone'] is True, top['footerGone'])
    check_icon_shapes(ui, {'clearScreen': top['clearScreen']})


def check_icon_shapes(ui, shapes):
    for key, shape in shapes.items():
        ui.check(f'{key} is icon-only',
                 shape.get('hasIcon') and shape.get('text') == '', shape)
        ui.check(f'{key} retains a 28px target',
                 shape.get('width') == 28 and shape.get('height') == 28, shape)
        # An icon with no name is unusable with a screen reader, and a tooltip
        # is what makes it learnable with a mouse. Both, not either.
        ui.check(f'{key} still has an accessible name and a tooltip',
                 len(shape.get('name', '')) > 3 and len(shape.get('title', '')) > 3,
                 shape)


def history_actions(ui):
    """Download and Delete on a History entry keep the icon-button contract."""
    ui.open_history()
    shapes = ui.js("""(() => {
      const item = document.querySelector('#historyList .history-item');
      const shape = (selector) => {
        const el = item.querySelector(selector);
        if (!el) return {missing: true};
        return {text: el.innerText.trim(), hasIcon: !!el.querySelector('svg'),
                name: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || '',
                width: Math.round(el.getBoundingClientRect().width),
                height: Math.round(el.getBoundingClientRect().height)};
      };
      return {download: shape('.history-download'), delete: shape('.history-delete')};
    })()""")
    ui.show_transcript()
    check_icon_shapes(ui, shapes)


def clear_screen(ui, download_dir):
    """Clearing the screen must not change what Download writes."""
    ui.fixture(6)
    before = ui.js("document.querySelectorAll('.seg').length")

    present = ui.js("""({
      clear: !!document.getElementById('clearScreenBtn'),
      notice: !!document.getElementById('hiddenNotice'),
      show: !!document.getElementById('showHiddenBtn'),
    })""")
    if not (present['clear'] and present['notice'] and present['show']):
        for name in ('clearing the screen empties the visible transcript',
                     'a notice says the text is still in the download',
                     'History still offers Download after clearing the screen',
                     'the downloaded file still holds every cleared line',
                     'the cleared text can be brought back to the screen'):
            ui.check(name, False, present)
        return

    ui.js("document.getElementById('clearScreenBtn').click()")
    time.sleep(.4)
    after = ui.js("""({
      segs: document.querySelectorAll('.seg').length,
      notice: !document.getElementById('hiddenNotice').hidden,
      noticeText: document.getElementById('hiddenNotice').textContent.trim(),
    })""")
    entry = ui.js(HISTORY_FIRST)
    ui.check('clearing the screen empties the visible transcript',
             after['segs'] == 0 and before > 0, {'before': before, 'after': after})
    ui.check('a notice says the text is still in the download',
             after['notice'] and 'download' in after['noticeText'].lower(), after)
    ui.check('History still offers Download after clearing the screen',
             bool(entry) and entry['download'], entry)

    # The claim is about the FILE, so read the file. Assert on content rather
    # than line count: without timestamps the segments join into a paragraph.
    written = ui.download_and_read(download_dir)
    present = sum(1 for i in range(1, before + 1) if f'Segment {i}.' in written)
    ui.check('the downloaded file still holds every cleared line',
             present == before,
             {'found': present, 'expected': before, 'chars': len(written)})
    ui.check('the download is not the empty screen',
             'Example text' not in written or len(written) > 80,
             written[:120])

    # Downloading cleared nothing, so the hidden text can come back.
    restored = ui.js("""(() => {
      document.getElementById('showHiddenBtn').click();
      return {segs: document.querySelectorAll('.seg').length,
              notice: !document.getElementById('hiddenNotice').hidden};
    })()""")
    ui.check('the cleared text can be brought back to the screen',
             restored['segs'] == before and not restored['notice'], restored)


def mic_indicator(ui):
    """The indicator names its state, and offers the fix when one is needed."""
    shape = ui.js("""(() => {
      const el = document.getElementById('micStatusBtn');
      if (!el) return {missing: true};
      return {state: el.dataset.state,
              name: (el.getAttribute('aria-label') || ''),
              title: el.getAttribute('title') || '',
              text: el.innerText.trim(),
              inRow: !!document.querySelector('.view-bar').contains(el)};
    })()""")
    if shape.get('missing'):
        for name in ('the microphone indicator sits in the transcript bar',
                     'it is icon-only but still named',
                     'it reports a concrete state rather than a generic one',
                     'the indicator reports its state honestly'):
            ui.check(name, False, 'micStatusBtn missing')
        return
    ui.check('the microphone indicator sits in the transcript bar', shape.get('inRow'), shape)
    ui.check('it is icon-only but still named',
             shape.get('text') == '' and len(shape.get('name', '')) > 3, shape)
    ui.check('it reports a concrete state rather than a generic one',
             shape.get('state') in ('off', 'needs-permission', 'recording', 'blocked', 'error'),
             shape)

    # Without a grant the indicator must be the way to get one.
    needs = ui.js("""(() => {
      const el = document.getElementById('micStatusBtn');
      return {state: el.dataset.state,
              name: (el.getAttribute('aria-label') || '').toLowerCase(),
              actionable: !el.disabled};
    })()""")
    if needs['state'] == 'needs-permission':
        ui.check('with no permission the indicator offers to allow it',
                 needs['actionable'] and 'allow' in needs['name'], needs)
    else:
        ui.check('a non-prompting state is reported honestly',
                 'refus' not in needs['name'] and 'denied' not in needs['name'], needs)


def no_close_prompt(ui):
    """Closing is never blocked by a dialog.

    The beforeunload prompt was removed once the transcript became persistent:
    it warned about a loss that can no longer happen, and a dialog that fires
    when nothing is at stake teaches people to dismiss dialogs. Each session is
    saved in History, so no unsaved marker is needed either.

    Asserted through the real contract: a cancelable beforeunload event whose
    defaultPrevented must stay false.
    """
    ui.fixture(4)
    armed = ui.js("""(() => {
      const e = new Event('beforeunload', {cancelable: true});
      window.dispatchEvent(e);
      return {prevented: e.defaultPrevented,
              pref: !!document.getElementById('warnUnsaved'),
              marker: !!document.querySelector('.unsaved')};
    })()""")
    ui.check('closing is never blocked by a dialog', armed['prevented'] is False, armed)
    ui.check('and the preference that controlled it is gone',
             armed['pref'] is False, armed)
    ui.check('no control carries an unsaved marker', armed['marker'] is False, armed)


if __name__ == '__main__':
    import tempfile

    assert_copy_button_removed()
    if sys.argv[1:] == ['--markup-only']:
        print('PASS: copyBtn is absent from the toolbar markup')
        sys.exit(0)
    ui = UI()
    try:
        with tempfile.TemporaryDirectory(prefix='tabscribe-toolbar-dl-') as downloads:
            record_toggle(ui)
            icon_actions(ui)
            clear_screen(ui, downloads)
            history_actions(ui)
            mic_indicator(ui)
            no_close_prompt(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('minimal-toolbar'))
