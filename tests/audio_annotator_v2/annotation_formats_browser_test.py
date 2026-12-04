"""Browser checks for Raven Pro, per-file Audacity and recording-aware JSON/CSV.

Run: uv run --with playwright --with numpy --with soundfile \
  python tests/audio_annotator_v2/run.py --suite annotation_formats_browser
"""
import io
import json
import wave
import zipfile

import numpy as np
from playwright.sync_api import sync_playwright

from common import F, OUT, launch, mount


F.mkdir(parents=True, exist_ok=True)


def make_wav(name, seconds, channels=1):
    target = F / name
    with wave.open(str(target), 'wb') as file:
        file.setnchannels(channels)
        file.setsampwidth(2)
        file.setframerate(48000)
        file.writeframes(np.zeros((round(seconds * 48000), channels), dtype='<i2').tobytes())
    return target


first = make_wav('raven_file2.wav', 2, 2)
second = make_wav('raven_file10.wav', 3)
raven = '\r\n'.join([
    'Selection\tView\tChannel\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\tBegin File\tBegin Path\tFile Offset (s)\tPeak Freq (Hz)\tDelta Time (s)\tNotes\tSpecies',
    '1\tSpectrogram 1\t2\t999.4\t999.8\t100\t200\traven_file2.wav\tC:\\audio\\raven_file2.wav\t0.4\t150\t0.4\tClick\tDolphin',
    '2\tSpectrogram 1\t1\t3001\t3001.5\t200\t300\traven_file10.wav\tC:\\audio\\raven_file10.wav\t1\t250\t0.5\tWhistle\tDolphin',
    '3\tSpectrogram 1\t1\t10000\t10000.5\t200\t300\tmissing.wav\tC:\\audio\\missing.wav\t1\t250\t0.5\tUnloaded\tDolphin',
    '',
])

with sync_playwright() as playwright:
    browser = launch(playwright)
    page = browser.new_page(viewport={'width': 1500, 'height': 1000}, accept_downloads=True)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('dialog', lambda dialog: dialog.accept())
    mount(page)

    def state():
        return page.evaluate('AudioAnnotatorV2.inspect()')

    def import_text(name, content, mode='replace', mime='text/plain'):
        page.locator('#importInput').set_input_files({
            'name': name, 'mimeType': mime, 'buffer': content.encode('utf8')})
        page.locator('#importBtn').click()
        page.locator('#importChoiceDialog[open]').wait_for()
        page.locator(f'[data-import-choice={mode}]').click()

    def export_text(button):
        with page.expect_download() as event:
            page.locator(button).click()
            if button in ('#exportCsv', '#exportJson'):
                dialog = '#csvExportDialog' if button == '#exportCsv' else '#jsonExportDialog'
                page.locator(dialog + '[open]').wait_for()
                page.keyboard.press('Enter')
        return event.value.path().read_bytes()

    page.locator('#fileInput').set_input_files([str(second), str(first)])
    page.locator('#audioChoiceDialog[open]').wait_for()
    page.locator('#audioReplaceBtn').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().meta?.duration === 5')

    page.locator('#importInput').set_input_files({
        'name': 'recordings.Table.1.selections.txt', 'mimeType': 'text/plain',
        'buffer': raven.encode('utf8')})
    page.locator('#importBtn').click()
    page.locator('#importChoiceDialog[open]').wait_for()
    assert '1 unmatched rows excluded' in page.locator('#importChoiceSummary').inner_text()
    assert 'missing.wav' in page.locator('#importChoiceWarning').inner_text()
    page.locator('[data-import-choice=replace]').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().markerCount === 2')
    markers = sorted(state()['markers'], key=lambda m: m['start'])
    assert abs(markers[0]['start'] - 0.4) < 1e-7 and markers[0]['channel'] == 1
    assert abs(markers[1]['start'] - 3) < 1e-7 and markers[1]['channel'] == 0
    assert markers[0]['raven']['extras']['Species'] == 'Dolphin'
    assert 'raven_file2.wav' in page.locator('#markerRows').inner_text()

    raven_export = export_text('#exportRaven').decode('utf8')
    assert raven_export.splitlines()[0].startswith('Selection\tView\tChannel\tBegin Time (s)')
    assert 'Species' in raven_export and 'Dolphin' in raven_export
    json_export = export_text('#exportJson').decode('utf8')
    csv_export = export_text('#exportCsv').decode('utf8')
    assert 'recording_file' in csv_export and 'raven_json' in csv_export
    assert 'start_sample' not in csv_export.splitlines()[0]
    assert 'recording_fingerprint' not in csv_export.splitlines()[0]
    assert 'startSample' not in json.loads(json_export)['markers'][0]
    assert not json.loads(json_export)['meta']['playlist'][0].get('fingerprint')
    assert not page.locator('#rememberOverview').is_checked()
    with page.expect_download() as event:
        page.locator('#exportJson').click()
        page.locator('#jsonStartSample').check()
        page.locator('#jsonOffsetSample').check()
        page.locator('#jsonExportYes').click()
    optional = json.loads(event.value.path().read_text(encoding='utf8'))['markers'][0]
    assert optional['startSample'] >= 0 and optional['fileOffsetSamples'] >= 0
    assert 'endSample' not in optional
    with page.expect_download() as event:
        page.locator('#exportCsv').click()
        page.locator('#csvEndSample').check()
        page.locator('#csvRaw').click()
    optional_csv = event.value.path().read_text(encoding='utf8').splitlines()[0]
    assert 'end_sample' in optional_csv and 'start_sample' not in optional_csv
    assert 'file_offset_samples' not in optional_csv
    with page.expect_download() as event:
        page.locator('#exportCsv').click()
        page.locator('#csvSafe').click()
    safe_csv = event.value.path().read_text(encoding='utf8')
    assert "'Click" in safe_csv and "'Click" not in csv_export

    # Reorder the exact same audio files: B followed by A. Raven, JSON and
    # CSV must rebase by physical filename, not keep stale global positions.
    page.locator('#fileInput').set_input_files([str(second), str(first)])
    page.locator('#audioChoiceDialog[open]').wait_for()
    page.locator('#audioFileList .audio-file-row').nth(2).locator('button[title="Move down"]').click()
    page.locator('#audioReplaceBtn').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().files[0] === "raven_file10.wav"')
    for name, contents in [
        ('labels.annotations.json', json_export),
        ('labels.annotations.csv', csv_export),
        ('labels.Table.1.selections.txt', raven_export),
    ]:
        import_text(name, contents)
        page.wait_for_function('''() => {
            const m = AudioAnnotatorV2.inspect().markers;
            return m.length === 2 && m.some(x => Math.abs(x.start - 3.4) < 1e-6);
        }''')
        mapped = sorted(state()['markers'], key=lambda m: m['start'])
        assert abs(mapped[0]['start'] - 1) < 1e-6, (name, mapped)
        assert abs(mapped[1]['start'] - 3.4) < 1e-6, (name, mapped)
        assert mapped[1]['label'] == 'Click' and mapped[1]['channel'] == 1
        if name.endswith(('.json', '.csv')):
            assert state()['sources'][0]['filename'] == 'recordings.Table.1.selections.txt'

    # Audacity file-local import is inferred from its filename, and the
    # exported ZIP stores separately usable, zero-based time tracks.
    page.locator('#importInput').set_input_files({
        'name': 'raven_file2.wav.labels.txt', 'mimeType': 'text/plain',
        'buffer': b'0.25\t0.5\tSeparate label\n'})
    page.locator('#importBtn').click()
    page.locator('#importChoiceDialog[open]').wait_for()
    assert page.locator('#importAudioScope').input_value() == '1'
    page.locator('[data-import-choice=merge]').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().markerCount === 3')
    assert any(abs(m['start'] - 3.25) < 1e-6 for m in state()['markers'])
    page.locator('#audacityExportScope').select_option('per-file')
    exported_zip = export_text('#exportTxt')
    with zipfile.ZipFile(io.BytesIO(exported_zip)) as archive:
        names = archive.namelist()
        assert len(names) == 2 and all(name.endswith('.labels.txt') for name in names)
        assert '0.25\t0.5\tSeparate label' in archive.read('raven_file2.wav.labels.txt').decode('utf8')

    # Tagged text exports require one modal per export, using display names
    # rather than shortcut keys. No tag or original label is mutated.
    tagged = json.loads(json_export)
    tagged['tags'] = [{'key': 'c', 'name': 'Echolocation', 'color': '#123456', 'alpha': .8}]
    next(m for m in tagged['markers'] if m['label'] == 'Click')['tag'] = 'c'
    import_text('tagged.annotations.json', json.dumps(tagged))
    page.wait_for_function("AudioAnnotatorV2.inspect().markers.some(m => m.tag === 'c')")
    snapshot = state()['markers']

    def tagged_export(button, choice='enter', brackets=True):
        with page.expect_download() as event:
            page.locator(button).click()
            page.locator('#exportTagDialog[open]').wait_for()
            assert page.locator('#exportTagBrackets').is_checked()
            if not brackets:
                page.locator('#exportTagBrackets').uncheck()
            if choice == 'enter':
                page.keyboard.press('Enter')
            else:
                page.locator('#exportTag' + choice).click()
        return event.value.path().read_bytes()

    page.locator('#audacityExportScope').select_option('timeline')
    assert '[Echolocation] Click' in tagged_export('#exportTxt').decode('utf8')
    assert 'Echolocation Click' in tagged_export('#exportTxt', 'Yes', False).decode('utf8')
    assert '[Echolocation]' not in tagged_export('#exportTxt', 'No').decode('utf8')
    assert '[Echolocation] Click' in tagged_export('#exportRaven').decode('utf8')
    assert '[Echolocation]' not in tagged_export('#exportRaven', 'No').decode('utf8')
    page.locator('#audacityExportScope').select_option('per-file')
    with zipfile.ZipFile(io.BytesIO(tagged_export('#exportTxt'))) as archive:
        assert '[Echolocation] Click' in archive.read('raven_file2.wav.labels.txt').decode('utf8')
        assert 'Whistle' in archive.read('raven_file10.wav.labels.txt').decode('utf8')
    page.locator('#exportTxt').click()
    page.locator('#exportTagDialog[open]').wait_for()
    page.keyboard.press('Escape')
    page.locator('#exportTagDialog').wait_for(state='hidden')
    assert state()['markers'] == snapshot
    assert '[Echolocation] Click' in tagged_export('#exportRaven').decode('utf8')

    # The two import stages are separate. The selected prefix is removed before
    # keyword recommendation and its explicit tag wins over later keyword rules.
    page.locator('#importInput').set_input_files({
        'name': 'prefixes.labels.txt', 'mimeType': 'text/plain',
        'buffer': b'0.1\t0.2\t[Click] dolphin\n0.3\t0.4\t[Click] dolphin\n0.5\t0.6\t[Noise] background\n'})
    page.locator('#importBtn').click()
    page.locator('#bracketImportDialog[open]').wait_for()
    assert page.locator('#bracketRows input[type=checkbox]:checked').count() == 2
    page.get_by_label('Tag key for Click').fill('manual-click')
    page.locator('#bracketRows label').filter(has_text='[Noise]').locator('input').uncheck()
    page.locator('#bracketYes').click()
    page.locator('#importChoiceDialog[open]').wait_for()
    assert 'bracket-tagged' in page.locator('#importKeywordSummary').inner_text()
    page.locator('[data-import-choice=replace]').click()
    page.wait_for_function("AudioAnnotatorV2.inspect().markers.some(m => m.tag === 'manual-click')")
    markers = state()['markers']
    assert len(markers) == 3
    assert sorted(m['label'] for m in markers) == ['[Noise] background', 'dolphin', 'dolphin']
    assert sum(m['tag'] == 'manual-click' for m in markers) == 2

    # Pagination and direct row navigation.
    page.locator('#maxRows').fill('1')
    page.locator('#maxRows').press('Tab')
    page.wait_for_function("document.querySelectorAll('#markerRows tr').length === 1")
    assert page.locator('#pageLabel').inner_text() == '1 / 3'
    page.locator('#pageNext').click()
    page.locator('#markerRows tr td').first.click(delay=650)
    assert abs(state()['cursor'] - .3) < 1e-6
    page.locator('#waveOverlay').evaluate("""canvas => {
        const r = canvas.getBoundingClientRect();
        canvas.dispatchEvent(new WheelEvent('wheel', {deltaX: 40, deltaY: 0,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
            bubbles: true, cancelable: true}));
    }""")
    assert state()['cursor'] > .3
    page.locator('#maxRows').fill('100')
    page.locator('#maxRows').press('Tab')

    # Reopening a verified playlist exposes its local draft after an idle save.
    page.wait_for_function("document.querySelector('#draftStatus').textContent.includes('Draft saved locally')", timeout=90_000)
    page.reload()
    page.locator('#fileInput').set_input_files([str(first), str(second)])
    page.locator('#audioChoiceDialog[open]').wait_for()
    page.locator('#audioFileList .audio-file-row').nth(0).locator('button[title="Move down"]').click()
    page.locator('#audioReplaceBtn').click()
    page.locator('#restoreDraft').wait_for(state='visible', timeout=20_000)
    page.locator('#restoreDraft').click()
    page.wait_for_function("AudioAnnotatorV2.inspect().markers.some(m => m.tag === 'manual-click')")
    assert sorted(m['label'] for m in state()['markers']) == ['[Noise] background', 'dolphin', 'dolphin']

    assert not errors, errors
    (OUT / 'annotation-formats-browser-results.json').write_text(json.dumps({
        'passed': True, 'ravenRows': 2, 'audacityFiles': names, 'errors': errors,
    }, indent=2))
    print('ANNOTATION FORMATS PASS: Raven matching + export, JSON/CSV reorder, Audacity local TXT + ZIP')
    browser.close()
