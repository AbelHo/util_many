// Run: node tests/audio_annotator_v2/selection_test.cjs
'use strict';
const fs = require('node:fs');
const path = require('node:path');
async function run(html) {
    const check = (ok, label) => { if (!ok) throw Error(label); };
    const near = (a, b, eps = 1e-6) => Math.abs(a-b) <= eps;
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    check(scripts.length === 2, 'embedded scripts');
    for (const script of scripts) new Function(script);
    const worker = new Function('postMessage', 'self', 'performance', 'setTimeout', scripts[0] +
        '\nreturn {setSource: v => source = v, audioChunk, updateAudioFilter, filterSettingsKey};')(
        () => {}, {}, {now: () => Date.now()}, () => {});
    const rate = 96000, frames = rate * 2, start = 10000, end = 60000;
    const sample = (i, ch) => ch === 0 ? .2*Math.sin(2*Math.PI*1000*i/rate) + .3*Math.sin(2*Math.PI*8000*i/rate) : .4*Math.sin(2*Math.PI*3000*i/rate);
    worker.setSource({sampleRate:rate, frames, channels:2,
        read: async (at,n,ch) => Float32Array.from({length:n}, (_,i) => at+i<0 || at+i>=frames ? 0 : sample(at+i,ch))});
    const q = {position:start, frames:100000, speed:1, outputRate:rate, channels:[0], selectionStart:start, selectionEnd:end};
    const raw = await worker.audioChunk(q);
    check(raw.data.length === end-start && raw.next === end, 'exact native playback bounds');
    check(near(raw.data[500], sample(start+500,0)), 'selected channel native samples');
    const other = await worker.audioChunk({...q,channels:[1]});
    check(near(other.data[501], sample(start+501,1)), 'second channel isolated');
    const ordinary = await worker.audioChunk({position:100,frames:200,speed:1,outputRate:rate,channels:[0,1]});
    check(near(ordinary.data[123], (sample(223,0)+sample(223,1))/2), 'ordinary unbounded channel mix');
    const amp = (data,hz) => {
        let re=0, im=0, n=0;
        for(let i=3000;i<data.length-3000;i++) {
            const phase=2*Math.PI*hz*(start+i)/rate;
            re+=data[i]*Math.cos(phase); im+=data[i]*Math.sin(phase); n++;
        }
        return 2*Math.hypot(re,im)/n;
    };
    const band=await worker.audioChunk({...q,band:[5000,12000]});
    const pass=amp(band.data,8000), reject=amp(band.data,1000);
    check(pass>.25 && reject<.01,'native FIR spectral isolation');
    const a=await worker.audioChunk({...q,frames:17000,band:[5000,12000]});
    const b=await worker.audioChunk({...q,position:a.next,band:[5000,12000]});
    let maxError=0;
    for(let i=0;i<band.data.length;i++) maxError=Math.max(maxError,Math.abs(band.data[i]-(i<a.data.length?a.data[i]:b.data[i-a.data.length])));
    check(maxError<1e-5,'chunk boundary parity');
    check(worker.filterSettingsKey()==='off','selection FIR leaves global filter alone');
    worker.updateAudioFilter({high:null,low:12000});
    await worker.audioChunk({...q,band:[5000,12000]});
    check(worker.filterSettingsKey()===JSON.stringify([null,12000]),'preserve enabled global filter');
    worker.updateAudioFilter(null);
    for(const speed of [.1,.3,.5,1,2]) {
        const outputRate=48000, position=end-123, ratio=rate*speed/outputRate;
        const last=await worker.audioChunk({...q,position,speed,outputRate});
        check(last.next===end && last.data.length===Math.ceil(123/ratio),'resampled final chunk: '+speed);
    }
    const low=await worker.audioChunk({...q,band:[0,4000]});
    const high=await worker.audioChunk({...q,band:[4000,rate/2]});
    check(amp(low.data,1000)>.15 && amp(low.data,8000)<.02,'DC edge low-pass');
    check(amp(high.data,8000)>.25 && amp(high.data,1000)<.02,'Nyquist edge high-pass');
    worker.setSource({sampleRate:rate,frames,channels:1,read:async(at,n)=>Float32Array.from({length:n},(_,i)=>at+i<start||at+i>=end?1:0)});
    const masked=await worker.audioChunk({...q,band:[5000,12000]});
    check(masked.data.every(x=>x===0),'outside-selection audio cannot leak through FIR halo');
    // Exercise the actual UI geometry helpers in isolation, without a DOM or browser.
    const code=scripts[1].slice(scripts[1].indexOf('    function durationText('),scripts[1].indexOf('    function gestureMarker('));
    const app={meta:{sampleRate:1000,duration:10},cursor:2,highlight:null,highlightAnchor:{time:2,frequency:200,channel:1}};
    const ui=new Function('app','clamp','fmt',code+'\nreturn {durationText,selectionForGesture,selectionAnchor,draggedMarker};')(
        app,(x,a,b)=>Math.max(a,Math.min(b,x)),(x,n=6)=>Number(x.toFixed(n)).toString());
    check(ui.durationText(1,1.001).includes('1 samples'),'single native sample readout');
    const point={time:4,frequency:100,x:40,g:{w:100}}, anchor=ui.selectionAnchor(point,1,true);
    const h=ui.selectionForGesture({point,current:point,anchor,isSpec:true,audioChannel:1,moved:false});
    check(h.start===2&&h.end===4&&h.freqMin===100&&h.freqMax===200&&h.channel===1,'shift-click spectral highlight');
    app.highlight=h;
    check(ui.selectionAnchor({time:3.9,frequency:190},1,true).time===2,'nearest time edge extension');
    const old={id:'a',type:'frequency_range',start:2,end:4,freqMin:100,freqMax:200,channel:1};
    const g={original:old,point:{x:20,g:{w:100},frequency:150},current:{x:30,frequency:180},span:10,isSpec:true,edges:{t:null,f:null}};
    let m=ui.draggedMarker(g);
    check(m.start===3&&m.end===5&&m.freqMin===130&&m.freqMax===230&&m.channel===1,'move range preserves size and scope');
    m=ui.draggedMarker({...g,edges:{t:'end',f:'freqMax'}});
    check(m.start===2&&m.end===5&&m.freqMin===100&&m.freqMax===230,'corner resize');
    m=ui.draggedMarker({...g,current:{x:1000,frequency:10000},edges:{t:'start',f:'freqMin'}});
    check(near(m.start,3.999)&&m.freqMin===200,'clamp crossing edges');
    return {pass8000:pass,reject1000:reject,chunkParityMax:maxError,checks:'DSP, resampling, selection geometry, channel scope and scripts'};
}
run(fs.readFileSync(path.resolve(__dirname, '../../audio_annotatorv2.html'), 'utf8')).then(result => console.log('PASS', result)).catch(error => { console.error(error); process.exitCode = 1; });
