"""The delete's Undo bar stays readable and usable in narrow panels."""
import sys
import time
from ux_test import UI


def feedback(ui):
    ui.fixture(8)
    ui.js("document.getElementById('prefsBtn').click()")
    for width in (280, 300, 360, 640):
        ui.size(width, 420)
        # Deleting the session on screen shows its toast and the Undo bar together.
        ui.delete_transcript()
        time.sleep(.2)
        shape = ui.js("""(() => {
          const bar=document.getElementById('undoBar'),toast=document.getElementById('toast');
          const b=bar.getBoundingClientRect(),t=toast.getBoundingClientRect();
          const buttons=[...bar.querySelectorAll('button')].map(e=>{
            const r=e.getBoundingClientRect();return {id:e.id,x:r.x,right:r.right,y:r.y,bottom:r.bottom,h:r.height};
          });
          return {shown:!bar.hidden,toastShown:toast.classList.contains('show'),toastBottom:t.bottom,barTop:b.top,
            label:document.getElementById('undoLabel').textContent,
            overflow:document.documentElement.scrollWidth>innerWidth,buttons};
        })()""")
        ui.check(f'{width}px: Undo and dismiss fit and have 28px targets',
                 shape['shown'] and len(shape['buttons']) == 2 and not shape['overflow']
                 and all(b['x'] >= 0 and b['right'] <= width and b['y'] >= 0 and b['bottom'] <= 420 and b['h'] >= 28
                         for b in shape['buttons']), shape)
        ui.check(f'{width}px: the bar names what Undo brings back', shape['label'] == 'Session deleted', shape)
        ui.check(f'{width}px: the actual toast stays above the whole Undo bar',
                 shape['toastShown'] and shape['toastBottom'] <= shape['barTop'] - 4, shape)
        ui.js("document.getElementById('undoClearBtn').click()")
        ui.chrome.wait_for_js(ui.sid, "document.querySelectorAll('.seg').length === 8", timeout=10)
    ui.check('Undo after every delete left the actual transcript intact',
             ui.js("document.querySelectorAll('.seg').length") == 8)


if __name__ == '__main__':
    ui = UI()
    try:
        feedback(ui)
    except Exception:
        ui.cleanup()
        raise
    sys.exit(ui.finish('feedback-refinement'))
