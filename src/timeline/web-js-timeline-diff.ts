/**
 * Browser IIFE for split-canvas diff rendering — Phase 12.
 * Exported as TIMELINE_DIFF_JS_RENDER.
 * CSS overlay: .diff-only-a (green), .diff-only-b (red), .diff-common (gray)
 */

export const TIMELINE_DIFF_JS_RENDER: string = `(function(){
'use strict';
function applyClass(e,cls){if(!e||!e.uuid)return;try{var el=document.querySelector('[data-id="'+e.uuid+'"]');if(el)el.classList.add(cls);}catch(ex){}}
function clearDiffOverlay(){document.querySelectorAll('.diff-only-a,.diff-only-b,.diff-common').forEach(function(el){el.classList.remove('diff-only-a','diff-only-b','diff-common');});}
function applyDiffOverlay(d){if(!d)return;clearDiffOverlay();(d.both||[]).forEach(function(p){applyClass(p[0],'diff-common');applyClass(p[1],'diff-common');});(d.onlyA||[]).forEach(function(e){applyClass(e,'diff-only-a');});(d.onlyB||[]).forEach(function(e){applyClass(e,'diff-only-b');});}
function renderSplitCanvas(cont,sA,sB,d){if(!cont)return;var counts={both:(d.both||[]).length,onlyA:(d.onlyA||[]).length,onlyB:(d.onlyB||[]).length};var aR=[],bR=[];(d.both||[]).forEach(function(p){var k=escapeHtml(p[0].toolName||p[0].hookType);aR.push('<div class="diff-row diff-common">'+k+'</div>');bR.push('<div class="diff-row diff-common">'+k+'</div>');});(d.onlyA||[]).forEach(function(e){aR.push('<div class="diff-row diff-only-a">'+escapeHtml(e.toolName||e.hookType)+'</div>');});(d.onlyB||[]).forEach(function(e){bR.push('<div class="diff-row diff-only-b">'+escapeHtml(e.toolName||e.hookType)+'</div>');});cont.innerHTML='<div class="diff-header"><span>Session A: <code>'+escapeHtml(sA)+'</code></span><span class="diff-counts"><span class="diff-only-a">'+counts.onlyA+' unique to A</span> &nbsp;<span class="diff-common">'+counts.both+' common</span> &nbsp;<span class="diff-only-b">'+counts.onlyB+' unique to B</span></span><span>Session B: <code>'+escapeHtml(sB)+'</code></span></div><div class="diff-split"><div class="diff-col" id="diff-col-a">'+aR.join('')+'</div><div class="diff-col" id="diff-col-b">'+bR.join('')+'</div></div>';var ca=document.getElementById('diff-col-a'),cb=document.getElementById('diff-col-b');if(ca&&cb){var sync=false;ca.addEventListener('scroll',function(){if(sync)return;sync=true;cb.scrollTop=ca.scrollTop;cb.scrollLeft=ca.scrollLeft;sync=false;});cb.addEventListener('scroll',function(){if(sync)return;sync=true;ca.scrollTop=cb.scrollTop;ca.scrollLeft=cb.scrollLeft;sync=false;});}}
function loadAndRenderDiff(cont,sA,sB){cont.innerHTML='<div class="spinner">Loading diff…</div>';fetch('/api/diff?a='+encodeURIComponent(sA)+'&b='+encodeURIComponent(sB)).then(function(r){return r.json();}).then(function(d){if(d.error){cont.innerHTML='<div class="empty">Diff error: '+escapeHtml(d.error)+'</div>';return;}renderSplitCanvas(cont,sA,sB,d.result);}).catch(function(e){console.error('diff load failed',e);cont.innerHTML='<div class="empty">Failed to load diff.</div>';});}
window.applyDiffOverlay=applyDiffOverlay;
window.clearDiffOverlay=clearDiffOverlay;
window.renderSplitCanvas=renderSplitCanvas;
window.loadAndRenderDiff=loadAndRenderDiff;
// M1: expose renderFromDiffResult so checkDiffMode() can pass the already-fetched result
// instead of issuing a second /api/diff fetch. Safe to call at DOMContentLoaded because
// TIMELINE_DIFF_JS_RENDER is injected before TIMELINE_DIFF_JS in the same <script> block.
window.renderFromDiffResult=function(cont,sA,sB,result){renderSplitCanvas(cont,sA,sB,result);};
})();`
