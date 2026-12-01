/**
 * The read-only browse page of a shared folder, served by the folder server at `/` on the share address. The share edge has already checked
 * the viewer (a 10-minute cookie from Frely); the page lists and opens files with same-origin calls to `/_list` and `/_file`. Images, audio
 * and video show inline; everything else is a download. When the cookie runs out a call answers 403 and the page offers a reload, which sends
 * the viewer through Frely again.
 */
export function folderPageHtml(label: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">
<title>Shared folder</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--muted:#6b6b6b;--line:#e2e2e2;--accent:#2457d6}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--fg:#ececec;--muted:#9a9a9a;--line:#2e2e2e;--accent:#7aa2ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:56rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.25rem;margin:0 0 .25rem;word-break:break-all}
.muted{color:var(--muted);font-size:.875rem}
nav{margin:1rem 0;display:flex;flex-wrap:wrap;gap:.25rem;align-items:center;font-size:.875rem}
button,a.btn{font:inherit;background:none;border:1px solid var(--line);color:var(--accent);border-radius:6px;padding:.2rem .6rem;cursor:pointer;text-decoration:none}
button:disabled{color:var(--muted);cursor:default}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:.45rem .5rem;border-bottom:1px solid var(--line)}
td.n{word-break:break-all}td.s,td.m{white-space:nowrap;color:var(--muted);font-size:.875rem}
tr.row{cursor:pointer}tr.row:hover{background:color-mix(in srgb,var(--accent) 8%,transparent)}
section{margin-top:1.25rem;border:1px solid var(--line);border-radius:8px;padding:.75rem}
section img,section video{max-width:100%;max-height:70vh;display:block;margin:.5rem 0}
section audio{width:100%;margin:.5rem 0}
.err{color:#c0392b}
</style></head><body><main>
<h1 id="title"></h1><p class="muted">Shared folder, read only. It is available while the computer sharing it stays online.</p>
<nav id="crumbs" aria-label="Folder path"></nav>
<div id="msg" role="status" class="muted">Loading</div>
<table id="list" hidden><thead><tr><th>Name</th><th>Size</th><th>Modified</th></tr></thead><tbody></tbody></table>
<div id="pager" class="muted" hidden><button id="prev">Previous</button> <span id="range"></span> <button id="next">Next</button></div>
<section id="preview" hidden></section>
</main>
<script>
(function(){
var LABEL=${JSON.stringify(label).replace(/</gu, "\\u003c")},PAGE=50,path="",offset=0;
var INLINE={png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",webp:"image/webp",mp4:"video/mp4",webm:"video/webm",mp3:"audio/mpeg",m4a:"audio/mp4",ogg:"audio/ogg",wav:"audio/wav"};
var $=function(id){return document.getElementById(id)};
$("title").textContent=LABEL;document.title=LABEL+" | Shared folder";
function size(b){return b>=1048576?(b/1048576).toFixed(1)+" MiB":b>=1024?(b/1024).toFixed(1)+" KiB":b+" B"}
function join(n){return path?path+"/"+n:n}
function url(route,p,type){var q=new URLSearchParams({path:p});if(type)q.set("type",type);return route+"?"+q}
function crumbs(){var c=$("crumbs");c.textContent="";var parts=path?path.split("/"):[];
  function add(text,to){var b=document.createElement("button");b.textContent=text;b.onclick=function(){go(to)};c.appendChild(b)}
  add(LABEL,"");parts.forEach(function(p,i){c.appendChild(document.createTextNode("/"));add(p,parts.slice(0,i+1).join("/"))})}
function go(p){path=p;offset=0;$("preview").hidden=true;load()}
function fail(expired){var m=$("msg");m.className="err";m.textContent=expired?"This page's access ran out. ":"Could not read this folder. The computer sharing it may be offline. ";
  var b=document.createElement("button");b.textContent="Reload";b.onclick=function(){location.reload()};m.appendChild(b);$("list").hidden=true;$("pager").hidden=true}
function load(){crumbs();var m=$("msg");m.className="muted";m.textContent="Loading";
  fetch("/_list?"+new URLSearchParams({path:path,offset:String(offset),limit:String(PAGE)}),{referrerPolicy:"no-referrer"}).then(function(r){
    if(r.status===401||r.status===403){fail(true);return null}
    if(!r.ok){fail(false);return null}return r.json()}).then(function(d){if(!d)return;render(d)}).catch(function(){fail(false)})}
function render(d){$("msg").textContent=d.total?"":"This folder is empty.";var body=$("list").tBodies[0];body.textContent="";
  d.entries.forEach(function(e){var tr=document.createElement("tr");tr.className="row";
    var n=document.createElement("td");n.className="n";n.textContent=e.type==="dir"?e.name+"/":e.name;
    var s=document.createElement("td");s.className="s";s.textContent=e.type==="dir"?"":size(e.bytes);
    var m=document.createElement("td");m.className="m";m.textContent=new Date(e.mtime).toLocaleString();
    tr.append(n,s,m);tr.onclick=function(){e.type==="dir"?go(join(e.name)):show(e)};body.appendChild(tr)});
  $("list").hidden=!d.total;$("pager").hidden=d.total<=PAGE;
  $("range").textContent=(d.offset+1)+"-"+Math.min(d.offset+PAGE,d.total)+" / "+d.total;
  $("prev").disabled=offset===0;$("next").disabled=offset+PAGE>=d.total}
$("prev").onclick=function(){offset=Math.max(0,offset-PAGE);load()};
$("next").onclick=function(){offset+=PAGE;load()};
function show(e){var p=join(e.name),ext=(e.name.split(".").pop()||"").toLowerCase(),type=INLINE[ext],box=$("preview");box.hidden=false;box.textContent="";
  var h=document.createElement("strong");h.textContent=e.name+" · "+size(e.bytes);box.appendChild(h);
  var media;if(type){var kind=type.split("/")[0];media=document.createElement(kind==="image"?"img":kind);media.src=url("/_file",p,type);
    if(kind!=="image")media.controls=true;if(kind==="image")media.alt=e.name;box.appendChild(media)}
  var a=document.createElement("a");a.className="btn";a.textContent="Download";a.href=url("/_file",p);a.rel="noreferrer";box.appendChild(document.createElement("br"));box.appendChild(a);box.scrollIntoView()}
load();
})();
</script></body></html>
`;
}
