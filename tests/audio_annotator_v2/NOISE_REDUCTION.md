# Noise reduction in Audio Annotator v2

This note describes the optional noise reduction in `audio_annotatorv2.html`:
what it does, the exact mathematics the code implements, and why it gives the
same samples to the waveform, the spectrogram, playback and audio export.

The implementation is in the inline worker script (search for
`Optional spectral noise reduction`). The page side (settings, the simple
checkbox and the Settings panel) is in the main script (search for
`Noise reduction settings`). Tests: `noise_reduction_test.cjs` in this folder.

## 1. Where it sits in the audio path

```
file samples ──► FIR high/low-pass (optional) ──► noise reduction (optional) ──► waveform, spectrogram,
                                                                              playback, export
```

* The source file is never changed. Everything is computed on demand from the
  native samples, in bounded blocks, at the file's own sample rate `fs`.
* The FIR filter (already in the app) runs first, so the noise is learned and
  removed from exactly the audio the user sees after filtering.
* The spectrogram options (window, overlap, background removal, colour maps and
  so on) are picture-only and unchanged. Noise reduction is separate: it edits the
  audio signal, so playback, the waveform and exports change with it.

## 2. Notation

| Symbol | Meaning |
| --- | --- |
| `x[t]` | input sample at index `t` (after the FIR filter), one channel |
| `fs` | sample rate in Hz |
| `n` | STFT frame length (a power of two) |
| `H = n/4` | hop between frames (75 % overlap) |
| `w[i]` | analysis and synthesis window, `i = 0 … n−1` |
| `X_m[k]` | spectrum of frame `m` at bin `k = 0 … n/2` |
| `Δf = fs/n` | bin spacing in Hz |
| `N[k]` | estimated noise power in bin `k` |
| `G_m[k]` | gain applied to bin `k` of frame `m` |
| `y[t]` | resynthesised (cleaned) signal |

### Frame length

"Auto" chooses the smallest power of two that is at least 21 ms long, limited
to 256 … 16384 samples:

```
n = min(16384, max(256, 2^ceil(log2(0.021 · fs))))
```

At 48 kHz this is 1024 samples (21.3 ms, `Δf` = 46.9 Hz). Users can pick any
power of two from 256 to 16384 in "More settings". Longer frames separate
frequencies better (good for steady hum and tonal calls); shorter frames follow
fast clicks and onsets better.

## 3. Short-time Fourier transform with perfect reconstruction

### Window

Both analysis and synthesis use the square root of the periodic Hann window:

```
w[i] = sqrt( ½ − ½ cos(2π i / n) ),   i = 0 … n−1
```

### Analysis

Frame `m` starts at the absolute sample `mH` (frames are aligned to multiples of
the hop counted from the start of the recording, not from where a read starts):

```
X_m[k] = Σ_{i=0}^{n−1} x[mH + i] · w[i] · e^{−2π j k i / n}
```

Samples before the start or after the end of the recording count as zero.

### Synthesis (weighted overlap-add)

After the gains are applied, each frame is inverse-transformed, windowed again
and overlap-added:

```
y[t] = ½ · Σ_m w[t − mH] · IDFT( G_m · X_m )[t − mH]
```

(the sum runs over every frame that covers `t`, that is four frames at hop `n/4`).

### Why this reconstructs the input exactly when nothing is removed

With `G_m[k] = 1` the inverse transform returns the windowed frame, so

```
y[t] = ½ · Σ_m w²[t − mH] · x[t] = ½ · x[t] · Σ_m hann[t − mH].
```

For the periodic Hann window at a hop of `n/4`, the four overlapping copies sum
to a constant:

```
Σ_{m} hann[t − mH] = Σ_{r=0}^{3} ( ½ − ½ cos(2π(t₀ + r n/4)/n) ) = 2 − ½ Σ_{r=0}^{3} cos(φ + rπ/2) = 2,
```

because the four cosines are a quarter turn apart and cancel. Therefore
`y[t] = ½ · 2 · x[t] = x[t]`. The test checks that the round trip is exact to
float precision (`< 1e−5`).

### Two real frames per complex FFT

Each FFT call transforms two real frames at once. With `z = a + j b`
(two windowed frames) and `Z = DFT(z)`:

```
A[k] = ( Z[k] + conj(Z[n−k]) ) / 2
B[k] = ( Z[k] − conj(Z[n−k]) ) / (2j)
```

The inverse packs two half-spectra the same way (`A + jB` with Hermitian
mirroring) so that the real part of one inverse FFT is frame `a` and the
imaginary part is frame `b`. This halves the number of transforms.

## 4. Learning the noise

Let `P_m[k] = |X_m[k]|²` be the periodogram of frame `m`.

### Frames that are used

For a learning section `[a, b)` the frames that lie completely inside it are

```
m = ceil(a/H) … floor((b − n)/H).
```

If the section is shorter than one frame, the single frame centred on it is
used. At most `M` frames are used, spread evenly over the section
(`m_j = m₀ + floor(j · total / M)`), with `M` = 400 for automatic estimates,
2000 for a noise-only sample, and 200 per window for the adaptive estimate.
This keeps learning quick on long recordings.

### Automatic (percentile) estimate

For pure noise the STFT coefficient `X_m[k]` is approximately a circular complex
Gaussian with variance `N[k]`, so the periodogram `P_m[k]` follows an exponential
distribution with mean `N[k]`:

```
Pr( P ≤ p ) = 1 − e^{−p / N}.
```

Its `q`-quantile is therefore

```
Q_q = −N · ln(1 − q)    ⇒    N̂[k] = Q_q[k] / ( −ln(1 − q) ).
```

The app sorts the `M` values of `P_m[k]` for each bin, takes the element at index
`floor(q (M − 1) + ½)` and divides by `−ln(1 − q)`. The default `q = 0.5` (the
median, "Quiet share 50 %") gives a divisor of `ln 2 ≈ 0.693`.

Why a percentile: the sounds that should be kept are present in only part of
the frames. If wanted sound occupies a fraction `p` of the frames in a bin and is
louder than the noise there, the mixture's `q`-quantile is the noise's
`q/(1 − p)`-quantile. The estimate is unbiased only when `p` is small and stays
usable while `p < 1 − q`. If the sounds of interest fill most of the section,
lower the quiet share or learn from a noise-only sample instead.

### Noise-only sample

When the user marks a section that contains only background noise (by typing
times, "Use view" or "Use selected label"), the estimate is the plain mean,
which is the maximum-likelihood estimate of an exponential mean:

```
N̂[k] = (1/M) Σ_j P_{m_j}[k].
```

### Adaptive (time-varying) estimate

For noise that changes over the recording (wind, traffic, a boat passing), the
recording is divided into segments of length

```
L = 2^round( log2( max(4n, fs · W / 4) ) )
```

where `W` is the "Window (s)" setting. Segment `s` is centred at `c_s = (s + ½) L`,
and its noise `N_s[k]` is the percentile estimate above over the window
`[c_s − W fs / 2, c_s + W fs / 2]`. Frame `m` has its centre at `τ_m = mH + n/2`; with
`u = clamp(τ_m / L − ½, 0, S − 1)`, `s₀ = floor(u)`, `s₁ = min(S − 1, s₀ + 1)` and
`f = u − s₀`, the noise for the frame is the linear interpolation

```
N_m[k] = (1 − f) · N_{s₀}[k] + f · N_{s₁}[k].
```

The window should be longer than the sounds to keep, so that each window still
contains mostly noise.

## 5. Gain rules

For every frame and bin the a-posteriori signal-to-noise ratio is

```
γ_m[k] = P_m[k] / N[k],          α = 10^{S/10},
```

where `S` is the sensitivity in dB (default 3 dB). A larger `S` treats more of
the signal as noise (removes more); a smaller or negative `S` keeps quiet sounds.

| Method | Gain `G` | Notes |
| --- | --- | --- |
| Spectral subtraction (default) | `sqrt( max(0, 1 − α/γ) )` | Power subtraction: `|Y|² = |X|² − α N`, phase kept. Natural sounding. |
| Wiener filter | `max(0, 1 − α/γ)` | The Wiener gain `ξ/(1 + ξ)` with the maximum-likelihood a-priori SNR `ξ = γ/α − 1`. Smoother and slightly stronger than subtraction. |
| Spectral gate | `1` if `γ > α`, else `0` | Keeps or removes each bin. Strongest, can sound choppy. |

### Smoothing (reduces "musical noise")

Isolated bins that randomly rise above the threshold produce short, tonal
"musical noise". Two box filters smooth the raw gain mask:

* frequency: `Ĝ_m[k] = mean( G_m[k − b … k + b] )`, truncated at the band edges, with
  `b` = "Frequency smoothing" (default 2 bins);
* time: `G̃_m[k] = mean( Ĝ_{m−T … m+T}[k] )` with `T` = "Time smoothing"
  (default 1 frame, so three frames).

### Frequency band

When "Clean from / to" is set, bins outside `[ceil(f_lo/Δf), floor(f_hi/Δf)]` get
`G = 1` and pass unchanged. This protects, for example, a band of interest or the
low end of a recording.

### Maximum reduction (gain floor)

```
G_final = max( G̃, 10^{−R/20} ),
```

where `R` is "Reduction" in dB (default 12 dB, so the noise is turned down by at
most a factor of 4 in amplitude). A floor keeps a little natural background and
avoids the hollow sound of complete removal. The cleaned spectrum is
`Y_m[k] = G_final · X_m[k]`.

## 6. Cleaning only part of the recording

For "Visible section" and "Time range" only `[start, end)` is changed. To avoid
clicks the change fades in and out over `F = round(0.01 · fs)` samples (10 ms)
inside the section with a raised-cosine mask:

```
r(t) = min( (t − start + ½)/F , (end − t − ½)/F )
μ(t) = 0                      if r ≤ 0
       1                      if r ≥ 1
       ½ − ½ cos(π r)         otherwise
```

Outputs:

```
cleaned        = x[t] + μ(t) · ( y[t] − x[t] )
removed noise  = μ(t) · ( x[t] − y[t] )
```

so `cleaned + removed = x` exactly. "Removed noise only" lets the user listen to
what is being taken away and check that no wanted sound is in it.

In the simple mode (the checkbox) the section is the view itself, and the noise
is learned automatically from that same section. When the view moves, the page
waits until navigation has settled (450 ms; immediately when playback turns the
page) and then re-learns and re-cleans the new section. Moving a section does not
pause playback or rebuild overviews. "Whole recording" also cleans the waveform
and spectral overviews, so they are rebuilt (and stored under a different key)
when it is turned on or changed.

## 7. Same samples for every reader

Plots, the spectrogram, playback and export read arbitrary windows of audio at
different times. They must all get identical samples. This holds because:

1. frames are aligned to absolute multiples of `H` from the start of the recording;
2. the noise estimate depends only on the settings (fixed learning frames), not on
   which window is being read;
3. the gain of frame `m` depends only on frames `m − T … m + T`; and
4. output is computed in blocks of `B = 8n` samples. For a block starting at
   `b₀` with `c` samples, the frames that overlap it are
   `m = ceil((b₀ − n + 1)/H) … floor((b₀ + c − 1)/H)`, and `T` more frames on each
   side are analysed for time smoothing. Each block therefore contains every
   frame its samples depend on, so a sample has the same value whichever block or
   read produced it.

Blocks are cached (48 MiB per worker) and invalidated when any setting changes.
If settings change while a read is in progress, the read restarts with the new
settings, so no output ever mixes two settings. The tests check that reads at
odd offsets and lengths, including across the start and end of the recording,
match a single whole-recording read exactly.

## 8. Cost

Each sample lies in four frames. Per frame the work is half of one complex FFT
forward and half of one inverse (two frames per FFT), so the cost is about
`4 · (n log₂ n)/n = 4 log₂ n` butterfly operations per sample plus the gain
calculation, around 40 operations per sample at `n = 1024`. Learning reads at most
400 frames (about 8.5 s of audio at 48 kHz) regardless of section length.

## 9. Settings and defaults

| Setting | Default | Range |
| --- | --- | --- |
| Where to clean | Visible section | visible / whole / time range |
| How the noise is learned | Automatic from the cleaned section | automatic / adaptive / noise-only sample |
| Quiet share `q` | 50 % | 5–95 % |
| Adaptive window `W` | 10 s | 1–120 s |
| Method | Spectral subtraction | subtraction / Wiener / gate |
| Reduction `R` | 12 dB | 0–60 dB |
| Sensitivity `S` | 3 dB | −6 to 24 dB |
| Frequency smoothing `b` | 2 bins | 0–16 |
| Time smoothing `T` | 1 frame | 0–8 |
| Band | whole band | 0 Hz to Nyquist |
| Frame size `n` | Auto (~21 ms) | 256–16384 |
| Output | Cleaned audio | cleaned / removed noise |

Strength presets: Gentle (subtraction, 8 dB, S = 2, b = 2, T = 1), Standard
(subtraction, 12 dB, S = 3, b = 2, T = 1), Strong (Wiener, 20 dB, S = 6, b = 3,
T = 2), Maximum (gate, 35 dB, S = 9, b = 4, T = 2).

## 10. Limits

* The method assumes the noise is roughly steady over the learning section
  (or over the adaptive window). Sudden noises (a door, a cough) are not removed.
* Wanted sounds that sit below the noise level in a bin are reduced along with it.
* Strong settings can leave "musical noise"; more smoothing, a lower reduction or
  Wiener instead of the gate helps.
* Exports of the cleaned audio use exactly these samples ("As shown and heard").

## Appendix: audio export encoding

Audio export uses the same worker reads, so "As shown and heard" exports equal
what is drawn and played. Integer formats quantise `v = round(x · 2^{bits−1} + d)`,
clipped to `[−2^{bits−1}, 2^{bits−1} − 1]` (the number of clipped samples is
reported). Dither `d` (16-bit and below, when the samples are not already on that
grid) is triangular, the sum of two uniform values in `[0, 1)` minus 1 (±1 LSB),
from a hash of the sample position, so the file is the same however it is
chunked. FLAC frames hold 4096 samples; each channel uses a constant, verbatim or
fixed-predictor subframe (order 0–4, the order with the smallest sum of absolute
residuals), with Rice coding over 1–256 partitions and parameters chosen from
`bits(k) ≈ count · (k + 1) + Σu / 2^k` on zigzag-mapped residuals `u`.
