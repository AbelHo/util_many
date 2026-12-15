/* Run: node --test tests/audio_annotator_v2/audio_export_test.cjs
   Encodes WAV and FLAC with the inline worker's exporter, then opens each
   result with the app's own decoders and compares the samples. */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { File } = require('node:buffer');
const { webcrypto } = require('node:crypto');

const html = fs.readFileSync(require('node:path').resolve(__dirname, '../../audio_annotatorv2.html'), 'utf8');
const script = html.match(/<script id="audio-worker" type="text\/plain">([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'Worker source exists');

function worker() {
    const pending = new Map();
    const context = vm.createContext({
        File, Blob, performance, crypto: webcrypto, TextEncoder, indexedDB: undefined, setTimeout, clearTimeout, console,
        postMessage(message) {
            if (message.event) return;
            const pair = pending.get(message.id);
            if (!pair) return;
            pending.delete(message.id);
            message.error ? pair.reject(new Error(message.error)) : pair.resolve(message.result);
        },
        self: {},
    });
    vm.runInContext(script, context, { filename: 'audio-annotator-worker.js' });
    let id = 0;
    const send = (type, params) => new Promise((resolve, reject) => {
        const messageId = ++id;
        pending.set(messageId, { resolve, reject });
        context.self.onmessage({ data: type === 'init' ? { id: messageId, type, file: params } : { id: messageId, type, params } });
    });
    return { send };
}
// 24-bit three-channel WAV with distinct tones per channel.
const rate = 48000, frames = 600000;
const tone = (c, i) => .6 * Math.sin(2 * Math.PI * (300 + 700 * c) * i / rate) + .1 * Math.sin(i * .37 * (c + 1));
function makeWav24(name, channels = 3) {
    const buffer = Buffer.alloc(44 + frames * channels * 3);
    buffer.write('RIFF', 0); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVEfmt ', 8);
    buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(channels, 22); buffer.writeUInt32LE(rate, 24);
    buffer.writeUInt32LE(rate * channels * 3, 28); buffer.writeUInt16LE(channels * 3, 32); buffer.writeUInt16LE(24, 34);
    buffer.write('data', 36); buffer.writeUInt32LE(frames * channels * 3, 40);
    for (let i = 0; i < frames; i++)
        for (let c = 0; c < channels; c++) buffer.writeIntLE(Math.round(tone(c, i) * 8388607), 44 + (i * channels + c) * 3, 3);
    return new File([buffer], name);
}
// What the page does: header, then every chunk in order.
async function exportFile(w, params, name) {
    const { header } = await w.send('exportHeader', params), parts = [header];
    const { chunk } = await w.send('exportInfo');
    let clipped = 0;
    for (let index = 0; index * chunk < params.end - params.start; index++) {
        const r = await w.send('exportChunk', { ...params, index });
        parts.push(r.bytes); clipped += r.clipped;
    }
    return { file: new File(parts, name), clipped };
}
async function readAll(w, start, count, channel) {
    const out = new Float32Array(count);
    for (let at = 0; at < count; at += 65536) out.set(await w.send('read', { start: start + at, count: Math.min(65536, count - at), channel }), at);
    return out;
}
function maxDiff(a, b) { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; }

test('original-format info, exact WAV copies and every encoder round-trip through the app decoders', async () => {
    const src = worker(), file = makeWav24('field.wav');
    const meta = await src.send('init', file);
    assert.equal(meta.frames, frames);
    const info = await src.send('exportInfo');
    assert.deepEqual({ ...info.original }, { container: 'wav', code: 1, bits: 24, channels: 3 });
    const start = 12345, end = frames - 777, count = end - start;
    const originals = [];
    for (let c = 0; c < 3; c++) originals.push(await readAll(src, start, count, c));

    // Exact byte copy of channels 0 and 2 (multi-chunk, odd frame count).
    const raw = await exportFile(src, { start, end, channels: [0, 2], mix: false, processed: false, raw: true, format: { container: 'wav', code: 1, bits: 24 } }, 'raw.wav');
    let out = worker(), m = await out.send('init', raw.file);
    assert.equal(m.frames, count); assert.equal(m.channels, 2); assert.equal(m.bits, 24); assert.equal(raw.file.size % 2, 0, 'RIFF word aligned');
    assert.equal(maxDiff(await readAll(out, 0, count, 0), originals[0]), 0);
    assert.equal(maxDiff(await readAll(out, 0, count, 1), originals[2]), 0);

    // Encoders: decoded samples match within the format's step size.
    const cases = [
        [{ container: 'wav', code: 3, bits: 32 }, 0, 'WAVE_FORMAT_EXTENSIBLE float 32'],
        [{ container: 'wav', code: 3, bits: 64 }, 0, 'float 64'],
        [{ container: 'wav', code: 1, bits: 24 }, 0, 'PCM 24'],
        [{ container: 'wav', code: 1, bits: 32 }, 1e-7, 'PCM 32'],
        [{ container: 'wav', code: 1, bits: 16 }, 1 / 32768, 'PCM 16'],
        [{ container: 'wav', code: 1, bits: 8 }, 1 / 128, 'PCM 8'],
        [{ container: 'flac', code: 1, bits: 24 }, 0, 'FLAC 24 (lossless from 24-bit source)'],
        [{ container: 'flac', code: 1, bits: 16 }, 1 / 32768, 'FLAC 16'],
    ];
    for (const [format, tolerance, label] of cases) {
        const r = await exportFile(src, { start, end, channels: [0, 1, 2], mix: false, processed: false, format }, 'x');
        out = worker(); m = await out.send('init', r.file);
        assert.equal(m.frames, count, label + ' frames'); assert.equal(m.channels, 3, label + ' channels'); assert.equal(m.bits, format.bits, label + ' bits');
        for (let c = 0; c < 3; c++) {
            const d = maxDiff(await readAll(out, 0, count, c), originals[c]);
            assert.ok(d <= tolerance + 1e-12, label + ' channel ' + c + ' differs by ' + d);
        }
        if (format.container === 'flac') assert.ok(r.file.size < count * 3 * format.bits / 8 * .9, label + ' compresses: ' + r.file.size);
    }

    // Mono mix of channels 1 and 2, 16-bit with dither: average within dither + step.
    const mix = await exportFile(src, { start, end, channels: [1, 2], mix: true, processed: false, dither: true, format: { container: 'wav', code: 1, bits: 16 } }, 'mix.wav');
    out = worker(); m = await out.send('init', mix.file);
    assert.equal(m.channels, 1);
    const mixed = await readAll(out, 0, count, 0);
    for (let i = 0; i < count; i += 101) assert.ok(Math.abs(mixed[i] - (originals[1][i] + originals[2][i]) / 2) <= 1.5 / 32768, 'mix at ' + i);

    // Processed export follows the audio filter and noise reduction.
    await src.send('setFilter', { high: null, low: 2000, nr: { scope: 'all', profile: 'auto', profileStart: 0, profileEnd: frames, percentile: .5, fft: 0, reduction: 12,
        sensitivity: 3, method: 'subtract', freqSmooth: 2, timeSmooth: 1, bandLow: null, bandHigh: null, output: 'clean', adaptiveWindow: 10 } });
    const processed = await exportFile(src, { start, end: start + 100000, channels: [0], mix: false, processed: true, format: { container: 'flac', code: 1, bits: 24 } }, 'p.flac');
    out = worker(); m = await out.send('init', processed.file);
    const filtered = await src.send('readFiltered', { start, count: 65536, channel: 0 }), decoded = await out.send('read', { start: 0, count: 65536, channel: 0 });
    assert.ok(maxDiff(decoded, filtered) <= 1 / 8388608 + 1e-9, 'processed export equals what is shown and heard');

    // A raw copy is refused for processed audio, and bad ranges are refused.
    await assert.rejects(src.send('exportHeader', { start, end, channels: [0], processed: true, raw: true, format: { container: 'wav', code: 1, bits: 24 } }), /exact copy/);
    await assert.rejects(src.send('exportHeader', { start: 10, end: 5, channels: [0], format: { container: 'wav', code: 3, bits: 32 } }), /time range/);
    await assert.rejects(src.send('exportHeader', { start: 0, end: 10, channels: [0, 1, 2], format: { container: 'flac', code: 1, bits: 32 } }), /FLAC/);
});

test('clipping is counted for integer formats and float keeps values above full scale', async () => {
    // Processed audio can exceed full scale; a synthetic source stands in for it.
    const t = new Function('postMessage', 'self', 'performance', 'setTimeout', script + '\nreturn { setSource: v => source = v, exportChunk };')(() => {}, {}, { now: () => 0 }, setTimeout);
    t.setSource({ sampleRate: 48000, frames: 1000, channels: 1, async read(start, count) { return Float32Array.from({ length: count }, (_, i) => (start + i) % 10 === 0 ? 1.5 : .25); } });
    const pcm = await t.exportChunk({ start: 0, end: 1000, channels: [0], format: { container: 'wav', code: 1, bits: 16 }, index: 0 });
    assert.equal(pcm.clipped, 100);
    assert.equal(new DataView(pcm.bytes.buffer).getInt16(0, true), 32767);
    const float = await t.exportChunk({ start: 0, end: 1000, channels: [0], format: { container: 'wav', code: 3, bits: 32 }, index: 0 });
    assert.equal(float.clipped, 0); assert.equal(float.peak, 1.5);
    assert.equal(new DataView(float.bytes.buffer).getFloat32(0, true), 1.5);
});

test('RF64 header for exports larger than 4 GiB', () => {
    const t = new Function('postMessage', 'self', 'performance', 'setTimeout', script + '\nreturn { setSource: v => source = v, exportHeader };')(() => {}, {}, { now: () => 0 }, setTimeout);
    t.setSource({ sampleRate: 48000, frames: 2 ** 30, channels: 2 });
    const { header, dataBytes } = t.exportHeader({ start: 0, end: 2 ** 30, channels: [0, 1], format: { container: 'wav', code: 3, bits: 32 } });
    const d = new DataView(header.buffer), tag = at => String.fromCharCode(...header.subarray(at, at + 4));
    assert.equal(tag(0), 'RF64'); assert.equal(d.getUint32(4, true), 0xffffffff); assert.equal(tag(12), 'ds64');
    assert.equal(Number(d.getBigUint64(28, true)), 2 ** 33); assert.equal(dataBytes, 2 ** 33);
    assert.equal(Number(d.getBigUint64(36, true)), 2 ** 30);
    assert.equal(tag(header.length - 8), 'data'); assert.equal(d.getUint32(header.length - 4, true), 0xffffffff);
    const small = t.exportHeader({ start: 0, end: 1000, channels: [0], format: { container: 'wav', code: 1, bits: 16 } });
    assert.equal(String.fromCharCode(...small.header.subarray(0, 4)), 'RIFF'); assert.equal(small.header.length, 44);
});
