"""Browser tests: whole-frame resizing, per-row hide/show/remove, side panel
splitter and per-set hide/show/remove for annotation sets.

Run: python tests/audio_annotator_v2/run.py --suite frame_layout
"""
import json
from playwright.sync_api import sync_playwright
from common import SAMPLE, OUT, launch, mount


def txt(name, labels):
    return {'name': name, 'mimeType': 'text/plain', 'buffer': labels.encode('utf-8')}


with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1500, 'height': 1100}, accept_downloads=True)
    page_errors = []
    page.on('pageerror', lambda error: page_errors.append(str(error)))
    page.on('dialog', lambda dialog: dialog.accept())
    mount(page)

    def layout():
        return page.evaluate('AudioAnnotatorV2.layout()')

    def row(plot_id):
        return next(r for r in layout()['rows'] if r['id'] == plot_id)

    def views():
        return page.evaluate('AudioAnnotatorV2.overlayDebug()')

    def marker_count(n):
        page.wait_for_function('(n) => AudioAnnotatorV2.inspect().markerCount === n', arg=n)

    def source_count(n):
        page.wait_for_function('(n) => AudioAnnotatorV2.inspect().sources.length === n', arg=n)

    def upload(name, labels, mode, sources, markers):
        page.locator('#importInput').set_input_files(txt(name, labels))
        page.locator('#importBtn').click()
        page.locator('#importChoiceDialog[open]').wait_for()
        page.locator(f'#importChoiceDialog [data-import-choice={mode}]').click()
        source_count(sources)
        marker_count(markers)

    def drag(selector, dx=0, dy=0, shift=False):
        handle = page.locator(selector)
        handle.scroll_into_view_if_needed()
        box = handle.bounding_box()
        x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
        page.mouse.move(x, y)
        if shift:
            page.keyboard.down('Shift')
        page.mouse.down()
        if shift:
            page.keyboard.up('Shift')
        page.mouse.move(x + dx, y + dy, steps=8)
        page.mouse.up()

    def aligned():
        geometry = page.evaluate("""() => [...document.querySelectorAll('#plotStack > .plot:not(.is-collapsed)')]
            .filter(p => !p.hidden).map(p => { const r = p.querySelector('canvas').getBoundingClientRect();
            return [r.left + 64, r.right - 16]; })""")
        assert max(g[0] for g in geometry) - min(g[0] for g in geometry) < 1.1, geometry
        assert max(g[1] for g in geometry) - min(g[1] for g in geometry) < 1.1, geometry

    page.locator('#fileInput').set_input_files(str(SAMPLE))
    page.wait_for_function('AudioAnnotatorV2.inspect().meta !== null')

    # 1. Whole frame: proportional drag, Shift = last row only, toolbar buttons.
    wave, spec = row('wavePlot')['height'], row('specPlot')['height']
    drag('#frameResizer', dy=(wave + spec) / 4)
    assert abs(row('wavePlot')['height'] - wave * 1.25) < 3 and abs(row('specPlot')['height'] - spec * 1.25) < 3, layout()
    aligned()
    wave, spec = row('wavePlot')['height'], row('specPlot')['height']
    drag('#frameResizer', dy=-60, shift=True)
    assert abs(row('wavePlot')['height'] - wave) < 1 and abs(row('specPlot')['height'] - spec + 60) < 3, layout()
    page.locator('#frameReset').click()
    base = layout()['frameHeight']
    page.locator('#frameGrow').click()
    assert layout()['frameHeight'] > base * 1.1
    page.locator('#frameShrink').click()
    assert abs(layout()['frameHeight'] - base) < 4
    page.locator('#frameFit').click()
    assert 700 < layout()['frameHeight'] < 1100, layout()
    page.locator('#frameReset').click()

    # Row divider: plain drag grows only the row above.
    wave, spec = row('wavePlot')['height'], row('specPlot')['height']
    drag('#plotStack > .plot-resizer', dy=40)
    assert abs(row('wavePlot')['height'] - wave - 40) < 4 and abs(row('specPlot')['height'] - spec) < 1, layout()
    page.locator('#plotStack > .plot-resizer').dblclick()
    assert abs(row('wavePlot')['height'] - wave) < 1

    # Side panel width and hide/show.
    side = page.locator('#mainSplit > .side').bounding_box()['width']
    drag('#splitResizer', dx=-120)
    assert abs(page.locator('#mainSplit > .side').bounding_box()['width'] - side - 120) < 8
    plots_width = page.locator('#plotStack').bounding_box()['width']
    page.locator('#sidePanelToggle').click()
    assert layout()['sideHidden'] and page.locator('#plotStack').bounding_box()['width'] > plots_width + 200
    aligned()
    page.locator('#sidePanelToggle').click()
    page.locator('#frameReset').click()

    # 2. Row hide/show/remove.
    page.locator('#wavePlot .plot-hide').click()
    assert row('wavePlot')['collapsed'] and row('wavePlot')['height'] <= 26
    assert layout()['separators'] == 0
    page.locator('#wavePlot .plot-hide').click()
    assert not row('wavePlot')['collapsed'] and row('wavePlot')['height'] > 100
    page.locator('#specPlot .plot-delete').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().selectedSpectrogramChannels.length === 0')
    assert not page.locator('#channelChoices input[data-view="spec"][data-channel="0"]').is_checked()
    page.locator('#wavePlot .plot-delete').click()   # the last row is kept
    assert page.evaluate('AudioAnnotatorV2.inspect().selectedWaveChannels') == [0]
    page.locator('#channelPicker summary').click()
    page.locator('#channelChoices input[data-view="spec"][data-channel="0"]').check()
    page.wait_for_function('AudioAnnotatorV2.inspect().selectedSpectrogramChannels.length === 1')
    page.locator('#channelPicker summary').click()

    # 3. Annotation sets: manual + merge + stack.
    page.locator('input[name=mode][value=point]').check()
    box = page.locator('#waveOverlay').bounding_box()
    page.locator('#waveOverlay').click(position={'x': 64 + .2 * (box['width'] - 80), 'y': box['height'] / 2})
    marker_count(1)
    upload('merge.txt', '0.6\t0.6\tMerged\n1.0\t1.2\tMerged B\n', 'merge', 1, 3)
    upload('stack.txt', '0.4\t0.5\tStacked\n', 'stack', 2, 4)
    chips = page.locator('#importSourceControls .annotation-set')
    assert chips.count() == 3 and chips.first.get_attribute('data-set-id') == 'manual'
    assert views()['waveform'] == 3 and views()['spectrogram'] == 4
    merge_chip = chips.nth(1)
    merge_chip.locator('.set-toggle').click()
    assert views()['waveform'] == 1 and views()['spectrogram'] == 2
    assert page.evaluate('AudioAnnotatorV2.inspect().markerCount') == 4
    merge_chip = page.locator('#importSourceControls .annotation-set').nth(1)
    merge_chip.locator('.set-toggle').click()
    assert views()['waveform'] == 3
    page.locator('#importSourceControls .annotation-set').nth(1).locator('.set-delete').click()
    marker_count(2)
    source_count(1)
    page.locator('#undoBtn').click()
    marker_count(4)
    source_count(2)
    # Stacked row: hide, show, remove with ×, undo.
    track = page.locator('#plotStack > .label-track')
    track.locator('.plot-hide').click()
    assert page.locator('#plotStack > .label-track.is-collapsed').count() == 1
    page.locator('#plotStack > .label-track .plot-hide').click()
    assert page.locator('#plotStack > .label-track.is-collapsed').count() == 0
    page.locator('#plotStack > .label-track .plot-delete').click()
    marker_count(3)
    assert page.locator('#plotStack > .label-track').count() == 0
    page.locator('#undoBtn').click()
    marker_count(4)
    assert page.locator('#plotStack > .label-track').count() == 1
    # Manual set removal.
    page.locator('#importSourceControls .annotation-set[data-set-id="manual"] .set-delete').click()
    marker_count(3)
    assert page.locator('#importSourceControls .annotation-set[data-set-id="manual"]').count() == 0
    aligned()

    assert not page_errors, page_errors
    (OUT / 'frame-layout-results.json').write_text(json.dumps({
        'passed': True, 'layout': layout(), 'views': views(),
        'pageErrors': page_errors, 'browser': browser.version
    }, indent=2))
    print('FRAME LAYOUT PASS: frame drag/buttons, row divider, side panel, row hide/show/remove,'
          ' annotation set hide/show/remove with undo')
    browser.close()
