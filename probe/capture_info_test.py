"""Empty-transcript source information in real Chrome with controlled audio.

The fixture replaces tab acquisition and speech recognition, not the Web Audio
signal or the panel controller. Real tab capture is checked by e2e_full.py.
"""
import sys
import time

from ux_test import UI
from error_paths_test import BOOT


SOURCE = r"""
(() => {
  window.sourceTab = {id: 77, title: 'Planning meeting', url: 'https://meet.example.test/room?private=token'};
  window.tabUpdates = [];
  chrome.tabs.onUpdated.addListener = listener => tabUpdates.push(listener);
  chrome.tabs.get = async id => {
    if (id !== sourceTab.id) throw new Error('Unknown fixture tab');
    return {...sourceTab};
  };
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (msg, ...args) => {
    if (msg?.type === 'GET_TARGET') return Promise.resolve({ok:true, tabId:77, title:sourceTab.title, workerVersion:window.PROTOCOL_VERSION});
    if (msg?.type === 'GET_STREAM_ID') return Promise.resolve({ok:true, tabId:77, title:sourceTab.title, streamId:'fixture', workerVersion:window.PROTOCOL_VERSION});
    return send(msg, ...args);
  };
  navigator.mediaDevices.getUserMedia = async () => {
    const context = new AudioContext();
    const destination = context.createMediaStreamDestination();
    const oscillator = context.createOscillator();
    window.captureGain = context.createGain();
    captureGain.gain.value = 0;
    oscillator.connect(captureGain); captureGain.connect(destination); oscillator.start();
    window.sourceContext = context;
    window.sourceStream = destination.stream;
    return destination.stream;
  };
})();
"""


def info(ui):
    return ui.js("""(() => {
      const box = document.getElementById('emptyHint');
      const audio = document.getElementById('captureAudio');
      return {visible: box.getBoundingClientRect().height > 0,
        border: parseFloat(getComputedStyle(box).borderTopWidth),
        title: document.getElementById('captureTabTitle')?.textContent || '',
        site: document.getElementById('captureTabSite')?.textContent || '',
        audio: audio?.textContent || '', state: audio?.dataset.state,
        text: box.innerText, errors: window.unhandled};
    })()""")


def run(ui):
    ui.chrome.send('Page.enable', session_id=ui.sid)
    ui.chrome.send('Page.addScriptToEvaluateOnNewDocument', session_id=ui.sid, source=BOOT + SOURCE)
    ui.chrome.send('Page.reload', session_id=ui.sid)
    ui.chrome.wait_for_js(ui.sid, "/Ready/.test(document.getElementById('status').textContent)")
    ui.size(360, 620)
    ui.js("document.getElementById('themeSel').value='light'; document.getElementById('themeSel').dispatchEvent(new Event('change'))")
    first = info(ui)
    ui.check('an empty transcript shows a bordered source-tab box', first['visible'] and first['border'] >= 1, first)
    ui.check('the source name and site are visible without hovering',
             first['title'] == 'Planning meeting' and first['site'] == 'meet.example.test', first)
    ui.check('source details do not expose URL paths, queries, or tokens',
             'private=token' not in first['text'] and '/room' not in first['text'], first)
    # Missing text is expected before Record, so reload advice would mislead.
    ui.check('before Record, the empty state does not suggest reloading the tab',
             'reloading the tab' not in first['text'] and 'closing TabScribe' not in first['text'], first)
    if not first['audio']:
        ui.check('tab-audio status exists independently of recognition status', False, first)
        return
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('captureAudio').dataset.state === 'silent'")
    ui.check('a live but silent capture does not claim audio or speech detection',
             info(ui)['audio'] == 'Capture connected · no audio detected', info(ui))

    ui.js('captureGain.gain.value = 0.08')
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('captureAudio').dataset.state === 'audio'")
    ui.check('captured samples report audio, not a claim of speech',
             info(ui)['audio'] == 'Capture connected · audio detected', info(ui))
    ui.shot('capture-info-light')
    ui.js("document.getElementById('themeSel').value='dark'; document.getElementById('themeSel').dispatchEvent(new Event('change'))")
    ui.shot('capture-info-dark')
    ui.js('captureGain.gain.value = 0')
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('captureAudio').dataset.state === 'silent'", timeout=5)
    ui.check('audio status returns to silence after playback stops', info(ui)['state'] == 'silent', info(ui))

    ui.js("tabUpdates.forEach(fn => fn(88, {title:'Different tab'}, {id:88,title:'Different tab',url:'https://other.example.test'}))")
    ui.check('switching or updating another tab cannot relabel the capture',
             info(ui)['title'] == 'Planning meeting', info(ui))
    ui.js("sourceTab.title='Planning meeting — agenda'; tabUpdates.forEach(fn => fn(77, {title:sourceTab.title}, sourceTab))")
    ui.check('the captured tab title updates in place', info(ui)['title'] == 'Planning meeting — agenda', info(ui))
    ui.js("sourceTab.title='<img src=x onerror=alert(1)>'; tabUpdates.forEach(fn => fn(77, {title:sourceTab.title}, sourceTab))")
    ui.check('page titles are rendered as text, never markup',
             info(ui)['title'] == '<img src=x onerror=alert(1)>'
             and ui.js("!document.querySelector('#captureTabTitle img')"), info(ui))
    ui.js("sourceTab.title='Planning meeting'; tabUpdates.forEach(fn => fn(77, {title:sourceTab.title}, sourceTab))")

    ui.js("document.getElementById('includeMic').checked=false; document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('dot').dataset.state === 'listening'")
    listening = info(ui)
    ui.check('the box stays visible while listening without a transcript', listening['visible'], listening)
    ui.check('while listening without a transcript, the close, reload, reopen workaround appears',
             'closing TabScribe' in listening['text'] and 'reloading the tab' in listening['text']
             and 'opening TabScribe' in listening['text'], listening)
    ui.js("recognizers.at(-1).onresult({resultIndex:0, results:[{0:{transcript:'First words from the meeting.'}, length:1, isFinal:true}]})")
    ui.check('the source box disappears when the first transcript arrives',
             not info(ui)['visible'] and ui.js("document.querySelectorAll('.seg').length === 1"), info(ui))
    ui.js("document.getElementById('clearScreenBtn').click()")
    ui.check('cleared-from-view history is not mistaken for a missing transcript',
             not info(ui)['visible'] and ui.js("!document.getElementById('hiddenNotice').hidden"), info(ui))
    # The session being recorded cannot be deleted: Stop, then delete it.
    ui.js("document.getElementById('recordBtn').click()")
    ui.chrome.wait_for_js(ui.sid, "/^Stopped/.test(document.getElementById('status').textContent)", timeout=15)
    ui.delete_transcript()
    ui.check('deleting the session restores the source information', info(ui)['visible'], info(ui))

    for width in (280, 300, 360, 640):
        ui.size(width, 460)
        fit = ui.js("""(() => {
          const box=document.getElementById('emptyHint').getBoundingClientRect();
          return {fits:box.left>=0 && box.right<=innerWidth,
            overflow:document.documentElement.scrollWidth>innerWidth};
        })()""")
        ui.check(f'capture information wraps without overflow at {width}px', fit['fits'] and not fit['overflow'], fit)
    ui.size(280, 460)
    ui.shot('capture-info-narrow')
    ui.js("sourceStream.getAudioTracks().forEach(track => {track.stop(); track.dispatchEvent(new Event('ended'));})")
    ui.chrome.wait_for_js(ui.sid, "document.getElementById('captureAudio').dataset.state === 'disconnected'")
    ui.check('an ended capture cannot retain a connected or audio-detected claim',
             info(ui)['audio'] == 'Tab audio not connected', info(ui))
    ui.check('once recording ends, the generic reload workaround is withdrawn',
             info(ui)['visible'] and 'reloading the tab' not in info(ui)['text'], info(ui))
    ui.check('capture information introduces no unhandled errors', not info(ui)['errors'], info(ui))


if __name__ == '__main__':
    ui = UI()
    try:
        run(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('capture-info'))
