// Run: node tests/video_yoloe26_core.test.js
// Dependency-free regression tests for the actual inline browser core.
// These do NOT exercise ONNX Runtime, WebGPU, codecs or browser DOM events.
const fs = require("node:fs");
const path = require("node:path");
function verify(html){
  const assert=(test,message)=>{if(!test)throw new Error(message);};
  const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m=>m[1]);
  scripts.forEach(s=>new Function(s));
  const extension=scripts.find(s=>s.includes("function yoloCore"));
  assert(extension,"AI extension present");
  const core=new Function(extension.slice(0,extension.indexOf("function yoloWorker"))+";return yoloCore();")();
  const cfg={layout:"auto",conf:.25,iou:.45,max:30,masks:true,filter:[],match:.2,lost:1};
  const g={x:0,y:0,sx:1,sy:1,ow:4,oh:4,iw:4,ih:4};
  const t=(dims,values)=>({dims,data:new Float32Array(values)});
  assert(core.iou([0,0,4,4],[0,0,4,4])===1,"IoU identical boxes");
  assert(core.iou([0,0,1,1],[2,2,3,3])===0,"IoU disjoint boxes");
  const end=core.decode(t([1,2,7],[0,0,4,4,.9,0,1,0,0,0,0,0,0,0]),t([1,1,2,2],[1,-1,1,-1]),cfg,g);
  assert(end.length===1&&end[0].mask.runs.join(",")==="0,1,1,1,1","End-to-end mask RLE");
  const raw=core.decode(t([1,6,2],[2,2,2,2,4,4,4,4,.9,.8,.7,.6]),null,{...cfg,layout:"raw"},g);
  assert(raw.length===1&&raw[0].cls===0,"Raw class scores and NMS");
  const filtered=core.decode(t([1,6,2],[2,2,2,2,4,4,4,4,.9,.8,.7,.6]),null,{...cfg,layout:"raw",filter:[1]},g);
  assert(filtered.length===1&&filtered[0].cls===1,"Filtered raw class ranking");
  const letterbox=core.decode(t([1,1,6],[0,1,4,3,.9,0]),null,cfg,{x:0,y:1,sx:1,sy:1,ow:4,oh:2,iw:4,ih:4});
  assert(letterbox[0].box.join(",")==="0,0,4,2","Letterbox reverse mapping");
  const tracker=new core.Tracker(),ds=[{box:[0,0,10,10],score:.9,cls:0},{box:[30,30,40,40],score:.9,cls:0}];
  const a=tracker.step(ds,0,cfg),b=tracker.step([{...ds[1],score:.15},ds[0]],.1,cfg);
  assert(a.length===2&&a[0].id===b[0].id&&a[1].id===b[1].id,"Independent IDs and low-confidence association");
  tracker.reset();assert(tracker.step(ds,.2,cfg)[0].id===3,"IDs never reused after reset");
  assert(tracker.step(ds,10,cfg)[0].id===5,"Lost-track timeout");
  assert(core.namesFrom("{0: 'dolphin', 1: 'person'}")[0]==="dolphin","Ultralytics metadata names");
  const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
  assert(ids.length===new Set(ids).size,"Unique HTML IDs");
  assert(html.includes("window.yoloVideoChanging();")&&html.includes("window.drawYOLEOverlay();"),"Original annotator integration");
  assert(html.includes("v0.2.0/yoloe-26")&&html.includes("4585")||html.includes("4,585"),"Model catalog");
  return "Passed: JS parsing, box decode, raw filtering and NMS, mask RLE, letterbox mapping, multi-ID tracking, low-confidence association, reset/expiry, metadata, DOM IDs and hooks.";
}
console.log(verify(fs.readFileSync(path.join(__dirname,"..","video_frame_annotator_yoloe26.html"),"utf8")));
