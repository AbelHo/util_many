// Run: node tests/video_frame_annotator_hevc.test.mjs [case ...]   (cases: see CASES below)
// Needs: Node 22+, ffmpeg with libx265 and libx264, Google Chrome or Chromium (CHROME=/path to
// choose one) and internet access (the annotator downloads its HEVC decoder from a CDN).
//
// HEVC/H.265 playback checks for video_frame_annotator.html in a real browser. Every synthetic
// video shows its own picture number as an 8-bit black/white barcode, so the checks prove that the
// right picture is on screen, not merely that something is. Main case: a .mkv like the one that
// used to give sound with a black picture (hevc Main, yuvj420p full range, 3840x2160, 20 fps,
// video starting at 0.150 s, 8 kHz mono pcm_mulaw). Set SHOTS=/folder to keep screenshots.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const run = promisify(execFile), sleep = ms => new Promise(r => setTimeout(r, ms));
const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'annotator-hevc-'));
let failed = 0, passed = 0;

// ---- fixtures
const x265 = extra => ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error:' + extra];
async function makeVideo(name, { w, h, fps, seconds, offset = 0, range = 'tv', pix = 'yuv420p', codec, audio = [] }) {
  const u = Math.round(w / 19.2);
  let boxes = '';
  for (let i = 0; i < 8; i++) {
    const at = `drawbox=x=${u * (i + 1)}:y=${u}:w=${u}:h=${u}:t=fill:color=`;
    boxes += `,${at}black,${at}white:enable='bitand(floor(n/${1 << i})\\,1)'`;
  }
  const file = path.join(tmp, name);
  await run('ffmpeg', ['-v', 'error', '-y', '-itsoffset', String(offset), '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=${fps}:duration=${seconds}`,
    ...(audio.length ? ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=8000:duration=${seconds + offset}`] : []),
    '-filter_complex', `[0:v]null${boxes},scale=out_range=${range}:out_color_matrix=bt709,format=${pix}[v]`, '-map', '[v]', ...(audio.length ? ['-map', '1:a', ...audio] : []),
    ...codec, '-color_range', range, '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', file]);
  return file;
}
const mulaw = ['-c:a', 'pcm_mulaw', '-ac', '1'], bt709 = 'colorprim=bt709:transfer=bt709:colormatrix=bt709';
const FIXTURES = {
  camera: () => makeVideo('camera.mkv', { w: 3840, h: 2160, fps: 20, seconds: 12, offset: 0.15, range: 'pc', pix: 'yuvj420p', audio: mulaw,
    codec: [...x265(`keyint=40:min-keyint=40:scenecut=0:range=full:${bt709}`), '-profile:v', 'main', '-b:v', '8900k'] }),
  silentMp4: () => makeVideo('silent.mp4', { w: 1920, h: 1080, fps: 30, seconds: 4, codec: [...x265(`keyint=30:bframes=3:${bt709}`), '-tag:v', 'hvc1'] }),
  main10: () => makeVideo('main10.mkv', { w: 640, h: 360, fps: 25, seconds: 4, pix: 'yuv420p10le', codec: x265('keyint=25:open-gop=1:bframes=4'), audio: mulaw }),
  h264: () => makeVideo('h264.mp4', { w: 640, h: 360, fps: 25, seconds: 3, codec: ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25'] })
};
const made = {};
const fixture = name => made[name] || (made[name] = FIXTURES[name]());

// ---- web server and browser
const server = http.createServer((q, r) => {
  const p = path.join(root, decodeURIComponent(new URL(q.url, 'http://x').pathname));
  if (!p.startsWith(root + path.sep) || !fs.existsSync(p) || !fs.statSync(p).isFile()) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { 'content-type': p.endsWith('.html') ? 'text/html' : 'application/octet-stream' });
  fs.createReadStream(p).pipe(r);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const httpUrl = `http://127.0.0.1:${server.address().port}/video_frame_annotator.html`;
const fileUrl = pathToFileURL(path.join(root, 'video_frame_annotator.html')).href;

async function startBrowser() {
  const bins = process.env.CHROME ? [process.env.CHROME] : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const bin of bins) {
    const child = spawn(bin, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--mute-audio', '--window-size=1500,1000',
      '--user-data-dir=' + fs.mkdtempSync(path.join(tmp, 'profile-')), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const host = await new Promise(resolve => {
      let text = '';
      child.on('error', () => resolve(null)); child.on('exit', () => resolve(null));
      child.stderr.on('data', d => { text += d; const m = text.match(/ws:\/\/([^/\s]+)/); if (m) resolve(m[1]); });
    });
    if (host) return { child, host };
  }
  throw new Error('No Chrome or Chromium found; set CHROME=/path/to/chrome');
}
let browser;
async function openPage(url) {
  const target = await (await fetch(`http://${browser.host}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => { ws.onopen = r; });
  let id = 0; const waiting = new Map(), errors = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); }
    else if (m.method === 'Runtime.exceptionThrown') { const x = m.params.exceptionDetails; errors.push((x.exception && x.exception.description) || x.text); }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  for (const d of ['Runtime', 'Page', 'DOM', 'Network']) await send(d + '.enable');
  const page = {
    errors, send,
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
      return r.result.value;
    },
    async until(expression, ms = 15000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await page.eval(`Boolean(${expression})`)) return true; await sleep(30); }
      return false;
    },
    async choose(...files) {
      const { root: doc } = await send('DOM.getDocument');
      const { nodeId } = await send('DOM.querySelector', { nodeId: doc.nodeId, selector: '#fileInput' });
      await send('DOM.setFileInputFiles', { nodeId, files });
    },
    async screenshot(name) { if (process.env.SHOTS) fs.writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64')); },
    close: () => fetch(`http://${browser.host}/json/close/${target.id}`)
  };
  await send('Page.navigate', { url });
  await page.until('window.videoAnnotator');
  // look(): the frame number in the UI, and the picture number read from the barcode on the canvas.
  await page.eval(`window.look = () => {
    const a = videoAnnotator, c = document.getElementById('canvas'); a.render();
    const g = c.getContext('2d', { willReadFrequently: true }), u = c.width / 19.2; let code = 0, clear = true;
    for (let i = 0; i < 8; i++) { const v = g.getImageData(Math.round(u * (i + 1.5)), Math.round(u * 1.5), 1, 1).data[1]; if (v > 200) code |= 1 << i; else if (v > 60) clear = false; }
    const row = g.getImageData(0, c.height >> 1, c.width, 1).data; let sum = 0;
    for (let i = 1; i < row.length; i += 4) sum += row[i];
    return { frame: a.getCurrentFrameIndex(), code: clear ? code : -1, light: Math.round(sum / c.width) };
  };
  window.settled = () => { const v = videoAnnotator.activeVideo, s = v.softDecoder; return !v.seeking && (s ? s.shown && !s.stale() : v.videoWidth > 0); }; 0`);
  return page;
}

// ---- helpers for the cases
const status = "document.getElementById('status').textContent";
function checker(name) {
  return (what, ok, detail = '') => { if (ok) passed++; else failed++; console.log(`${ok ? 'PASS' : 'FAIL'} [${name}] ${what}${detail ? ` (${detail})` : ''}`); };
}
const ready = page => page.until('videoAnnotator.totalFrames() > 0 && videoAnnotator.clips.every(c => !c.pending) && /\\d×\\d/.test(document.getElementById("videoInfo").textContent) && settled() && look().light > 40');
async function goTo(page, f) {
  const t = Date.now();
  await page.eval(`videoAnnotator.seekToFrame(${f})`);
  await page.until('settled()');
  return { ...(await page.eval('look()')), ms: Date.now() - t };
}
// Seek to each frame; picture number = frame - lead (lead: frames before the first picture).
async function checkSeeks(check, page, frames, lead, what) {
  const got = [];
  for (const f of frames) { const r = await goTo(page, f); got.push({ ok: r.frame === f && r.code === Math.max(0, f - lead), text: `${f}→${r.code} ${r.ms}ms` }); }
  const bad = got.filter(g => !g.ok);
  check(what, !bad.length, (bad.length ? bad : got).slice(0, 14).map(g => g.text).join(', '));
}
async function checkPlayback(check, page, from, seconds, fps, lead) {
  await goTo(page, from);
  const r = await page.eval(`(async () => {
    const btn = document.getElementById('playPauseBtn'), seen = [], t0 = performance.now(); let holds = 0, held = false;
    btn.click();
    while (performance.now() - t0 < ${seconds * 1000}) {
      await new Promise(r => requestAnimationFrame(r));
      const l = look(), s = videoAnnotator.activeVideo.softDecoder; seen.push([l.frame, l.code]);
      if (s && s.holding && !held) holds++; held = Boolean(s && s.holding);
    }
    const label = btn.textContent; btn.click();
    return { seen, holds, label };
  })()`);
  await sleep(80); await page.until('settled()');
  const wrong = r.seen.filter(([f, c]) => c !== Math.max(0, f - lead)), distinct = new Set(r.seen.map(s => s[1])).size;
  const last = r.seen.at(-1)[0], after = await page.eval('({ ...look(), label: document.getElementById("playPauseBtn").textContent, paused: videoAnnotator.activeVideo.paused })');
  check('playback: every drawn picture matches its frame number', !wrong.length, `${r.seen.length} looks, ${distinct} pictures, wrong ${JSON.stringify(wrong.slice(0, 4))}`);
  // Real time needs a few processor cores; half of it still counts as playing.
  check('playback advances', distinct > seconds * fps * 0.5 && r.label === 'Pause', `${(distinct / seconds).toFixed(1)} pictures/s of ${fps}, ${r.holds} waits for the decoder`);
  check('pausing keeps the picture and stops', after.paused && after.label === 'Play' && after.code === after.frame - lead && Math.abs(after.frame - last) <= 3, `frame ${last}→${after.frame}, picture ${after.code}`);
}
// Colour difference between the page's picture and ffmpeg's own decode of picture n, at the same
// 64x36 full-size pixels. The median ignores pixels on edges, where chroma smoothing differs.
async function colorError(page, file, n) {
  const [w, h] = await page.eval('[videoAnnotator.activeVideo.softDecoder.width, videoAnnotator.activeVideo.softDecoder.height]');
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${n}),scale=in_color_matrix=bt709:out_range=pc,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: 1e8 });
  const px = await page.eval(`(() => { const c = new OffscreenCanvas(${w}, ${h}), g = c.getContext('2d'); g.drawImage(videoAnnotator.activeVideo.softDecoder.shown, 0, 0); const d = g.getImageData(0, 0, ${w}, ${h}).data, out = []; for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) { const p = (Math.floor((y + 0.5) * ${h} / 36) * ${w} + Math.floor((x + 0.5) * ${w} / 64)) * 4; out.push(d[p], d[p + 1], d[p + 2]); } return out; })()`);
  const diff = []; const mean = [0, 0, 0]; let q = 0;
  for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) { const p = (Math.floor((y + 0.5) * h / 36) * w + Math.floor((x + 0.5) * w / 64)) * 3; for (let k = 0; k < 3; k++) { const e = px[q++] - stdout[p + k]; diff.push(Math.abs(e)); mean[k] += e / 2304; } }
  diff.sort((a, b) => a - b);
  return { median: diff[diff.length >> 1], p80: diff[Math.floor(diff.length * 0.8)], mean: mean.map(v => +v.toFixed(1)) };
}

const CASES = {
  async camera(check, page) {
    const file = await fixture('camera');
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,start_time,sample_rate', '-of', 'csv=p=0', file]);
    check('fixture matches the reported file', /hevc,Main,3840,2160,yuvj420p,20\/1,0\.150000/.test(stdout) && /pcm_mulaw,\w+,8000/.test(stdout), stdout.trim().replace(/\n/g, ' | '));
    const t = Date.now(); await page.choose(file);
    check('a picture appears', await ready(page), `${Date.now() - t} ms, ${await page.eval(status)}`);
    const info = await page.eval(`({ native: videoAnnotator.activeVideo.videoWidth, frames: videoAnnotator.totalFrames(), fps: videoAnnotator.estimateFPS(), text: document.getElementById('videoInfo').textContent })`);
    check('size, FPS and frame count', /3840×2160/.test(info.text) && info.fps === 20 && info.frames === 243, JSON.stringify(info));
    await checkPlayback(check, page, 3, 4, 20, 3);
    await checkSeeks(check, page, [0, 3, 4, 200, 60, 61, 62, 61, 60, 59, 242], 3, 'jumping and stepping show the right picture');
    await goTo(page, 53);
    const err = await colorError(page, file, 50);
    check('colours match ffmpeg (full range)', err.median <= 2 && err.p80 <= 6, `differences of 255: ${JSON.stringify(err)}`);
    const m = await page.eval(`(async () => { videoAnnotator.addMarker(videoAnnotator.getCurrentFrameIndex(), { type: 'point', x: 3000, y: 2000 }); const j = JSON.parse(videoAnnotator.buildJson()); let png = null; const real = URL.createObjectURL; URL.createObjectURL = b => { if (b.type === 'image/png') png = b; return real.call(URL, b); }; document.getElementById('snapshotBtn').click(); for (let i = 0; i < 100 && !png; i++) await new Promise(r => setTimeout(r, 50)); URL.createObjectURL = real; const bmp = png && await createImageBitmap(png); return { meta: [j.meta.video_width, j.meta.video_height], png: bmp && [bmp.width, bmp.height] }; })()`);
    check('export metadata and saved PNG have the full size', String(m.meta) === '3840,2160' && String(m.png) === '3840,2160', JSON.stringify(m));
    await page.screenshot('camera');
  },
  async scrub(check, page) {
    await page.choose(await fixture('camera'));
    check('a picture appears', await ready(page));
    check('previews of the whole video are built', await page.until('(s => s.previews === s.previewsPlanned && s.previews >= 6)(videoAnnotator.activeVideo.softDecoder.inspect())'), JSON.stringify(await page.eval('videoAnnotator.activeVideo.softDecoder.inspect()')));
    // Drag across the video in one second: each picture shown must be near the slider.
    const drag = await page.eval(`(async () => {
      const far = [], seen = new Set(), t0 = performance.now(); let t;
      while ((t = performance.now() - t0) < 1000) {
        const f = Math.round(3 + t / 1000 * 235); videoAnnotator.seekToFrame(f);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const l = look(); seen.add(l.code); if (l.code < 0 || Math.abs(l.code - (f - 3)) > 45) far.push([f, l.code]);
      }
      return { far, seen: seen.size };
    })()`);
    check('dragging shows a nearby picture at every moment', !drag.far.length && drag.seen >= 6, JSON.stringify(drag));
    // A click while only a nearby picture is shown must not put a marker on the wrong picture.
    const early = await page.eval(`(async () => {
      videoAnnotator.seekToFrame(80); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const c = document.getElementById('canvas'), b = c.getBoundingClientRect(), at = { bubbles: true, button: 0, pointerId: 1, clientX: b.left + 200, clientY: b.top + 200 };
      const stale = videoAnnotator.activeVideo.softDecoder.stale(); c.dispatchEvent(new PointerEvent('pointerdown', at));
      return { stale, text: ${status}, count: Object.values(videoAnnotator.markers).flat().length };
    })()`);
    check('no marker can be drawn before the exact picture is there', early.stale && early.count === 0 && /Wait until/.test(early.text), JSON.stringify(early));
    await page.until('settled()');
    const l = await page.eval('look()');
    check('then the exact picture replaces the preview', l.frame === 80 && l.code === 77 && !(await page.eval('videoAnnotator.activeVideo.softDecoder.lowRes')), JSON.stringify(l));
    await goTo(page, 150); await sleep(1500);
    const back = []; for (let f = 149; f > 120; f--) back.push([f, await goTo(page, f)]);
    const times = back.map(([, r]) => r.ms).sort((a, b) => a - b);
    check('stepping back shows the right pictures, mostly at once', back.every(([f, r]) => r.code === f - 3) && times[20] < 150, `median ${times[14]} ms, slowest ${times.at(-1)} ms`);
  },
  async mp4(check, page) {
    const file = await fixture('silentMp4');
    await page.choose(file);
    check('an MP4 without sound shows a picture', await ready(page), await page.eval(status));
    check('frame count and FPS', await page.eval('videoAnnotator.totalFrames() === 120 && videoAnnotator.estimateFPS() === 30'), await page.eval("document.getElementById('videoInfo').textContent"));
    await checkSeeks(check, page, [0, 1, 45, 44, 43, 119], 0, 'jumping and stepping show the right picture');
    await goTo(page, 50);
    const err = await colorError(page, file, 50);
    check('colours match ffmpeg (limited range)', err.median <= 2 && err.p80 <= 6, `differences of 255: ${JSON.stringify(err)}`);
    await checkPlayback(check, page, 0, 2, 30, 0);
  },
  async main10(check, page) {
    await page.choose(await fixture('main10'));
    check('10-bit HEVC shows a picture', await ready(page), await page.eval(status));
    await checkSeeks(check, page, Array.from({ length: 100 }, (_, i) => (i * 37) % 100), 0, 'all 100 frames in jumping order (open groups)');
    await goTo(page, 85);
    await page.eval("document.getElementById('playPauseBtn').click()");
    await page.until('videoAnnotator.activeVideo.ended', 5000); await sleep(80); await page.until('settled()');
    const end = await page.eval('({ ...look(), label: document.getElementById("playPauseBtn").textContent })');
    check('playing to the end stops on the last picture', end.code === 99 && end.label === 'Play', JSON.stringify(end));
  },
  async joined(check, page) {
    const [a, b] = await Promise.all([fixture('main10'), fixture('h264')]);
    await page.choose(b, a);
    await page.until("document.getElementById('clipOrderDialog').open && !/reading length/.test(document.getElementById('clipOrderList').textContent)");
    const rows = await page.eval("[...document.querySelectorAll('.clip-order-row .hint')].map(x => x.textContent)");
    check('the arrange dialog knows both sizes', rows.length === 2 && rows.every(r => /640×360/.test(r)), rows.join(' | '));
    await page.eval("document.getElementById('clipOrderReplaceBtn').click()");
    check('H.264 and HEVC join into one timeline', await ready(page) && await page.until('videoAnnotator.totalFrames() === 175'));
    await checkSeeks(check, page, [74, 10], 0, 'H.264 clip');
    check('H.264 keeps using the browser decoder', await page.eval('!videoAnnotator.activeVideo.softDecoder'));
    await checkSeeks(check, page, [75, 100, 174], 75, 'HEVC clip');
    await goTo(page, 65);
    await page.eval("document.getElementById('playPauseBtn').click()");
    check('playback runs from the H.264 clip into the HEVC clip', await page.until('look().frame > 85', 8000));
    const l = await page.eval("(() => { const l = look(); document.getElementById('playPauseBtn').click(); return l; })()");
    check('and shows the right picture there', l.code === l.frame - 75, JSON.stringify(l));
  },
  async offline(check, page) {
    await page.send('Network.setBlockedURLs', { urls: ['*cdn.jsdelivr.net*', '*unpkg.com*'] });
    await page.choose(await fixture('main10'));
    await page.until(`/downloaded/.test(${status})`, 10000);
    const text = await page.eval(`${status} + ' / ' + document.getElementById('status').className`);
    check('without the decoder there is a clear error, not a silent black picture', /could not be downloaded/.test(text) && /error/.test(text), text);
  }
};
// Opened straight from disk (file://), where pages have a "null" origin.
const FROM_DISK = new Set(['camera', 'main10']);

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES);
try {
  browser = await startBrowser();
  for (const name of wanted) {
    const check = checker(name + (FROM_DISK.has(name) ? ', file://' : ''));
    let page;
    try { page = await openPage(FROM_DISK.has(name) ? fileUrl : httpUrl); await CASES[name](check, page); check('no uncaught page errors', !page.errors.length, page.errors.join(' | ')); }
    catch (err) { check('completed', false, err.stack); }
    finally { if (page) await page.close(); }
  }
} finally {
  if (browser) { browser.child.kill(); await new Promise(r => browser.child.on('exit', r)); }
  server.close();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
