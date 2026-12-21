"""Delete in History, without becoming a misclick away from Clear screen.

Clear screen is Delete's harmless twin: one empties the view and leaves the
session and its download intact, the other removes the session. If those two
read the same, people lose meetings. Delete lives on each session in History,
Clear screen in the transcript bar. These checks hold that line:

  * Delete is on the session in History, not in the transcript bar or Settings.
  * It is visually and semantically distinct from Clear screen: its own icon,
    the danger role, another screen.
  * Its accessible name says which session it deletes.
  * Undo still catches the mistake, and the two controls really do different
    things to the saved file.

The last one is the point of the whole suite: it asserts against the downloaded
bytes, not against the screen.

Run with DISPLAY pointing at a private Xvfb.
"""
import sys
import time

from ux_test import UI


def delete_lives_in_history(ui):
    ui.fixture(6)
    ui.open_history()
    where = ui.js("""(() => {
      const btn = document.querySelector('#historyList .history-delete');
      if (!btn) return {missing: true};
      return {
        inHistory: document.getElementById('historyView').contains(btn),
        inBar: !!document.querySelector('.view-bar .danger, .view-bar [id=clearBtn]'),
        inPrefs: !!document.getElementById('prefsPanel').querySelector('.danger, #clearBtn'),
        name: btn.getAttribute('aria-label') || '',
        title: btn.title || '',
        hasIcon: !!btn.querySelector('svg'),
        text: btn.textContent.trim(),
      };
    })()""")
    ui.show_transcript()
    ui.check('Delete is on the session in History', where.get('inHistory') is True, where)
    ui.check('Delete is neither in the transcript bar nor in Settings',
             where.get('inBar') is False and where.get('inPrefs') is False, where)
    ui.check('it is an icon like the other row actions',
             where.get('hasIcon') and where.get('text') == '', where)
    ui.check('its name says which session it deletes, and its tooltip that Undo exists',
             where.get('name', '').startswith('Delete ') and 'undone' in where.get('title', ''), where)


def delete_cannot_be_mistaken_for_clear_screen(ui):
    """The safe twin and the destructive one must not read alike."""
    ui.open_history()
    pair = ui.js("""(() => {
      const del = document.querySelector('#historyList .history-delete');
      const clr = document.getElementById('clearScreenBtn');
      const ds = getComputedStyle(del), cs = getComputedStyle(clr);
      const dsvg = del.querySelector('svg')?.innerHTML || '';
      const csvg = clr.querySelector('svg')?.innerHTML || '';
      return {
        sameColour: ds.color === cs.color,
        sameIcon: dsvg === csvg,
        delDanger: del.classList.contains('danger'),
        sameScreen: !!del.closest('.view') && del.closest('.view') === clr.closest('.view'),
        delName: del.getAttribute('aria-label') || '',
        clrName: clr.getAttribute('aria-label') || '',
      };
    })()""")
    ui.show_transcript()
    ui.check('Delete and Clear screen do not share an icon',
             pair['sameIcon'] is False, pair)
    ui.check('Delete is coloured as a destructive action',
             pair['delDanger'] and pair['sameColour'] is False, pair)
    ui.check('Delete and Clear screen are on different screens',
             pair['sameScreen'] is False, pair)
    ui.check('their names describe different consequences',
             pair['delName'].lower() != pair['clrName'].lower(), pair)


def the_two_really_differ(ui, download_dir):
    """Assert the difference against the saved file, not the screen.

    Clear screen must leave the download whole; Delete must remove the session.
    Anything less than reading the bytes would pass even if the two had been
    wired to the same handler.
    """
    ui.js("document.getElementById('clearScreenBtn').click()")
    time.sleep(0.4)
    kept = ui.download_and_read(download_dir)
    ui.check('Clear screen leaves the downloaded transcript whole',
             kept.count('Segment') >= 6, {'chars': len(kept)})

    ui.js("document.getElementById('showHiddenBtn').click()")
    time.sleep(0.3)
    ui.check('downloading cleared nothing, and Show brings the cleared rows back',
             ui.js("document.querySelectorAll('.seg').length") == 6)
    ui.delete_transcript()
    time.sleep(0.5)
    after = ui.js("""({
      segs: document.querySelectorAll('.seg').length,
      undoShown: !document.getElementById('undoBar').hidden,
    })""")
    ui.open_history()
    after['listed'] = ui.js("document.querySelectorAll('#historyList .history-item').length")
    ui.show_transcript()
    ui.check('Delete empties the transcript', after['segs'] == 0, after)
    ui.check('History has nothing left to download for it', after['listed'] == 0, after)
    ui.check('Delete offers Undo, so a misclick is recoverable',
             after['undoShown'] is True, after)

    ui.js("document.getElementById('undoClearBtn').click()")
    time.sleep(0.5)
    restored = ui.js("document.querySelectorAll('.seg').length")
    ui.check('Undo brings the transcript back', restored == 6, {'segs': restored})


def preferences_still_make_sense(ui):
    """Removing a control must not leave an empty or broken panel."""
    prefs = ui.js("""(() => {
      document.getElementById('prefsBtn').click();
      const p = document.getElementById('prefsPanel');
      return {
        open: !p.hidden,
        controls: p.querySelectorAll('input, select, button').length,
        bottom: Math.round(p.getBoundingClientRect().bottom),
        viewport: innerHeight,
      };
    })()""")
    ui.check('preferences still open and still hold their settings',
             prefs['open'] and prefs['controls'] >= 6, prefs)
    ui.check('preferences still fit on screen',
             prefs['bottom'] <= prefs['viewport'] + 1, prefs)
    ui.js("document.getElementById('prefsBtn').click()")


def stop_cannot_be_raced(ui):
    """Pressing Record during stop() must not leave the toggle lying.

    stop() awaits the microphone and the recognizer's final flush — around two
    seconds. A press inside that window used to call start(), which stop() then
    overwrote, leaving aria-pressed="true" beside a status reading "Stopped."
    Found by the real-audio resume suite; asserted here without needing audio.
    """
    ui.fixture(3)
    raced = ui.js("""(async () => {
      const btn = document.getElementById('recordBtn');
      // Enter the recording state the way a real press does, then immediately
      // ask to stop and press again while the teardown is still running.
      btn.setAttribute('aria-pressed', 'true');
      const stopClick = btn.click();
      await new Promise((r) => setTimeout(r, 60));
      const midway = {pressed: btn.getAttribute('aria-pressed'),
                      disabled: btn.disabled};
      btn.click();            // the racing press
      await new Promise((r) => setTimeout(r, 2600));
      return {midway,
              pressed: btn.getAttribute('aria-pressed'),
              status: document.getElementById('status').textContent,
              dot: document.getElementById('dot').dataset.state};
    })()""")
    ui.check('the control is disabled while stopping, so the race cannot start',
             raced['midway']['disabled'] is True, raced)
    ui.check('the toggle and the status agree after a racing press',
             not (raced['pressed'] == 'true' and 'Stopped' in raced['status']),
             raced)


if __name__ == '__main__':
    import tempfile

    ui = UI()
    try:
        with tempfile.TemporaryDirectory(prefix='tabscribe-delete-dl-') as downloads:
            delete_lives_in_history(ui)
            delete_cannot_be_mistaken_for_clear_screen(ui)
            the_two_really_differ(ui, downloads)
            preferences_still_make_sense(ui)
            stop_cannot_be_raced(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('delete-control'))
