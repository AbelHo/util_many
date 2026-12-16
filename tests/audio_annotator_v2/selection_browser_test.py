"""Browser interaction regression with an in-memory stereo WAV.
Run: python tests/audio_annotator_v2/selection_browser_test.py
Requires Playwright and Chromium (same setup as the other browser tests).
"""
import io
import math
import struct
import wave
from playwright.sync_api import sync_playwright
from common import launch, mount

rate = 48000
buf = io.BytesIO()
with wave.open(buf, 'wb') as w:
    w.setparams((2, 2, rate, 0, 'NONE', 'not compressed'))
    w.writeframes(b''.join(struct.pack('<hh',
        int(8000*math.sin(2*math.pi*1000*i/rate)),
        int(8000*math.sin(2*math.pi*6000*i/rate))) for i in range(rate*2)))

with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1600, 'height': 1300})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('dialog', lambda d: d.accept())
    mount(page)
    page.locator('#fileInput').set_input_files({'name':'selection-stereo.wav',
        'mimeType':'audio/wav', 'buffer':buf.getvalue()})
    page.wait_for_function('AudioAnnotatorV2.inspect().meta && !AudioAnnotatorV2.inspect().renderPending', timeout=60000)
    def state():
        return page.evaluate('AudioAnnotatorV2.inspect()')
    def mode(value):
        page.locator('input[name=mode][value='+value+']').check()
    def plot_point(selector, u, v):
        plot = page.locator(selector)
        plot.scroll_into_view_if_needed()
        b = plot.bounding_box()
        h = b['height']
        top, bottom = (1,1) if h<34 else (17,15) if h<90 else (23,28)
        return b['x']+64+u*(b['width']-80), b['y']+top+v*(h-top-bottom)
    def click(selector, u, v, key=None):
        x,y = plot_point(selector,u,v)
        if key: page.keyboard.down(key)
        page.mouse.click(x,y)
        if key: page.keyboard.up(key)
    def drag(selector,u1,v1,u2,v2,key=None):
        a=plot_point(selector,u1,v1)
        b=plot_point(selector,u2,v2)
        if key: page.keyboard.down(key)
        page.mouse.move(*a); page.mouse.down()
        page.mouse.move(*b,steps=12); page.mouse.up()
        if key: page.keyboard.up(key)
    def count(n):
        page.wait_for_function('(n)=>AudioAnnotatorV2.inspect().markerCount===n',arg=n)
    def close(a,b,eps=.004):
        assert abs(a-b)<eps,(a,b)

    page.locator('#channelPicker summary').click()
    page.locator('#channelSelectAll').click()
    page.locator('#channelPicker summary').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().selectedChannels.length===2')
    wave2='#channel-wave-1 canvas.overlay'
    spec2='#channel-spec-1 canvas.overlay'
    page.locator(wave2).wait_for()
    page.locator(spec2).wait_for()
    # No saved annotation is created by temporary selection gestures.
    mode('navigate')
    click(wave2,.1,.5)
    click(wave2,.25,.5,'Shift')
    h=state()['highlight']
    assert h['channel']==1 and h['freqMin'] is None and state()['markerCount']==0,h
    close(h['start'],.2); close(h['end'],.5)
    assert 'samples' in page.locator('#highlightInfo').inner_text()
    click(wave2,.35,.5,'Shift')
    close(state()['highlight']['end'],.7)
    drag(spec2,.55,.7,.35,.2,'Shift')
    h=state()['highlight']
    assert h['channel']==1 and h['freqMax']>h['freqMin'] and state()['markerCount']==0,h
    close(h['start'],.7); close(h['end'],1.1)
    assert 'Hz' in page.locator('#highlightInfo').inner_text()
    assert page.locator('#highlightFilter').is_checked()
    assert state()['playbackChannels']==[1]
    page.locator('#playPauseBtn').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().playing')
    page.wait_for_function('!AudioAnnotatorV2.inspect().playing',timeout=10000)
    close(state()['cursor'],h['end'],1/rate)
    page.locator('#stopBtn').click()
    close(state()['cursor'],h['start'],1/rate)
    page.locator('#clearHighlight').click()
    assert state()['highlight'] is None and state()['playbackChannels']==[0,1]

    # Scope both waveform and spectrogram annotations to the physical channel.
    mode('time_range')
    drag(wave2,.2,.5,.4,.5)
    count(1)
    m=state()['markers'][0]
    assert m['channel']==1
    assert state()['markers'][0]['end']>m['start']
    assert 'samples' in page.locator('#selectionInfo').inner_text()
    page.locator('#markerRows td[data-edit-field=channel]').wait_for()
    assert page.locator('#markerRows td[data-edit-field=channel]').inner_text()=='2'
    mode('navigate')
    drag(wave2,.3,.5,.4,.5)
    moved=state()['markers'][0]
    assert moved['id']==m['id'] and moved['channel']==1
    close(moved['start']-m['start'],.2)
    close(moved['end']-moved['start'],m['end']-m['start'])
    page.locator('#undoBtn').click()
    close(state()['markers'][0]['start'],m['start'],1/rate)
    page.locator('#redoBtn').click()
    close(state()['markers'][0]['start'],moved['start'],1/rate)
    drag(wave2,.5,.5,.56,.5)
    resized=state()['markers'][0]
    close(resized['start'],moved['start'],1/rate)
    assert resized['end']>moved['end']

    mode('frequency_range')
    drag(spec2,.65,.3,.85,.7)
    count(2)
    box=state()['markers'][-1]
    assert box['channel']==1
    mode('navigate')
    drag(spec2,.75,.5,.80,.55)
    shifted=state()['markers'][-1]
    assert shifted['id']==box['id'] and shifted['start']>box['start']
    close(shifted['freqMax']-shifted['freqMin'],box['freqMax']-box['freqMin'],1)
    # The three removal chords must remove the clicked marker, not a
    # previously selected marker as a side effect of keydown.
    click(wave2,.35,.5,'Control')
    count(1)
    click(spec2,.8,.55,'Backspace')
    count(0)
    mode('point')
    click(wave2,.1,.5)
    click(wave2,.8,.5)
    count(2)
    mode('navigate')
    click(wave2,.1,.5,'Delete')
    count(1)
    assert state()['markers'][0]['start']>1
    page.locator('#markerRows td[data-edit-field=channel]').dblclick()
    page.locator('.annotation-inline-editor select').select_option('')
    page.locator('.annotation-inline-editor button',has_text='Save').click()
    assert state()['markers'][0]['channel'] is None
    # Lock blocks plain vertical wheel navigation but not Ctrl zoom.
    page.locator('#zoomIn').click()
    page.locator('#wheelLock').click()
    x,y=plot_point(wave2,.5,.5)
    page.mouse.move(x,y)
    before=state()
    page.mouse.wheel(0,100)
    page.wait_for_timeout(150)
    close(state()['start'],before['start'],1/rate)
    assert state()['wheelLocked']
    x,y=plot_point(wave2,.5,.5)
    page.mouse.move(x,y)
    page.keyboard.down('Control');page.mouse.wheel(0,-100);page.keyboard.up('Control')
    page.wait_for_function('(span)=>AudioAnnotatorV2.inspect().span<span',arg=before['span'])
    assert not errors, errors
    browser.close()
print('PASS selection, bounded playback, range dragging, channel editing, deletion chords, and wheel lock')
