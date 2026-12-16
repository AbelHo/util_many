// Run: node tests/audio_annotator_v2/spectral_options_test.cjs
// Tests the optional spectrogram settings in the embedded worker (window,
// overlap, zero-padding, color maps, background removal, auto contrast) and
// checks that every default reproduces the original output.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.resolve(__dirname, '../../audio_annotatorv2.html'), 'utf8');
const workerCode = html.match(/<script id="audio-worker" type="text\/plain">([\s\S]*?)<\/script>/)?.[1];
const mainCode = html.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(workerCode && mainCode, 'Expected both embedded scripts');
new Function('document', 'window', mainCode);
for (const id of ['fftWindow', 'fftOverlap', 'fftPad', 'autoContrast', 'denoise', 'dbReadout', 'colorReverse', 'spectralDefaults', 'dbScale', 'dbReadoutValue'])
    assert.match(html, new RegExp('id="' + id + '"'), 'Missing control ' + id);
// Defaults in the markup must be the original behaviour.
assert.match(html, /<option value="hann" selected>/);
assert.match(html, /<option value="75" selected>/);
assert.match(html, /<option value="1" selected>/);
for (const id of ['autoContrast', 'denoise', 'dbReadout', 'colorReverse'])
    assert.match(html, new RegExp('<input id="' + id + '" type="checkbox">'), id + ' must start unchecked');

const sampleRate = 96000, frames = sampleRate;
const binHz = sampleRate / 2048, toneHz = 47 * binHz; // bin-centred for n = 2048
const sample = frame => .5 * Math.sin(2 * Math.PI * toneHz * frame / sampleRate);
const source = { sampleRate, frames, channels: 1, format: 'synthetic', bytes: { cache: { bytes: 0 }, readBytes: 0 },
    async read(start, count) { const out = new Float32Array(count); for (let i = 0; i < count; i++) if (start + i >= 0 && start + i < frames) out[i] = sample(start + i); return out; } };
const w = new Function('postMessage', 'self', 'performance', 'setTimeout', workerCode +
    '\nreturn { setSource: v => source = v, spectrum, palette, render, token: () => renderToken, fftPlan };')(
        () => {}, {}, { now: () => Date.now() }, setTimeout);
w.setSource(source);

// Original implementation (before the options) as the reference for defaults.
function originalSpectrum(samples, n) {
    const out = new Float32Array(n / 2 + 1); let sum = 0;
    const win = Array.from({ length: n }, (_, i) => { const v = .5 - .5 * Math.cos(2 * Math.PI * i / (n - 1)); sum += v; return v; });
    for (let k = 0; k <= n / 2; k += 37) {
        let re = 0, im = 0;
        for (let i = 0; i < n; i++) { const a = -2 * Math.PI * k * i / n; re += samples[i] * win[i] * Math.cos(a); im += samples[i] * win[i] * Math.sin(a); }
        out[k] = 20 * Math.log10(Math.max(1e-9, Math.hypot(re, im) * (k === 0 || k === n / 2 ? 1 : 2) / sum));
    }
    return out;
}
(async () => {
    const n = 2048, data = await source.read(10000, n);
    const def = w.spectrum(data, n), explicit = w.spectrum(data, n, null, { window: 'hann', pad: 1 }), ref = originalSpectrum(data, n);
    assert.equal(def.length, n / 2 + 1);
    assert.deepEqual(Array.from(def), Array.from(explicit));
    for (let k = 0; k <= n / 2; k += 37) assert.ok(Math.abs(def[k] - ref[k]) < 1e-3 || (def[k] < -150 && ref[k] < -150), 'bin ' + k + ' ' + def[k] + ' vs ' + ref[k]);

    // Every window reports a bin-centred 0.5 amplitude tone at about -6.02 dBFS.
    for (const window of ['hann', 'hamming', 'blackman-harris', 'rectangular']) {
        const db = w.spectrum(data, n, null, { window });
        assert.ok(Math.abs(db[47] + 6.0206) < .05, window + ' peak ' + db[47]);
    }
    // Leakage far from an off-bin tone: Blackman-Harris < Hann < rectangular.
    const off = Float32Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * (47.5 * binHz) * i / sampleRate));
    const far = name => w.spectrum(off, n, null, { window: name })[100];
    assert.ok(far('blackman-harris') < far('hann') && far('hann') < far('rectangular'), 'window leakage order');

    // Zero padding: 2x/4x give n*pad/2+1 bins; every pad-th bin equals the unpadded bin.
    for (const pad of [2, 4]) {
        const padded = w.spectrum(data, n, null, { pad });
        assert.equal(padded.length, n * pad / 2 + 1);
        for (let k = 0; k <= n / 2; k += 13) assert.ok(Math.abs(padded[k * pad] - def[k]) < 1e-3 || def[k] < -150, 'pad ' + pad + ' bin ' + k);
    }

    // Color maps: Ember endpoints unchanged, new maps present, reverse flips.
    const ember = w.palette('ember');
    assert.deepEqual(ember[0], [8, 9, 35]); assert.deepEqual(ember[255], [252, 243, 176]);
    assert.deepEqual(w.palette('unknown')[128], ember[128]);
    assert.deepEqual(w.palette('viridis')[0], [68, 1, 84]); assert.deepEqual(w.palette('viridis')[255], [253, 231, 37]);
    assert.deepEqual(w.palette('magma', true)[0], [252, 253, 191]);
    assert.deepEqual(w.palette('gray', true)[0], [255, 255, 255]);

    // render(): defaults vs explicit defaults are pixel-identical.
    const height = 64, fmax = sampleRate / 2;
    const base = { start: .2, span: .3, preview: false, overscan: 1, width: 200, height, channel: 0, spectrum: true, waveform: false,
        fft: n, fmin: 0, fmax, scale: 'linear', frequencyEdges: Array.from({ length: height + 1 }, (_, y) => fmax * (1 - y / height)), dbMin: -100, dbMax: 0, color: 'ember' };
    const r0 = await w.render(base, w.token());
    const r1 = await w.render({ ...base, window: 'hann', overlap: 75, pad: 1, autoContrast: false, denoise: false, reverseColors: false }, w.token());
    assert.deepEqual(Array.from(r0.pixels), Array.from(r1.pixels));
    assert.equal(r0.hop, n / 4); assert.deepEqual(r0.dbRange, [-100, 0]);
    assert.equal((await w.render({ ...base, overlap: 87.5 }, w.token())).hop, n / 8);
    assert.equal((await w.render({ ...base, overlap: 50 }, w.token())).hop, n / 2);
    const padded = await w.render({ ...base, pad: 4, window: 'blackman-harris' }, w.token());
    assert.equal(padded.pad, 4); assert.equal(padded.window, 'blackman-harris');

    // The tone row is bright by default and fades to the floor color once the
    // (steady) background is removed.
    const toneRow = Math.floor((1 - toneHz / fmax) * height), px = (r, x, y) => Array.from(r.pixels.slice((y * r.columns + x) * 4, (y * r.columns + x) * 4 + 3));
    const x = Math.floor(r0.columns / 2);
    assert.notDeepEqual(px(r0, x, toneRow), ember[0]);
    const dn = await w.render({ ...base, denoise: true }, w.token());
    assert.deepEqual(px(dn, x, toneRow), ember[0]);
    assert.deepEqual(dn.dbRange, [0, 100]);

    // Auto contrast picks its range from the view and reports it.
    const ac = await w.render({ ...base, autoContrast: true }, w.token());
    assert.ok(ac.autoContrast && ac.dbRange[1] > ac.dbRange[0] && ac.dbRange[1] <= 0 && ac.dbRange[1] > -10, 'auto range ' + ac.dbRange);
    assert.notDeepEqual(ac.dbRange, [-100, 0]);
    console.log('PASS spectral options: defaults unchanged, windows, overlap, zero-padding, colors, background removal, auto contrast');
})().catch(e => { console.error(e); process.exit(1); });
