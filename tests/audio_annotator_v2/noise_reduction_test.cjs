// Run: node tests/audio_annotator_v2/noise_reduction_test.cjs
// Tests the spectral noise reduction in the embedded worker: perfect
// reconstruction with no reduction, SNR improvement on a tone in noise, exact
// results whatever the read offset or length, section-only cleaning, the
// "removed noise" output, every noise estimate and method, and validation.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.resolve(__dirname, '../../audio_annotatorv2.html'), 'utf8');
const workerCode = html.match(/<script id="audio-worker" type="text\/plain">([\s\S]*?)<\/script>/)?.[1];
assert.ok(workerCode, 'Expected the embedded worker');

const sampleRate = 48000, frames = sampleRate * 8, toneHz = 1500;
// Deterministic white noise (xorshift) plus a tone that is on only in 2–6 s.
const noise = new Float32Array(frames);
let seed = 12345;
for (let i = 0; i < frames; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    noise[i] = ((seed >>> 0) / 4294967296 - .5) * .2;
}
const tone = i => i >= 2 * sampleRate && i < 6 * sampleRate ? .3 * Math.sin(2 * Math.PI * toneHz * i / sampleRate) : 0;
const signal = Float32Array.from({ length: frames }, (_, i) => noise[i] + tone(i));
const source = { sampleRate, frames, channels: 1, format: 'synthetic', bytes: { cache: { bytes: 0 }, readBytes: 0 },
    async read(start, count) {
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) if (start + i >= 0 && start + i < frames) out[i] = signal[start + i];
        return out;
    } };
const w = new Function('postMessage', 'self', 'performance', 'setTimeout', workerCode +
    '\nreturn { setSource: v => source = v, updateAudioFilter, filteredRead, firRead, overviewRead, filterSettingsKey, nrFftSize, nrCoreKey };')(
        () => {}, {}, { now: () => Date.now() }, setTimeout);
w.setSource(source);

const base = { scope: 'all', profile: 'sample', profileStart: 0, profileEnd: 2 * sampleRate, percentile: .5, fft: 0, reduction: 18,
    sensitivity: 3, method: 'subtract', freqSmooth: 2, timeSmooth: 1, bandLow: null, bandHigh: null, output: 'clean', adaptiveWindow: 10 };
const set = (nr, high = null, low = null) => w.updateAudioFilter({ high, low, nr });
const rms = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / (to - from)); };
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
// Power of the tone's frequency in a block via a single-bin DFT.
const toneLevel = (a, from, n) => {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) { const p = 2 * Math.PI * toneHz * (from + i) / sampleRate; re += a[from + i] * Math.cos(p); im -= a[from + i] * Math.sin(p); }
    return Math.hypot(re, im) * 2 / n;
};

(async () => {
    // Off by default and the overview key is unchanged.
    assert.equal(w.filterSettingsKey(), 'off');
    const original = await w.filteredRead(0, frames, 0);
    assert.equal(maxDiff(original, signal), 0);

    // Auto FFT size: next power of two above 21 ms.
    assert.equal(w.nrFftSize({ fft: 0 }), 1024);

    // With nothing removed (gain 1 everywhere) the STFT round trip is exact.
    set({ ...base, method: 'gate', sensitivity: -6, reduction: 0, freqSmooth: 0, timeSmooth: 0 });
    let out = await w.filteredRead(0, frames, 0);
    assert.ok(maxDiff(out, signal) < 1e-5, 'perfect reconstruction ' + maxDiff(out, signal));

    // Spectral subtraction learned from a noise-only section: the noise drops
    // by >= 10 dB while the tone keeps most of its level.
    set(base);
    assert.match(w.filterSettingsKey(), /^off\|nr:/, 'whole-recording cleaning is part of the overview key');
    out = await w.filteredRead(0, frames, 0);
    const noiseBefore = rms(signal, 0, 2 * sampleRate), noiseAfter = rms(out, sampleRate / 2, 2 * sampleRate - 4096);
    assert.ok(20 * Math.log10(noiseBefore / noiseAfter) > 10, 'noise reduced by ' + 20 * Math.log10(noiseBefore / noiseAfter) + ' dB');
    const toneBefore = toneLevel(signal, 3 * sampleRate, 48000), toneAfter = toneLevel(out, 3 * sampleRate, 48000);
    assert.ok(toneAfter / toneBefore > .9 && toneAfter / toneBefore < 1.05, 'tone kept ' + toneAfter / toneBefore);

    // Any read offset and length returns identical samples.
    for (const [start, count] of [[123457, 7001], [2 * sampleRate - 5, 30], [-500, 1200], [frames - 999, 2000], [1, 65536]]) {
        const piece = await w.filteredRead(start, count, 0);
        for (let i = 0; i < count; i++) {
            const p = start + i, expected = p >= 0 && p < frames ? out[p] : 0;
            assert.ok(Math.abs(piece[i] - expected) < 1e-6, 'read ' + start + '+' + count + ' at ' + i);
        }
    }

    // "Removed noise" output is exactly the complement of the cleaned output.
    set({ ...base, output: 'removed' });
    const removed = await w.filteredRead(0, frames, 0);
    for (let i = 0; i < frames; i += 97) assert.ok(Math.abs(removed[i] + out[i] - signal[i]) < 1e-5, 'clean + removed = original at ' + i);

    // Section-only cleaning: outside it the audio is untouched (and overviews
    // keep the original audio); inside it matches whole-recording cleaning.
    const a = 3 * sampleRate, b = 5 * sampleRate;
    set({ ...base, scope: 'range', start: a, end: b });
    assert.equal(w.filterSettingsKey(), 'off', 'section cleaning does not change overviews');
    out = await w.filteredRead(0, frames, 0);
    assert.equal(maxDiff(out.subarray(0, a - 1), signal.subarray(0, a - 1)), 0, 'before the section');
    assert.equal(maxDiff(out.subarray(b + 1), signal.subarray(b + 1)), 0, 'after the section');
    const ov = await w.overviewRead(a, 1000, 0);
    assert.equal(maxDiff(ov, signal.subarray(a, a + 1000)), 0, 'overview reads the uncleaned audio');
    set(base);
    const whole = await w.filteredRead(0, frames, 0);
    set({ ...base, scope: 'range', start: a, end: b });
    const fade = Math.round(sampleRate * .01);
    assert.ok(maxDiff(out.subarray(a + fade, b - fade), whole.subarray(a + fade, b - fade)) < 1e-6, 'inside the section');
    // Removed output outside the section is silence.
    set({ ...base, scope: 'range', start: a, end: b, output: 'removed' });
    const rem = await w.filteredRead(0, a - 10, 0);
    assert.equal(maxDiff(rem, new Float32Array(a - 10)), 0);

    // Every estimate and method reduces the noise-only part.
    for (const profile of ['auto', 'adaptive', 'sample'])
        for (const method of ['subtract', 'wiener', 'gate']) {
            const nr = { ...base, profile, method, reduction: 24, adaptiveWindow: 2 };
            // The tone is on in 1 s of these 3 s, so the median bin power is noise.
            if (profile === 'auto') { nr.profileStart = 0; nr.profileEnd = 3 * sampleRate; }
            // Adaptive windows must be longer than the sounds; a low percentile
            // keeps the 4 s tone out of each 8 s window's estimate.
            if (profile === 'adaptive') { nr.adaptiveWindow = 8; nr.percentile = .2; }
            set(nr);
            const x = await w.filteredRead(sampleRate / 2, sampleRate, 0);
            const gain = 20 * Math.log10(rms(signal, sampleRate / 2, sampleRate * 1.5) / rms(x));
            assert.ok(gain > 6, profile + '/' + method + ' reduced ' + gain.toFixed(1) + ' dB');
            const t = await w.filteredRead(3 * sampleRate, 48000, 0);
            assert.ok(toneLevel(t, 0, 48000) / toneBefore > .8, profile + '/' + method + ' keeps the tone');
        }

    // Adaptive estimates give the same samples whatever the read size.
    set({ ...base, profile: 'adaptive', adaptiveWindow: 2 });
    const ad = await w.filteredRead(0, frames, 0), adPiece = await w.filteredRead(4 * sampleRate + 77, 3333, 0);
    assert.ok(maxDiff(adPiece, ad.subarray(4 * sampleRate + 77, 4 * sampleRate + 77 + 3333)) < 1e-6, 'adaptive is read-independent');

    // A band limit leaves frequencies outside it untouched.
    set({ ...base, bandLow: 3000, bandHigh: null });
    out = await w.filteredRead(0, frames, 0);
    assert.ok(Math.abs(toneLevel(out, 3 * sampleRate, 48000) / toneBefore - 1) < .01, 'tone below the band is unchanged');

    // Works after the FIR filter and with an explicit FFT size.
    set({ ...base, fft: 4096 }, 200, 8000);
    out = await w.filteredRead(1000, 20000, 0);
    assert.equal(out.length, 20000);
    assert.match(w.filterSettingsKey(), /^\[200,8000\]\|nr:/);
    set(null, 200, 8000);
    assert.equal(w.filterSettingsKey(), '[200,8000]');

    // Validation.
    for (const bad of [{ ...base, scope: 'x' }, { ...base, scope: 'range', start: 10, end: 5 }, { ...base, reduction: 99 },
        { ...base, fft: 300 }, { ...base, method: 'magic' }, { ...base, profileStart: 5, profileEnd: 5 }, { ...base, bandLow: 9000, bandHigh: 100 }])
        assert.throws(() => set(bad), /Noise reduction:/);
    set(null);
    assert.equal(w.filterSettingsKey(), 'off');
    console.log('noise_reduction_test: PASS');
})().catch(e => { console.error(e); process.exit(1); });
