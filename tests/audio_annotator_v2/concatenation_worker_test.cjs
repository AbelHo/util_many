/* Run: node --test tests/audio_annotator_v2/concatenation_worker_test.cjs
   Exercises the exact inline browser worker with synthetic WAV recordings. */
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

function makeWav(name, rate, channels) {
    const frames = channels[0].length, count = channels.length;
    const buffer = Buffer.alloc(44 + frames * count * 2);
    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(buffer.length - 8, 4);
    buffer.write('WAVEfmt ', 8);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(count, 22);
    buffer.writeUInt32LE(rate, 24);
    buffer.writeUInt32LE(rate * count * 2, 28);
    buffer.writeUInt16LE(count * 2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(frames * count * 2, 40);
    for (let i = 0; i < frames; i++)
        for (let c = 0; c < count; c++)
            buffer.writeInt16LE(Math.round(channels[c][i] * 32767), 44 + (i * count + c) * 2);
    return new File([buffer], name);
}

function worker() {
    const pending = new Map();
    const context = vm.createContext({
        File, Blob, performance, crypto: webcrypto, TextEncoder, indexedDB: undefined,
        setTimeout, clearTimeout, console,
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
    function send(type, params) {
        const messageId = ++id;
        return new Promise((resolve, reject) => {
            pending.set(messageId, { resolve, reject });
            context.self.onmessage({ data: type === 'init'
                ? { id: messageId, type, file: params }
                : { id: messageId, type, params } });
        });
    }
    return { send };
}

function closeTo(array, expected, tolerance = .0002) {
    assert.equal(array.length, expected.length);
    array.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < tolerance,
        `sample ${i}: ${value} != ${expected[i]}`));
}

test('virtual WAV playlist preserves samples, channels, boundaries, filter, and audio scheduling', async () => {
    const w = worker();
    const files = [
        makeWav('file2.wav', 48000, [Array(128).fill(.25), Array(128).fill(.5)]),
        makeWav('file10.wav', 48000, [Array(96).fill(-.5)]),
        makeWav('file11.wav', 48000, [Array(64).fill(.7), Array(64).fill(-.7), Array(64).fill(.1)]),
    ];
    const before = await w.send('probe', files[1]);
    assert.equal(before.frames, 96);
    const meta = await w.send('init', files);
    assert.equal(meta.frames, 288);
    assert.equal(meta.channels, 3);
    assert.equal(meta.parts.length, 3);
    assert.ok(meta.parts.every(p => p.sampleRate === 48000));
    assert.equal(meta.parts[1].start, 128 / 48000);
    assert.equal(meta.parts[2].start, 224 / 48000);
    closeTo(await w.send('read', { start: 125, count: 7, channel: 0 }),
        [.25, .25, .25, -.5, -.5, -.5, -.5]);
    closeTo(await w.send('read', { start: 125, count: 7, channel: 1 }),
        [.5, .5, .5, 0, 0, 0, 0]);
    closeTo(await w.send('read', { start: 125, count: 7, channel: -1 }),
        [.375, .375, .375, -.5, -.5, -.5, -.5]);
    closeTo(await w.send('read', { start: 221, count: 7, channel: 2 }),
        [0, 0, 0, .1, .1, .1, .1]);

    // No gap, duplication or attenuation in normalized playback when the
    // available physical channel count changes at a part boundary.
    const output = await w.send('audio', { position: 125, frames: 7,
        speed: 1, outputRate: 48000, channels: [0, 1] });
    closeTo(output.data, [.375, .375, .375, -.5, -.5, -.5, -.5]);
    assert.equal(output.next, 132);
    const next = await w.send('audio', { position: output.next, frames: 7,
        speed: 1, outputRate: 48000, channels: [0, 1] });
    closeTo(next.data, Array(7).fill(-.5));
    const slowed = await w.send('audio', { position: 120, frames: 32,
        speed: .5, outputRate: 48000, channels: [0, 1] });
    assert.equal(slowed.data.length, 32);
    assert.equal(slowed.next, 136);
    assert.ok([...slowed.data].every(Number.isFinite));

    const stats = await w.send('stats');
    assert.ok(stats.byteCache <= 8 * 1048576);
    assert.ok(stats.frameCache <= 12 * 1048576);
    await w.send('overview', { channel: 0, fft: 32, remember: false });
    let indexed = false;
    for (let i = 0; i < 40; i++) {
        if ((await w.send('stats')).overviewChannels.includes(0)) { indexed = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(indexed, 'Whole-timeline overview must index across file boundaries');
    await w.send('setFilter', { high: 1000, low: 10000 });
    const filtered = await w.send('readFiltered', { start: 100, count: 200, channel: 0 });
    assert.equal(filtered.length, 200);
    assert.ok([...filtered].every(Number.isFinite));
    await w.send('setFilter', null);
    closeTo(await w.send('read', { start: 125, count: 7, channel: 0 }),
        [.25, .25, .25, -.5, -.5, -.5, -.5]);
});

test('incompatible rates and oversized file count fail atomically before exposing a source', async () => {
    const w = worker();
    const mono = makeWav('a.wav', 48000, [Array(16).fill(.1)]);
    const other = makeWav('b.wav', 44100, [Array(16).fill(.2)]);
    await assert.rejects(w.send('init', [mono, other]), /matching sample rates/);
    await assert.rejects(w.send('init', Array(513).fill(mono)), /512/);
    const meta = await w.send('init', mono);
    assert.equal(meta.channels, 1);
    assert.equal(meta.frames, 16);
    closeTo(await w.send('read', { start: 0, count: 3, channel: 0 }), [.1, .1, .1]);
});

test('WAV to FLAC joins decode correctly when a FLAC fixture is supplied', {
    skip: !process.env.AUDIO_TEST_FLAC,
}, async () => {
    const w = worker(), raw = fs.readFileSync(process.env.AUDIO_TEST_FLAC);
    const flac = new File([raw], 'fixture.flac');
    const inspected = await w.send('probe', flac);
    const wav = makeWav('first.wav', inspected.sampleRate, [Array(256).fill(.25)]);
    const meta = await w.send('init', [wav, flac]);
    assert.equal(meta.parts.length, 2);
    closeTo(await w.send('read', { start: 252, count: 4, channel: 0 }), [.25, .25, .25, .25]);
    const joined = await w.send('read', { start: 252, count: 1024, channel: 0 });
    assert.ok([...joined].every(Number.isFinite));
    assert.ok([...joined.subarray(256 - 252)].some(value => Math.abs(value) > 1e-3),
        'FLAC signal must follow the WAV boundary without empty samples');
    const audio = await w.send('audio', { position: 244, frames: 1024,
        speed: 1, outputRate: inspected.sampleRate, channels: [0] });
    assert.equal(audio.data.length, 1024);
    assert.ok([...audio.data].every(Number.isFinite));
});
