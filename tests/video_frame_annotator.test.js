// Run: node tests/video_frame_annotator.test.js
// Dependency-free static checks for video_frame_annotator.html.
// These do NOT exercise the browser DOM, video decoding or user events.
const fs = require("node:fs");
const path = require("node:path");
function verify(html) {
  const assert = (test, message) => { if (!test) throw new Error(message); };
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  assert(scripts.length >= 1, "Inline scripts present");
  scripts.forEach(s => new Function(s));
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert(ids.length === new Set(ids).size, "Unique HTML IDs");
  const used = new Set([...scripts.join("\n").matchAll(/\$\('([^']+)'\)|getElementById\('([^']+)'\)/g)].map(m => m[1] || m[2]));
  const missing = [...used].filter(id => !ids.includes(id));
  assert(!missing.length, "Elements referenced by the script exist: missing " + missing.join(", "));
  const header = "frame,time_seconds,marker_index,type,x,y,x1,y1,x2,y2,radius,r,g,b,a,tag,tag_name,label,source_file,source_frame,source_time_seconds";
  assert(scripts[0].includes(`'${header}'`), "CSV export header");
  assert(html.includes('name="description"') && html.includes('name="keywords"'), "Description and keywords meta tags");
  assert(html.trimStart().startsWith("<!--") && html.includes("Programmer Reference Summary"), "Programmer Reference Summary comment");
  assert(html.includes("window.videoAnnotator"), "Inspection API");
  assert(ids.includes("scrollLockBtn") && /function scrubWithWheel/.test(scripts[0]) && scripts[0].includes("deltaX"), "Horizontal wheel scrubbing with a vertical-scroll lock");
  assert(ids.includes("saveSelBtn") && /function saveEditor/.test(scripts[0]), "Save button for the selected-marker editor");
  const editor = html.slice(html.indexOf('id="editor"'), html.indexOf('id="propagatePanel"'));
  assert(!editor.includes('id="dupNextBtn"') && html.includes('id="propagatePanel"'), "Copy to next step lives outside the editor panel");
  assert(scripts[0].includes("'contextmenu'") && ids.includes("secondsTip"), "Seconds tooltip and right-click copy");
  const worker = scripts[0].slice(scripts[0].indexOf("function hevcWorkerMain()"), scripts[0].indexOf("function probeHevcHeader("));
  new Function("return " + worker.slice(0, worker.lastIndexOf("}") + 1));
  assert((scripts[0].match(/@hevcjs\/core@\d+\.\d+\.\d+\/[^']+', 'sha384-[A-Za-z0-9+/=]{64}'/g) || []).length === 2, "HEVC decoder files pinned by version and hash");
  assert(!/\.softDecoder|\bsegments\b|\$\(/.test(worker), "HEVC worker source is self-contained");
  return "Passed: JS parsing, unique DOM IDs, referenced elements, CSV header, meta tags, summary comment, scrubbing lock, Save, propagate panel, time copy.";
}
console.log(verify(fs.readFileSync(path.join(__dirname, "..", "video_frame_annotator.html"), "utf8")));
