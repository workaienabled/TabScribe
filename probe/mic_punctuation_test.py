"""Recognize prerecorded speech through MicTranscriber without opening a microphone.

The audio track comes from Web Audio; Chrome's on-device recognition, the
microphone controller, and transcript store are real. Requires Chrome 151+
and a private DISPLAY.
"""
import base64
import json
import re
import sys
from pathlib import Path

from e2e_full import REFERENCES
from ux_test import UI
from wer import report


def run(ui):
    model = ui.js("""(async () => {
      const {Transcriber} = await import('./transcriber.js');
      return Transcriber.ensureModel('en-US');
    })()""")
    ui.check('the on-device speech model is available', model.get('ok') is True, model)
    if not model.get('ok'):
        return
    audio = base64.b64encode((Path(__file__).parent / 'sample1.wav').read_bytes()).decode()
    started = ui.js("""(async () => {
      const {MicTranscriber} = await import('./mic.js');
      window.speechContext = new AudioContext();
      const bytes = Uint8Array.from(atob(AUDIO), c => c.charCodeAt(0));
      const buffer = await speechContext.decodeAudioData(bytes.buffer);
      window.speechSource = speechContext.createBufferSource();
      speechSource.buffer = buffer;
      const dest = speechContext.createMediaStreamDestination();
      speechSource.connect(dest);
      window.micSpeech = new MicTranscriber();
      const result = await micSpeech.start(dest.stream, {lang:'en-US', processLocally:true});
      return {...result, punctuation:micSpeech.recognition?.unspokenPunctuation,
              local:micSpeech.recognition?.processLocally};
    })()""".replace('AUDIO', json.dumps(audio)))
    ui.check('the microphone recognizer keeps audio local', started.get('ok') and started.get('local') is True, started)
    ui.check('native punctuation is enabled on the microphone recognizer', started.get('punctuation') is True, started)
    if not started.get('ok'):
        return
    ui.chrome.wait_for_js(ui.sid, 'micSpeech.running', timeout=30)
    ui.js("speechSource.onended = () => { window.speechEnded = true; }; speechSource.start()")
    ui.chrome.wait_for_js(ui.sid, 'window.speechEnded === true', timeout=60)
    # Let the native engine finish its final result before comparing text.
    ui.chrome.wait_for_js(ui.sid,
        "micSpeech.store.toText().includes('meeting begins') && "
        "micSpeech.store.liveSegments().every(s => s.isFinal)", timeout=25)
    ui.js('micSpeech.stop({flushMs: 0})')
    text = ui.js('micSpeech.store.toText()')
    scored = report(REFERENCES['sample1.wav'], text)
    ui.check('microphone speech retains the spoken words', scored['wer'] <= .15, scored)
    ui.check('microphone speech contains sentence punctuation', len(re.findall(r'[.!?](?=\s|$)', text)) >= 3, text)
    ui.check('microphone speech contains an inferred comma', ',' in text, text)
    ui.check('microphone speech is not inserted into the meeting display',
             ui.js("document.querySelectorAll('#transcript .seg').length === 0"))
    ui.js('speechContext.close()')


if __name__ == '__main__':
    ui = UI()
    try:
        run(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('mic-punctuation'))
