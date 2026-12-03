// Run: node tests/video_yoloe26_loading.test.js
// Actual UI source with mock worker/DOM; no real model or network requests.
const fs=require('node:fs');
const path=require('node:path');
async function verifyLoading(html){
  const assert=(x,m)=>{if(!x)throw Error(m);};
  const code=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).find(s=>s.includes("function yoloCore"));
  const elements=new Map();
  const defaults={Source:"demo",Size:"s",Engine:"auto",InputSize:"640",Layout:"auto",Prompt:"dolphin,person",Rate:"5",Names:"",ModelUrl:""};
  function el(id){
    if(!elements.has(id))elements.set(id,{value:defaults[id.replace(/^ai/,"")]??"",hidden:false,disabled:false,dataset:{},files:[],addEventListener(){},removeAttribute(k){delete this[k];},click(){return this.onclick?.();}});
    return elements.get(id);
  }
  const liveUrls=new Set();let next=0,latest,workerMode="ok";
  class MockWorker{
    constructor(url){this.url=url;latest=this;Promise.resolve().then(()=>{if(this.terminated)return;if(workerMode==="bootFail")this.onerror({message:"mock worker blocked"});else if(workerMode!=="holdBoot")this.emit({ready:true});});}
    emit(data){if(!this.terminated)this.onmessage?.({data});}
    postMessage(m){this.message=m;if(workerMode==="holdLoad")return;Promise.resolve().then(()=>{if(this.terminated)return;this.emit({progress:{stage:"Downloading model",detail:"2 / 4 MiB",percent:50}});if(workerMode==="loadFail")this.emit({id:m.id,error:"mock network failure"});else{assert(liveUrls.has(this.url),"worker URL must stay live");this.emit({id:m.id,value:{backend:"webgpu",shape:[640,640],labels:{0:"person"},segmentation:true}});}});}
    terminate(){this.terminated=true;}
  }
  const mockURL=class{static createObjectURL(){const url="blob:mock/"+(++next);liveUrls.add(url);return url;}static revokeObjectURL(url){liveUrls.delete(url);}};
  const mockVideo={readyState:0,addEventListener(){}};
  const mockWindow={addEventListener(){}};
  const fakeTimers=new Map();let timerId=0;
  new Function("document","window","video","Worker","URL","Blob","requestAnimationFrame","setTimeout","clearTimeout",code)({getElementById:el,addEventListener(){}},mockWindow,mockVideo,MockWorker,mockURL,class{},()=>{},fn=>{fakeTimers.set(++timerId,fn);return timerId;},id=>fakeTimers.delete(id));
  const load=()=>el("aiLoad").onclick();
  const unload=()=>el("aiUnload").onclick();
  let p=load();assert(el("aiLoading").hidden===false&&el("aiDevice").hidden===true,"progress visible immediately");await p;
  assert(el("aiDevice").textContent.includes("WEBGPU")&&el("aiLoading").hidden,"successful load switches to ready");
  assert(el("aiLoadProgress").value===50,"download progress forwarded");unload();assert(liveUrls.size===0,"worker URL released");
  workerMode="bootFail";await load();assert(!el("aiLoadError").hidden&&el("aiLoadError").textContent.includes("mock worker blocked"),"startup error visible");assert(!el("aiLoad").disabled,"retry enabled");
  workerMode="loadFail";await load();assert(!el("aiLoadError").hidden&&el("aiLoadError").textContent.includes("mock network failure"),"download error visible");
  workerMode="holdBoot";p=load();unload();await p;assert(el("aiLoadError").hidden&&!el("aiLoad").disabled,"cancel during boot");
  workerMode="holdLoad";p=load();await Promise.resolve();await Promise.resolve();await Promise.resolve();assert(latest.message?.type==="load","load request after handshake");unload();await p;assert(el("aiLoadError").hidden&&el("aiLoading").hidden,"cancel during download");
  workerMode="ok";await load();assert(el("aiDevice").dataset.state==="ready","retry succeeds");unload();
  el("aiSource").value="local";await load();assert(el("aiLoadError").textContent.includes("Choose your YOLOE ONNX file"),"missing file clearly reported");
  assert(fakeTimers.size===0,"no orphaned timeouts");assert(liveUrls.size===0,"no leaked worker URLs");
  return "Passed model loading UI: immediate progress, success, startup failure, network failure, cancellation during boot/download, retry, local file validation and resource cleanup.";
}
verifyLoading(fs.readFileSync(path.join(__dirname,'..','video_frame_annotator_yoloe26.html'),'utf8')).then(console.log).catch(e=>{console.error(e);process.exitCode=1;});
