"""Real tab capture must not retain source metadata after permission loss.

Uses two loopback origins, a private Chrome profile, and synthetic page audio.
No capture, tab metadata, or recognition APIs are replaced. Recognition stays off.
"""
import http.server
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time

from e2e_full import pin_extension, unpacked_extension_id
from pipe_chrome import PipeChrome
from toolbar_click import click_toolbar_icon

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'artifacts' / 'uiux'


class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        title = 'Original capture page' if self.path == '/first' else 'New capture page'
        body = (f'<!doctype html><title>{title}</title><h1>{title}</h1>'
                '<script>window.__play=async()=>{const c=new AudioContext();'
                'const o=c.createOscillator(),g=c.createGain();g.gain.value=.03;'
                'o.connect(g);g.connect(c.destination);o.start();await c.resume();'
                'window.audioContext=c;return true;};</script>').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


def run(profile, extension):
    rows = []

    def check(name, ok, detail):
        rows.append({'name': name, 'ok': bool(ok), 'detail': detail})
        print(f'[{"PASS" if ok else "FAIL"}] {name} — {detail}', flush=True)

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Page)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    chrome = None
    try:
        warm = PipeChrome(profile, fresh=False)
        try:
            warm.launch()
            time.sleep(2)
        finally:
            warm.kill()
        extension_id = unpacked_extension_id(extension)
        pin_extension(profile, extension_id)
        chrome = PipeChrome(profile, fresh=False,
                            extra_args=['--enable-unsafe-extension-debugging'])
        chrome.launch()
        loaded = chrome.send('Extensions.loadUnpacked', path=str(extension))['id']
        check('the test extension loads', loaded == extension_id, loaded)
        # Let first-install onboarding finish before focusing the capture tab.
        # Otherwise its delayed tab opening can steal the toolbar invocation.
        chrome.wait_for_target(f'{extension_id}/mic-permission.html')
        port = server.server_port
        target, page = chrome.new_tab(f'http://127.0.0.1:{port}/first')
        chrome.wait_for_js(page, "document.title === 'Original capture page'")
        chrome.send('Target.activateTarget', targetId=target)
        for other in chrome.targets():
            if other.get('type') == 'page' and other.get('url', '').startswith('about:blank'):
                chrome.send('Target.closeTarget', targetId=other['targetId'])
        window = chrome.send('Browser.getWindowForTarget', targetId=target)
        chrome.send('Browser.setWindowBounds', windowId=window['windowId'],
                    bounds={'left': 40, 'top': 40, 'width': 1100, 'height': 850,
                            'windowState': 'normal'})
        time.sleep(1)
        panel = None
        for _ in range(4):
            invocation = click_toolbar_icon(title_substr='Original capture page')
            print(f'Toolbar invocation: {invocation}', flush=True)
            time.sleep(1)
            panel = next((t for t in chrome.targets()
                          if f'{extension_id}/sidepanel.html' in t.get('url', '')), None)
            if panel:
                break
        if not panel:
            raise RuntimeError('The toolbar invocation did not open the panel')
        sid = chrome.attach(panel['targetId'])
        chrome.wait_for_js(sid,
            "document.getElementById('captureTabTitle')?.textContent === 'Original capture page' && "
            "document.getElementById('captureAudio')?.dataset.state === 'silent'")
        before = chrome.evaluate(sid, "({title:captureTabTitle.textContent,site:captureTabSite.textContent})")
        check('the invoked tab title and site are visible',
              before == {'title': 'Original capture page', 'site': f'127.0.0.1:{port}'}, before)
        chrome.evaluate(sid, "window.navigationEvents=[];chrome.tabs.onUpdated.addListener((id,changes,tab)=>navigationEvents.push({id,changes,title:tab.title,url:tab.url}))")
        chrome.send('Page.navigate', session_id=page, url=f'http://localhost:{port}/second')
        chrome.wait_for_js(page, "document.title === 'New capture page'")
        chrome.evaluate(page, 'window.__play()')
        chrome.wait_for_js(sid, "document.getElementById('captureAudio').dataset.state === 'audio'", timeout=15)
        after = chrome.evaluate(sid, """({title:captureTabTitle.textContent,
          site:captureTabSite.textContent,siteHidden:captureTabSite.hidden,
          audio:captureAudio.dataset.state,events:navigationEvents,
          recording:recordBtn.getAttribute('aria-pressed'),segments:document.querySelectorAll('.seg').length})""")
        check('cross-origin events withhold the old metadata grant',
              any(e['changes'].get('status') == 'complete' and 'url' not in e and 'title' not in e
                  for e in after['events']), after['events'])
        check('permission loss clears the old title and site',
              after['title'] == 'Tab title unavailable' and not after['site'] and after['siteHidden'], after)
        check('capture still detects new-page audio without starting recognition',
              after['audio'] == 'audio' and after['recording'] == 'false' and after['segments'] == 0, after)
    finally:
        if chrome:
            chrome.kill()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT / 'ux-capture-navigation.json').write_text(json.dumps(rows, indent=2))
    passed = sum(row['ok'] for row in rows)
    print(f'RESULT: {passed}/{len(rows)} checks passed', flush=True)
    return 0 if rows and passed == len(rows) else 1


if __name__ == '__main__':
    if not os.environ.get('DISPLAY') or os.environ['DISPLAY'] in (':0', ':1'):
        raise SystemExit('Use a private virtual display.')
    with tempfile.TemporaryDirectory(prefix='tabscribe-nav-') as profile:
        sys.exit(run(profile, ROOT / 'extension'))
