"""The minimal toolbar groups capture controls before transcript actions.

Copy has no toolbar control: selection and native Ctrl+C provide that action.
Download, Clear screen, and Delete remain named icon-only controls; clearing the
view must not remove speech from the downloaded file. Record and microphone
state transitions and the unsaved marker are checked through the real controls.

Run with DISPLAY pointing at a private Xvfb.
"""
from html.parser import HTMLParser
from pathlib import Path
import sys
import time

from ux_test import UI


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
        downloadInRow: inRow('downloadBtn'),
        clearInRow: inRow('clearScreenBtn'),
        deleteInRow: inRow('clearBtn'),
        download: shape('downloadBtn'),
        clearScreen: shape('clearScreenBtn'),
        delete: shape('clearBtn'),
        order: [...row.children].map(el => el.id || el.className),
        actionOrder: [...row.querySelector('.bar-actions').children].map(el => el.id
          || (el.classList.contains('control-spacer') ? 'spacer' : 'separator')),
        captureOrder: [...capture.children].map(el => el.id),
        directButtons: [...row.querySelectorAll('button')].every(el => el.parentElement === row.querySelector('.bar-actions')),
        footerGone: !document.querySelector('footer.footer'),
      };
    })()""")
    ui.check('Copy is removed, not hidden or moved elsewhere', top['copyAbsent'], top)
    ui.check("Download, Clear screen, and Delete sit directly in the transcript bar's action group",
             top['downloadInRow'] and top['clearInRow'] and top['deleteInRow']
             and top['directButtons'], top)
    ui.check('the capture row holds Record, the source tab and the view switch',
             top['captureOrder'] == ['recordBtn', 'source', 'popoutBtn'], top['captureOrder'])
    ui.check('the transcript bar puts status first and separates Delete from Clear screen',
             top['order'] == ['status', 'bar-actions']
             and top['actionOrder'] == ['micStatusBtn', 'downloadBtn', 'clearScreenBtn', 'separator', 'clearBtn'],
             [top['order'], top['actionOrder']])
    ui.check('the footer bar is gone entirely',
             top['footerGone'] is True, top['footerGone'])
    for key in ('download', 'clearScreen', 'delete'):
        shape = top[key]
        ui.check(f'{key} is icon-only',
                 shape.get('hasIcon') and shape.get('text') == '', shape)
        ui.check(f'{key} retains a 28px target',
                 shape.get('width') == 28 and shape.get('height') == 28, shape)
        # An icon with no name is unusable with a screen reader, and a tooltip
        # is what makes it learnable with a mouse. Both, not either.
        ui.check(f'{key} still has an accessible name and a tooltip',
                 len(shape.get('name', '')) > 3 and len(shape.get('title', '')) > 3,
                 shape)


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
                     'Download stays available after clearing the screen',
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
      downloadEnabled: !document.getElementById('downloadBtn').disabled,
    })""")
    ui.check('clearing the screen empties the visible transcript',
             after['segs'] == 0 and before > 0, {'before': before, 'after': after})
    ui.check('a notice says the text is still in the download',
             after['notice'] and 'download' in after['noticeText'].lower(), after)
    ui.check('Download stays available after clearing the screen',
             after['downloadEnabled'], after)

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

    # Download clears what it saved, so bringing the hidden text back to the
    # screen is a question about the recovered transcript, not the cleared one.
    ui.undo_clear()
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


def unsaved_state_without_a_prompt(ui, download_dir):
    """No close dialog — but the unsaved state must still be visible.

    The beforeunload prompt was removed once the transcript became persistent:
    it warned about a loss that can no longer happen, and a dialog that fires
    when nothing is at stake teaches people to dismiss dialogs. What has to
    survive its removal is the quiet signal on the Download control, so the user
    can still tell at a glance whether this meeting has been saved.

    Asserted through the real contract: a cancelable beforeunload event whose
    defaultPrevented must stay false, and the class the control actually carries.
    """
    ui.fixture(4)
    # capture_store() must run AFTER this fixture's reload: it intercepts the
    # live render to expose the real store, and a navigation discards it.
    ui.capture_store()
    armed = ui.js("""(() => {
      const e = new Event('beforeunload', {cancelable: true});
      window.dispatchEvent(e);
      return {prevented: e.defaultPrevented,
              pref: !!document.getElementById('warnUnsaved'),
              dot: document.getElementById('downloadBtn').classList.contains('unsaved')};
    })()""")
    ui.check('closing is never blocked by a dialog', armed['prevented'] is False, armed)
    ui.check('and the preference that controlled it is gone',
             armed['pref'] is False, armed)
    ui.check('the Download control marks the transcript unsaved', armed['dot'], armed)

    ui.download_and_read(download_dir)
    saved = ui.js("""({
      segs: document.querySelectorAll('.seg').length,
      dot: document.getElementById('downloadBtn').classList.contains('unsaved'),
      undo: !document.getElementById('undoBar').hidden,
    })""")
    ui.check('downloading clears the transcript, so nothing is left unsaved',
             saved['segs'] == 0 and saved['dot'] is False, saved)
    ui.check('and the delete it performed stays recoverable, since the file is unverified',
             saved['undo'] is True, saved)

    # New speech after a save must mark it again, or the second half of a meeting
    # would look saved when it is not. Appending through the real store, via the
    # same test-only interception capture_store() uses, then letting the panel
    # re-render the way a live recognition update does — the marker is refreshed
    # in render(), so a store write with no render proves nothing either way.
    again = ui.js("""(() => {
      const store = window.fixtureStore;
      if (store) store.update(999, 'Something said after saving.', true, 99000);
      document.getElementById('tsToggle').dispatchEvent(new Event('change'));
      return {applied: !!store,
              segs: document.querySelectorAll('.seg').length,
              dot: document.getElementById('downloadBtn').classList.contains('unsaved')};
    })()""")
    ui.check('the append reached the real store and was rendered',
             again['applied'] is True and again['segs'] == 1, again)
    ui.check('speech after a download is marked unsaved again',
             again['dot'] is True, again)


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
            mic_indicator(ui)
            unsaved_state_without_a_prompt(ui, downloads)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('minimal-toolbar'))
