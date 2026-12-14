/**
 * RAF-based playhead state machine for Phase 12.
 * Pure TS export: buildReplayTimeline(events) → ReplayFrame[]
 * Browser IIFE: TIMELINE_REPLAY_JS — play/pause/scrub/speed controls
 */
import type { TimelineEvent } from './types.js'

export interface ReplayFrame {
  nodeId: string
  tsMs: number
  offsetMs: number
}

export function buildReplayTimeline(events: TimelineEvent[]): ReplayFrame[] {
  if (events.length === 0) return []
  const startMs = Date.parse(events[0]!.ts)
  return events.map((e, i) => ({
    nodeId: e.uuid ?? `event-${i}`,
    tsMs: Date.parse(e.ts),
    offsetMs: Date.parse(e.ts) - startMs,
  }))
}

// Browser IIFE — replay playhead controls
export const TIMELINE_REPLAY_JS: string = `(function(){
'use strict';
var MAX_MS=30000;
var rs={running:false,speed:1,startReal:0,startOff:0,frames:[],lastIdx:-1,raf:null};
function buildFrames(ev){if(!ev||!ev.length)return[];var t0=Date.parse(ev[0].ts);return ev.map(function(e,i){return{nodeId:e.uuid||'event-'+i,offsetMs:Date.parse(e.ts)-t0};});}
function scaleOff(off,spd){if(!isFinite(spd))return 0;var dur=rs.frames.length?rs.frames[rs.frames.length-1].offsetMs:0;if(!dur)return 0;var comp=Math.min(dur,MAX_MS);return(off*comp/dur)/spd;}
function nodeVis(id,v){try{var el=document.querySelector('[data-id="'+id+'"]');if(el){if(v){el.classList.remove('replay-hidden');el.classList.add('replay-visible');}else{el.classList.add('replay-hidden');el.classList.remove('replay-visible');}}}catch(e){}}
function revealTo(t){for(var i=rs.lastIdx+1;i<rs.frames.length;i++){if(scaleOff(rs.frames[i].offsetMs,rs.speed)<=t){nodeVis(rs.frames[i].nodeId,true);rs.lastIdx=i;}else break;}}
function updBtn(){var b=document.getElementById('replay-play');if(b)b.textContent=rs.running?'⏸':'▶';}
function loop(now){if(!rs.running)return;var el=(now-rs.startReal)+rs.startOff;revealTo(el);if(rs.lastIdx>=rs.frames.length-1){rs.running=false;updBtn();return;}rs.raf=requestAnimationFrame(loop);}
function play(){if(rs.running)return;if(rs.lastIdx>=rs.frames.length-1)reset();rs.running=true;rs.startReal=performance.now();rs.raf=requestAnimationFrame(loop);updBtn();}
function pause(){if(!rs.running)return;rs.startOff+=performance.now()-rs.startReal;rs.running=false;if(rs.raf){cancelAnimationFrame(rs.raf);rs.raf=null;}updBtn();}
function reset(){pause();rs.lastIdx=-1;rs.startOff=0;rs.frames.forEach(function(f){nodeVis(f.nodeId,false);});}
function revealAll(){rs.frames.forEach(function(f){nodeVis(f.nodeId,true);});rs.lastIdx=rs.frames.length-1;rs.running=false;if(rs.raf){cancelAnimationFrame(rs.raf);rs.raf=null;}updBtn();}
function setSpeed(s){var wasRun=rs.running;if(wasRun){rs.startOff+=performance.now()-rs.startReal;rs.running=false;if(rs.raf){cancelAnimationFrame(rs.raf);rs.raf=null;}}rs.speed=s;if(s===Infinity){revealAll();return;}if(wasRun)play();document.querySelectorAll('.replay-speed-btn').forEach(function(b){b.classList.toggle('active',b.dataset.speed===String(s)||(s===Infinity&&b.dataset.speed==='Infinity'));});}
function buildUI(){var bar=document.getElementById('replay-controls');if(!bar)return;bar.innerHTML='<button id="replay-rewind">⏮</button><button id="replay-play">▶</button><span style="color:var(--dim);font-size:11px;margin:0 6px">Speed:</span><button class="replay-speed-btn active" data-speed="1">1x</button><button class="replay-speed-btn" data-speed="4">4x</button><button class="replay-speed-btn" data-speed="16">16x</button><button class="replay-speed-btn" data-speed="Infinity">⚡</button>';document.getElementById('replay-rewind').addEventListener('click',reset);document.getElementById('replay-play').addEventListener('click',function(){if(rs.running)pause();else play();});document.querySelectorAll('.replay-speed-btn').forEach(function(b){b.addEventListener('click',function(){var s=b.dataset.speed==='Infinity'?Infinity:parseFloat(b.dataset.speed);setSpeed(s);});});}
window.wireReplayControls=function(){buildUI();};
window.applyReplayOverlay=function(ev){rs.frames=buildFrames(ev);rs.lastIdx=-1;rs.startOff=0;rs.running=false;rs.frames.forEach(function(f){nodeVis(f.nodeId,false);});};
window.clearReplayOverlay=function(){pause();rs.frames=[];rs.lastIdx=-1;rs.startOff=0;document.querySelectorAll('[data-id]').forEach(function(el){el.classList.remove('replay-hidden','replay-visible');});};
})();`
