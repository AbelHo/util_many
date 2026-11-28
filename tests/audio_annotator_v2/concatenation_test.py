"""Browser regression for virtual WAV/FLAC concatenation, sorting, GUI and channels."""
import json
import wave

import numpy as np
import soundfile as sf
from playwright.sync_api import sync_playwright
from common import F, OUT, launch, mount

F.mkdir(parents=True, exist_ok=True)


def wav(name, rate, seconds, channels):
    path = F / name
    with wave.open(str(path), 'wb') as writer:
        writer.setnchannels(len(channels))
        writer.setsampwidth(2)
        writer.setframerate(rate)
        values = np.tile(np.array(channels, dtype=np.float64), (round(seconds * rate), 1))
        writer.writeframes((values * 32767).astype('<i2').tobytes())
    return path


first = wav('concat_file2.wav', 48000, .5, [.25, .5])
second = F / 'concat_file10.flac'
sf.write(second, np.full((36000,), -.5, dtype=np.float64), 48000, subtype='PCM_16')
third = wav('concat_file3.wav', 48000, .25, [.7])
wrong_rate = wav('concat_file4.wav', 44100, .25, [.1])

with sync_playwright() as playwright:
    browser = launch(playwright)
    page = browser.new_page(viewport={'width': 1360, 'height': 960})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.on('dialog', lambda dialog: dialog.accept())
    mount(page)

    def state():
        return page.evaluate('AudioAnnotatorV2.inspect()')

    def await_frames(frames):
        page.wait_for_function('(n) => AudioAnnotatorV2.inspect().meta?.frames === n', arg=frames, timeout=30000)

    # Browser file pickers now accept multiple files; initial order is natural,
    # independent of OS/FileList iteration order.
    page.locator('#fileInput').set_input_files([str(second), str(first)])
    page.locator('#audioChoiceDialog').wait_for(state='visible')
    names = page.locator('#audioFileList strong').all_text_contents()
    assert names[0].endswith('concat_file2.wav') and names[1].endswith('concat_file10.flac'), names
    bars = page.locator('#audioFileList .audio-file-bar').evaluate_all('nodes => nodes.map(n => parseFloat(n.style.width))')
    assert bars[0] < bars[1] and bars[1] == 100, bars
    assert '00:01.250' in page.locator('#audioChoiceSummary').inner_text()
    # Enter on the dialog defaults to Replace, which concatenates the new files.
    page.keyboard.press('Enter')
    await_frames(60000)
    assert state()['files'] == [first.name, second.name]
    assert state()['meta']['channels'] == 2
    assert len(state()['meta']['parts']) == 2
    assert page.locator('#audioParts button').count() == 2
    # Native samples must cross WAV -> FLAC with no missing or duplicated frame.
    around = page.evaluate('AudioAnnotatorV2.readNativeSamples(23996, 10, 0)')
    assert np.allclose(around[:4], .25, atol=.0001), around
    assert np.allclose(around[4:], -.5, atol=.0001), around
    missing = page.evaluate('AudioAnnotatorV2.readNativeSamples(24000, 10, 1)')
    assert not any(missing), missing  # channel 2 is absent in the FLAC segment
    averaged = page.evaluate('AudioAnnotatorV2.readNativeSamples(23998, 5, -1)')
    assert np.allclose(averaged[:2], .375, atol=.0001)
    assert np.allclose(averaged[2:], -.5, atol=.0001)

    page.locator('#addPointBtn').click()
    assert state()['markerCount'] == 1
    page.locator('#fileInput').set_input_files(str(third))
    page.locator('#audioChoiceDialog').wait_for(state='visible')
    assert page.locator('#audioFileList .audio-file-row').count() == 3
    page.locator('#audioConcatBtn').click()
    await_frames(72000)
    assert state()['files'] == [first.name, second.name, third.name]
    assert state()['markerCount'] == 1, 'Appending in original order should retain existing annotation times'
    assert np.allclose(page.evaluate('AudioAnnotatorV2.readNativeSamples(59998, 5, 0)'),
                       [-.5, -.5, .7, .7, .7], atol=.0001)

    # The x button only removes from the proposed list, never deletes a file.
    page.locator('#fileInput').set_input_files([str(third), str(first)])
    page.locator('#audioChoiceDialog').wait_for(state='visible')
    current = state()['files'][:]
    page.locator('#audioFileList .audio-file-row').last.locator('button[title="Remove from operation"]').click()
    assert page.locator('#audioFileList .audio-file-row').count() == 4
    page.locator('#audioCancelBtn').click()
    assert state()['files'] == current
    assert state()['markerCount'] == 1

    # Incompatible rates are rejected before loading, without destroying state.
    page.locator('#fileInput').set_input_files([str(first), str(wrong_rate)])
    page.locator('#audioChoiceDialog').wait_for(state='visible')
    assert page.locator('#audioConcatBtn').is_disabled()
    assert page.locator('#audioReplaceBtn').is_disabled()
    assert 'Sample rates differ' in page.locator('#audioChoiceError').inner_text()
    page.locator('#audioCancelBtn').click()
    assert state()['files'] == current

    # Replace drops prior source/markers. Enter also defaults to Replace when
    # there is already a recording, rather than unintentionally appending.
    page.locator('#fileInput').set_input_files(str(third))
    page.locator('#audioChoiceDialog').wait_for(state='visible')
    page.keyboard.press('Enter')
    await_frames(12000)
    assert state()['files'] == [third.name]
    assert state()['markerCount'] == 0
    assert page.locator('#audioPartsPanel').is_hidden()

    # Playback worker should schedule continuous buffers and advance its clock.
    page.locator('#playPauseBtn').click()
    page.wait_for_function('AudioAnnotatorV2.inspect().playing', timeout=30000)
    page.wait_for_function('AudioAnnotatorV2.inspect().scheduledNodes > 0', timeout=30000)
    page.wait_for_function('AudioAnnotatorV2.inspect().cursor > 0.01', timeout=30000)
    page.locator('#playPauseBtn').click()
    assert not errors, errors
    result = {'passed': True, 'original_order': names, 'durations_percent': bars,
              'concat_crossing': around, 'missing_channel': missing, 'page_errors': errors}
    (OUT / 'concatenation-results.json').write_text(json.dumps(result, indent=2))
    print('CONCATENATION PASS: natural order, durations, Enter/Cancel/Replace, '
          'multi-file native samples, missing channel, retained markers, playback', flush=True)
    browser.close()
