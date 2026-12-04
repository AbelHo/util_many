/* Run: node --test tests/audio_annotator_v2/annotation_formats_test.cjs
   Optional real Raven Pro fixture: AUDIO_TEST_RAVEN=/path/to/your.Table.1.selections.txt */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { crc32 } = require('node:zlib');
const { File } = require('node:buffer');

const html = fs.readFileSync(path.resolve(__dirname, '../../audio_annotatorv2.html'), 'utf8');
const extract = (start, end) => {
    const a = html.indexOf(start), b = html.indexOf(end, a + start.length);
    assert.ok(a > 0 && b > a, 'code markers present: ' + start);
    return html.slice(a, b);
};
const code = [
    extract('function cleanText(value', '// Bulk operations keep'),
    extract('// ANNOTATION_MULTI_FILE_IO_START', '// ANNOTATION_MULTI_FILE_IO_END'),
    extract('async function* audacityLines(input', 'async function parseAudacityLabels(text'),
    extract('function* audacityExportRows(', '// AUDACITY_LABEL_IO_END'),
    extract('const csvHeader = ', '// Import keyword suggestions'),
    extract('async function applyImportedAnnotations(data', 'async function importFile(file)'),
    extract('function audacityPerRecording(markers)', 'function downloadBlob(blob, filename)'),
    extract('function* jsonExportRows(', 'function chooseCSVEncoding()'),
].join('\n') + `\nthis.formats = { recordingParts, partAtTime, matchRecording, suggestedAudacityPart,
    ravenTableHeader, parseRavenSelectionTable, exportRavenSelectionTable,
    annotationHeaderText, rebaseAudacityMarkers, audacityPerRecording, zipStoredFiles, rebaseDocumentMarkers,
    exportCSV, parseImport, parseCSV, parseLargeAnnotationJSON, applyImportedAnnotations, normalizeMarker, annotationExportLabel, exportAudacityLabels, discoverBracketTags, applyBracketTags, zipAudacityRecordings, buildAnnotationBlob, jsonExportRows };`;

function harness(names = ['alpha.wav', 'beta.flac'], seconds = [4, 5], channels = [2, 1], rate = 48000) {
    const parts = [], files = names.map(name => ({ name, size: 1000, lastModified: 1 }));
    let total = 0;
    for (let i = 0; i < names.length; i++) {
        parts.push({ name: names[i], start: total, duration: seconds[i], channels: channels[i] });
        total += seconds[i];
    }
    const app = { meta: { parts, sampleRate: rate, channels: Math.max(...channels),
        duration: total, frames: Math.round(total * rate) }, files, file: files[0],
        loadEpoch: 1, importSerial: 1, tags: new Map(), markers: new Map(), importSources: new Map() };
    let nextId = 0;
    const ctx = vm.createContext({ app, MAX_MARKERS: 1_000_000,
        MAX_IMPORT_BYTES: 256 * 1048576, uid: () => 'test' + ++nextId,
        status: () => {}, yieldUI: async () => {}, checkImport: () => {},
        importTagPlan: () => ({ baseTag: null, rules: [], definitions: new Map() }),
        transactSnapshot: (markers, tags, _selection, _replace, sources) => {
            app.markers = markers;
            app.tags = tags;
            app.importSources = sources;
        },
        $: () => ({ value: 0 }), TextDecoder,
        tagColor: () => '#123456', tagDefinition: key => ({ name: key, color: '#123456', alpha: .8 }), clamp: (n, a, b) => Math.max(a, Math.min(b, n)),
        audacityBounds(m) {
            if (m.type === 'point' && m.frequency != null) return [m.frequency, m.frequency];
            return [m.freqMin, m.freqMax];
        }, Blob, TextEncoder, Uint32Array, Map, Set, Date, console });
    vm.runInContext(code, ctx, { filename: 'audio-annotator-formats.js' });
    return { app, ctx, f: ctx.formats };
}

function row(begin, end, file, offset, label, channel = '1', low = '100', high = '200') {
    return [1, 'Spectrogram 1', channel, begin, end, low, high, file,
        'C:\\archive\\' + file, offset, 150, end - begin, label].join('\t');
}
const headers = ['Selection', 'View', 'Channel', 'Begin Time (s)', 'End Time (s)',
    'Low Freq (Hz)', 'High Freq (Hz)', 'Begin File', 'Begin Path',
    'File Offset (s)', 'Peak Freq (Hz)', 'Delta Time (s)', 'Notes'].join('\t');

test('Raven uses filename + file offset even when original Raven timeline has gaps', async () => {
    const { app, ctx, f } = harness();
    const original = [headers,
        row(3001, 3002, 'BETA.WAV', 2, 'beta label', '1'),
        row(10, 11, 'ALPHA.WAV', 1, 'alpha label', '2'),
        row(9200, 9201, 'missing.wav', 10, 'unloaded label'), ''].join('\r\n');
    assert.equal(f.ravenTableHeader(original), true);
    const parsed = await f.parseRavenSelectionTable(original);
    assert.equal(parsed.markers.length, 2);
    assert.equal(parsed.skippedRows, 1);
    assert.equal(parsed.markers[0].start, 6);
    assert.equal(parsed.markers[0].channel, 0);
    assert.equal(parsed.markers[1].start, 1);
    assert.equal(parsed.markers[1].channel, 1);
    assert.equal(parsed.markers[0].raven.peakFrequency, 150);
    assert.match(parsed.markers[0].raven.beginPath, /archive/);

    const exported = f.exportRavenSelectionTable(parsed.markers);
    assert.ok(exported.startsWith(headers + '\r\n'));
    assert.ok(exported.includes('beta.flac'));
    const reread = await f.parseRavenSelectionTable(exported);
    assert.deepEqual(Array.from(reread.markers, m => [m.start, m.end, m.channel, m.label]),
        Array.from(parsed.markers, m => [m.start, m.end, m.channel, m.label]));

    // Rename/convert: WAV and FLAC stems match, but duplicate stems cannot be guessed.
    assert.equal(f.matchRecording('BETA.WAV').index, 1);
    app.files = [{ name: 'beta.wav' }, { name: 'BETA.flac' }];
    assert.equal(f.matchRecording('beta.aif').ambiguous, true);
});

test('Raven validates corrupted tables, supports all-channel, and preserves custom columns', async () => {
    const { f } = harness();
    const header = headers + '\tCall Type';
    const input = header + '\n' + row(1, 2, 'alpha.wav', 1, 'trill', '1-2') + '\tType A\n';
    const parsed = await f.parseRavenSelectionTable(input);
    assert.equal(parsed.markers.length, 2);
    assert.equal(parsed.markers[1].channel, 1);
    assert.equal(parsed.markers[0].raven.extras['Call Type'], 'Type A');
    const exported = f.exportRavenSelectionTable(parsed.markers);
    assert.match(exported, /Call Type/);
    assert.match(exported, /Type A/);
    await assert.rejects(f.parseRavenSelectionTable(input.replace('\t1-2\t', '\t3\t')), /channel/);
    await assert.rejects(f.parseRavenSelectionTable(input.replace('\tType A\n', '\tType A\textra\n')), /expected/);
    await assert.rejects(f.parseRavenSelectionTable(input.replace('\t100\t200\t', '\tNaN\t200\t')), /Freq/);
    await assert.rejects(f.parseRavenSelectionTable(header + '\n' + row(1, 2, 'absent.wav', 1, 'x') + '\tvalue\n'), /No Raven selections match/);
});

test('Raven End File protects selections spanning a recording join', async () => {
    const { f } = harness();
    const crossing = headers + '\tEnd File\n' +
        row(100, 100.4, 'alpha.wav', 3.8, 'cross-boundary') + '\tbeta.flac\n';
    const imported = await f.parseRavenSelectionTable(crossing);
    assert.ok(Math.abs(imported.markers[0].start - 3.8) < 1e-6);
    assert.ok(Math.abs(imported.markers[0].end - 4.2) < 1e-6);
    const exported = f.exportRavenSelectionTable(imported.markers);
    assert.match(exported.split('\n')[0], /End File/);
    assert.equal((await f.parseRavenSelectionTable(exported)).markers.length, 1);
    await assert.rejects(f.parseRavenSelectionTable(crossing.replace('beta.flac', 'missing.wav')),
        /crosses file boundaries/);
});

test('Cornell minimal two-column Raven selection tables are recognized', async () => {
    const { f } = harness();
    const text = 'Begin Time (s)\tEnd Time (s)\r\n1.5\t1.75\r\n';
    assert.equal(f.ravenTableHeader(text), true);
    const parsed = await f.parseRavenSelectionTable(text);
    assert.equal(parsed.markers.length, 1);
    assert.equal(parsed.markers[0].start, 1.5);
    assert.equal(parsed.markers[0].channel, null);
    assert.equal(parsed.markers[0].type, 'time_range');
});

test('Raven TSV accepts Excel-style UTF-16LE BOM and Windows line endings', async () => {
    const { f } = harness();
    const contents = headers + '\r\n' + row(1, 1.5, 'alpha.wav', 1, '多声道') + '\r\n';
    const file = new File([Buffer.from('\uFEFF' + contents, 'utf16le')], 'annotations.selections.txt');
    assert.equal(f.ravenTableHeader(await f.annotationHeaderText(file)), true);
    const imported = await f.parseRavenSelectionTable(file);
    assert.equal(imported.markers.length, 1);
    assert.equal(imported.markers[0].label, '多声道');
});

test('Audacity filename matching, per-file offset mapping, and boundary splits', () => {
    const { f } = harness(['rec2.WAV', 'rec10.wav'], [2, 3], [2, 1]);
    assert.equal(f.suggestedAudacityPart('rec10.wav.labels.txt'), 1);
    assert.equal(f.suggestedAudacityPart('rec2.labels.txt'), 0);
    assert.equal(f.suggestedAudacityPart('notes.labels.txt'), -1);
    const original = [f.normalizeMarker({ type: 'time_range', start: .5, end: 1.5, label: 'interval' })];
    const shifted = f.rebaseAudacityMarkers(original, 1);
    assert.deepEqual([shifted[0].start, shifted[0].end], [2.5, 3.5]);
    assert.deepEqual([original[0].start, original[0].end], [.5, 1.5]);
    assert.throws(() => f.rebaseAudacityMarkers([f.normalizeMarker({
        type: 'time_range', start: 1, end: 4, label: 'overlong' })], 0), /extends past/);
    const cross = [f.normalizeMarker({ type: 'frequency_range', start: 1.75, end: 2.25,
        freqMin: 30, freqMax: 80, label: 'boundary' })];
    const split = f.audacityPerRecording(cross);
    assert.deepEqual(JSON.parse(JSON.stringify(Array.from(split, p => p.markers.map(m => [m.start, m.end])))),
        [[[1.75, 2]], [[0, .25]]]);
});

test('ZIP of Audacity per-file text contains standard local headers and correct file bytes', async () => {
    const { f } = harness();
    const zip = f.zipStoredFiles([{ name: 'one.wav.labels.txt', text: '0\t1\tABC\n' },
        { name: 'two.flac.labels.txt', text: '2\t3\tDolphin 🐬\n' }]);
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.equal(bytes.readUInt32LE(0), 0x04034b50);
    assert.equal(bytes.readUInt16LE(6), 0x0800);
    assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50);
    assert.equal(bytes.readUInt16LE(bytes.length - 22 + 10), 2);
    assert.ok(bytes.includes(Buffer.from('two.flac.labels.txt')));
    assert.ok(bytes.includes(Buffer.from('Dolphin 🐬')));
    let pos = 0;
    for (const entry of [{ name: 'one.wav.labels.txt', text: '0\t1\tABC\n' },
        { name: 'two.flac.labels.txt', text: '2\t3\tDolphin 🐬\n' }]) {
        assert.equal(bytes.readUInt32LE(pos), 0x04034b50);
        const dataSize = bytes.readUInt32LE(pos + 18);
        const nameSize = bytes.readUInt16LE(pos + 26);
        const textStart = pos + 30 + nameSize;
        assert.equal(bytes.subarray(pos + 30, textStart).toString(), entry.name);
        assert.equal(bytes.subarray(textStart, textStart + dataSize).toString(), entry.text);
        assert.equal(bytes.readUInt32LE(pos + 14), crc32(Buffer.from(entry.text)));
        pos = textStart + dataSize;
    }
    assert.equal(bytes.readUInt32LE(pos), 0x02014b50);
});

test('JSON and CSV remap annotation offsets after reordering, preserving Raven metadata', async () => {
    const { app, ctx, f } = harness();
    const original = {
        schema: 'audio-annotator-v2', version: 1,
        meta: { filename: 'beta.flac', duration: 9, sampleRate: 48000, frames: 432000,
            playlist: [{ filename: 'beta.flac', start: 0, duration: 5 },
                { filename: 'alpha.wav', start: 5, duration: 4 }] },
        tags: [], sources: [{ id: 's1', filename: 'source.Table.1.selections.txt',
            mode: 'stack', visible: false }], markers: [{ id: 'one', type: 'time_range', start: 1, end: 2,
            label: 'Raven', tag: '', color: '#69df98', alpha: .75,
            sourceId: 's1',
            recordingFile: 'beta.flac', fileOffsetSeconds: 1,
            raven: { view: 'Spectrogram 1', beginPath: 'C:\\beta.flac',
                peakFrequency: 440, extras: { Call: 'whistle' } } }],
    };
    const parsed = await f.parseImport(JSON.stringify(original), 'json');
    assert.equal(parsed.markers[0].start, 5);
    assert.equal(parsed.markers[0].raven.extras.Call, 'whistle');
    assert.equal(parsed.sources[0].mode, 'stack');
    assert.equal(parsed.sources[0].visible, false);
    // Use the exact CSV exporter, with metadata and per-recording provenance.
    ctx.exportObject = () => original;
    const csv = f.exportCSV();
    const csvParsed = await f.parseImport(csv, 'csv');
    assert.equal(csvParsed.markers[0].start, 5);
    assert.equal(csvParsed.markers[0].raven.extras.Call, 'whistle');
    // Valid legacy documents (no per-marker recording_file fields) still use the playlist.
    delete original.markers[0].recordingFile;
    delete original.markers[0].fileOffsetSeconds;
    const legacy = await f.parseImport(JSON.stringify(original), 'json');
    assert.equal(legacy.markers[0].start, 5);
    assert.equal(legacy.markers[0].end, 6);
});

test('JSON/CSV preserves intervals crossing unchanged joins, rejects changed joins', () => {
    const { f } = harness();
    const doc = { meta: { filename: 'alpha.wav', duration: 9, playlist: [
        { filename: 'alpha.wav', start: 0, duration: 4 },
        { filename: 'beta.flac', start: 4, duration: 5 }] },
        markers: [{ type: 'time_range', start: 3.8, end: 4.2,
            recordingFile: 'alpha.wav', fileOffsetSeconds: 3.8 }] };
    const unchanged = f.rebaseDocumentMarkers(doc);
    assert.ok(Math.abs(unchanged.markers[0].end - 4.2) < 1e-6);
    const reordered = harness(['beta.flac', 'alpha.wav'], [5, 4], [1, 2]);
    assert.throws(() => reordered.f.rebaseDocumentMarkers(doc), /outside|changed file boundary/);
});

test('JSON/CSV Replace restores independent source groups, stack mode and visibility', async () => {
    const { app, f } = harness();
    const backup = { schema: 'audio-annotator-v2', version: 1,
        meta: { filename: 'alpha.wav', duration: 9, playlist: [
            { filename: 'alpha.wav', start: 0, duration: 4 },
            { filename: 'beta.flac', start: 4, duration: 5 }] },
        tags: [], sources: [
            { id: 'hidden', filename: 'old-raven.txt', mode: 'stack', visible: false },
            { id: 'shown', filename: 'old-audacity.txt', mode: 'merge', visible: true }],
        markers: [
            { id: 'm1', sourceId: 'hidden', type: 'point', start: .5, end: .5, label: 'A' },
            { id: 'm2', sourceId: 'shown', type: 'point', start: 5, end: 5, label: 'B' }],
    };
    const data = await f.parseImport(JSON.stringify(backup), 'json');
    await f.applyImportedAnnotations(data, 'json', { mode: 'replace', tagPlan: {} }, 1, 1, 'backup.json');
    assert.equal(app.importSources.size, 2);
    const sources = [...app.importSources.values()];
    assert.equal(sources.find(s => s.filename === 'old-raven.txt').visible, false);
    assert.equal(sources.find(s => s.filename === 'old-raven.txt').mode, 'stack');
    assert.equal(sources.find(s => s.filename === 'old-audacity.txt').mode, 'merge');
    assert.equal(new Set([...app.markers.values()].map(m => m.sourceId)).size, 2);
});

test('CSV quoted multiline Unicode, commas, quotes and spreadsheet formulas round-trip', async () => {
    const { ctx, f } = harness();
    const label = 'First line, "quoted"\nSecond\t🐬 =SUM(1+2)';
    const exported = { schema: 'audio-annotator-v2', version: 1,
        meta: { filename: 'alpha.wav', duration: 9 }, tags: [], sources: [],
        markers: [{ id: 'marker', type: 'point', start: 1.2, end: 1.2, label,
            tag: '', tagName: '', color: '#abcdef', alpha: .75,
            recordingFile: 'alpha.wav', fileOffsetSeconds: 1.2 }] };
    ctx.exportObject = () => exported;
    const csv = f.exportCSV();
    assert.match(csv, /''?First line/);
    const restored = await f.parseImport(csv, 'csv');
    assert.equal(restored.markers[0].label, label);
    assert.equal(restored.markers[0].id, 'marker');
});


test('Audacity and Raven use live display names, optional brackets, and preserve source labels', () => {
    const { app, f } = harness();
    app.tags.set('c', { name: 'Click 🐬', color: '#123456', alpha: .8 });
    const tagged = f.normalizeMarker({ type: 'time_range', start: 1, end: 2,
        tag: 'c', label: 'Echolocation', channel: 0,
        raven: { labelColumn: 'Annotation', extras: { Annotation: 'original', Species: 'Dolphin' } } });
    const untagged = f.normalizeMarker({ type: 'point', start: 2.5, label: 'Boat noise' });
    const emptyLabel = { ...tagged, label: '' };
    const yes = { include: true, brackets: true }, bare = { include: true, brackets: false },
        no = { include: false, brackets: true };
    assert.equal(f.annotationExportLabel(tagged, yes), '[Click 🐬] Echolocation');
    assert.equal(f.annotationExportLabel(tagged, bare), 'Click 🐬 Echolocation');
    assert.equal(f.annotationExportLabel(tagged, no), 'Echolocation');
    assert.equal(f.annotationExportLabel(untagged, yes), 'Boat noise');
    assert.equal(f.annotationExportLabel(emptyLabel, yes), '[Click 🐬]');
    assert.equal(f.annotationExportLabel({ ...tagged, tag: 'unknown' }, yes), '[unknown] Echolocation');
    assert.equal(f.exportAudacityLabels([tagged, untagged], true, false, true, yes),
        '1\t2\t[Click 🐬] Echolocation\n2.5\t2.5\tBoat noise\n');
    const perFile = f.audacityPerRecording([{ ...tagged, start: 3.5, end: 4.5 }]);
    assert.equal(f.exportAudacityLabels(perFile[0].markers, false, false, true, bare),
        '3.5\t4\tClick 🐬 Echolocation\n');
    assert.equal(f.exportAudacityLabels(perFile[1].markers, false, false, true, bare),
        '0\t0.5\tClick 🐬 Echolocation\n');
    for (const [opts, expected] of [[yes, '[Click 🐬] Echolocation'], [bare, 'Click 🐬 Echolocation'], [no, 'Echolocation']]) {
        const [head, row] = f.exportRavenSelectionTable([tagged], opts).trimEnd().split('\r\n');
        const cells = row.split('\t'), columns = head.split('\t');
        assert.equal(cells[columns.indexOf('Notes')], expected);
        assert.equal(cells[columns.indexOf('Annotation')], expected);
        assert.equal(cells[columns.indexOf('Species')], 'Dolphin');
    }
    app.tags.get('c').name = 'Renamed\nclick';
    assert.throws(() => f.exportAudacityLabels([tagged], true, false, true, yes), /tabs\/newlines/);
    assert.equal(f.exportAudacityLabels([tagged], true, true, true, yes), '1\t2\t[Renamed click] Echolocation\n');
    assert.equal(tagged.label, 'Echolocation');
    assert.equal(tagged.raven.extras.Annotation, 'original');
});


test('raw and spreadsheet-safe CSV both round-trip exact labels, including genuine apostrophes', async () => {
    const { f, ctx } = harness();
    const label = "'=SUM(1,2)\r\n🐬 \"quoted\"";
    ctx.exportObject = () => ({
        schema: 'audio-annotator-v2', version: 1,
        meta: { filename: 'alpha.wav', duration: 9 },
        tags: [], sources: [], markers: [{ id: '001', type: 'point', start: 1, end: 1,
            label, tag: '', tagName: '', color: '#123456', alpha: .8, createdAt: 'date',
            recordingFile: 'alpha.wav', fileOffsetSeconds: 1,
            startSample: 48000, endSample: 48000, fileOffsetSamples: 48000 }]
    });
    for (const safe of [false, true]) {
        const csv = f.exportCSV(safe, {startSample: true}), rows = await f.parseCSV(csv);
        assert.equal(rows[2][10], (safe ? "'" : '') + label);
        assert.equal(rows[2][1], safe ? "'001" : '001');
        assert.equal(rows[2][20], '48000');
        assert.equal(rows[0].length, 21);
        assert.equal(rows[0][20], 'start_sample');
        const defaults = await f.parseCSV(f.exportCSV(safe));
        assert.equal(defaults[0].length, 20);
        assert.equal(defaults[2].length, 20);
        const parsed = await f.parseImport(csv, 'csv');
        assert.equal(parsed.markers[0].label, label);
        assert.equal(parsed.markers[0].id, '001');
    }
});

test('large native JSON and CSV parser handles quotes and Unicode across chunks', async () => {
    const { f } = harness();
    const original = { meta: { nested: ['a', 1] }, markers: [
        { id: 'one', label: 'x'.repeat(2359292) + '"🐬\n' },
        { id: 'two', label: 'escaped\\text' }], z: 'end' };
    assert.deepEqual(JSON.parse(JSON.stringify(await f.parseLargeAnnotationJSON(JSON.stringify(original)))), original);
    const csv = '"' + 'x'.repeat(2359294) + '""🐬","last"\r\n"a","b"';
    const rows = await f.parseCSV(csv);
    assert.equal(rows[0][0], 'x'.repeat(2359294) + '"🐬');
    assert.deepEqual(Array.from(rows[1]), ['a', 'b']);
    for (const bad of ['{"markers":[{},]}', '{"markers":[{}],"x":1,}', '{"markers":[{}]}xxx', '{"markers":[],"markers":[]}'])
        await assert.rejects(f.parseLargeAnnotationJSON(bad), /Malformed/);
    await assert.rejects(f.parseCSV('"broken'), /Unterminated/);
});

test('bracket discovery reuses display-name matches and extracts only checked leading prefixes', async () => {
    const { app, f } = harness();
    app.tags.set('c', { name: 'Click', color: '#123456', alpha: .8 });
    const data = { tags: new Map(), markers: [
        { id: 'a', label: '[Click]  whistle', tag: '' },
        { id: 'b', label: '[Noise] background', tag: '' },
        { id: 'c', label: '[Click]', tag: '' },
        { id: 'd', label: 'inside [Click]', tag: '' },
        { id: 'e', label: '[Click] existing', tag: 'existing' }
    ] };
    const found = await f.discoverBracketTags(data, 1, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(found.map(x => [x.name, x.key, x.count, x.checked]))),
        [['Click', 'c', 2, true], ['Noise', 'Noise', 1, true]]);
    await f.applyBracketTags(data, new Map([['Click', 'c']]), 1, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(data.markers.map(m => [m.tag, m.label]))),
        [['c', ' whistle'], ['', '[Noise] background'], ['c', ''], ['', 'inside [Click]'], ['existing', '[Click] existing']]);
    assert.equal(data.bracketMarkerIds.size, 2);
    assert.equal(data.tags.get('c').name, 'Click');
});

test('fingerprints match renamed files and reject same-name changed content', () => {
    const { f } = harness();
    assert.equal(f.matchRecording('old.wav', [{ name: 'renamed.wav', fingerprint: 'a' }], 'a').index, 0);
    assert.equal(f.matchRecording('old.wav', [{ name: 'old.wav', fingerprint: 'b' }], 'a').mismatch, true);
    assert.equal(f.matchRecording('old.wav', [{ name: 'old.flac', fingerprint: 'b' }], 'a').index, 0);
});


test('chunked Audacity ZIP matches standard ZIP bytes and JSON output preserves rows', async () => {
    const { f } = harness();
    const marker = f.normalizeMarker({ type: 'point', start: 1, label: 'Click 🐬' });
    const blob = await f.zipAudacityRecordings([{ name: 'alpha.wav.labels.txt', markers: [marker] },
        { name: 'beta.flac.labels.txt', markers: [] }], true, false, null, () => {});
    const reference = f.zipStoredFiles([{ name: 'alpha.wav.labels.txt', text: '1\t1\tClick 🐬\n' },
        { name: 'beta.flac.labels.txt', text: '' }]);
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), Buffer.from(await reference.arrayBuffer()));
    const header = { schema: 'audio-annotator-v2', version: 1 };
    const markers = [{ id: '1', label: 'quoted " \n' }, { id: '2', label: '🐬' }];
    const json = await f.buildAnnotationBlob(f.jsonExportRows(header, markers), 'application/json', () => {});
    assert.deepEqual(JSON.parse(await json.text()), { ...header, markers });
});

// The optional genuine Raven table remains outside the repository and is never committed.
test('real user-uploaded Raven selection table imports every matching row', {
    skip: !process.env.AUDIO_TEST_RAVEN,
}, async () => {
    const contents = fs.readFileSync(process.env.AUDIO_TEST_RAVEN, 'utf8');
    const lines = contents.trimEnd().split(/\r\n|\n|\r/);
    const names = [...new Set(lines.slice(1).map(line => line.split('\t')[7]).filter(Boolean))];
    const { f } = harness(names, names.map(() => 4000), names.map(() => 5), 384000);
    const data = await f.parseRavenSelectionTable(contents);
    assert.equal(data.skippedRows, 0);
    assert.equal(data.markers.length, lines.length - 1);
    assert.ok(data.markers.every(m => m.start >= 0));
    const reread = await f.parseRavenSelectionTable(f.exportRavenSelectionTable(data.markers));
    assert.equal(reread.markers.length, data.markers.length);
    for (let i = 0; i < data.markers.length; i++) {
        const a = data.markers[i], b = reread.markers[i];
        assert.ok(Math.abs(a.start - b.start) < 1e-6);
        assert.ok(Math.abs(a.end - b.end) < 1e-6);
        assert.equal(b.channel, a.channel);
        assert.equal(b.label, a.label);
        assert.equal(b.raven.peakFrequency, a.raven.peakFrequency);
    }
});
