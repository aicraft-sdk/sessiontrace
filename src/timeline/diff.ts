/**
 * LCS-based session diff for Phase 12.
 * Pure TS export — no browser DOM dependencies.
 *
 * diffSessions(eventsA, eventsB): DiffResult
 *   Aligns events by tool_name (or hookType for non-tool events).
 *   Returns: { both: [evA, evB][], onlyA: [], onlyB: [] }
 *
 * Browser IIFE TIMELINE_DIFF_JS also exported for inject into served HTML.
 */
import type { TimelineEvent } from './types.js'

export interface DiffResult {
  both: [TimelineEvent, TimelineEvent][]
  onlyA: TimelineEvent[]
  onlyB: TimelineEvent[]
}

function eventKey(e: TimelineEvent): string {
  return e.toolName ?? e.hookType
}

// Classic O(n*m) LCS — returns [indexA, indexB] match pairs
function lcs(a: string[], b: string[]): [number, number][] {
  const n = a.length, m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i]![j] = a[i - 1] === b[j - 1]
        ? (dp[i - 1]![j - 1] ?? 0) + 1
        : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0)
    }
  }
  const pairs: [number, number][] = []
  let i = n, j = m
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) { pairs.push([i - 1, j - 1]); i--; j-- }
    else if ((dp[i - 1]![j] ?? 0) >= (dp[i]![j - 1] ?? 0)) i--
    else j--
  }
  return pairs.reverse()
}

export function diffSessions(eventsA: TimelineEvent[], eventsB: TimelineEvent[]): DiffResult {
  const keysA = eventsA.map(eventKey)
  const keysB = eventsB.map(eventKey)
  const matches = lcs(keysA, keysB)
  const matchedA = new Set(matches.map(([ia]) => ia))
  const matchedB = new Set(matches.map(([, ib]) => ib))
  return {
    both: matches.map(([ia, ib]) => [eventsA[ia]!, eventsB[ib]!]),
    onlyA: eventsA.filter((_, i) => !matchedA.has(i)),
    onlyB: eventsB.filter((_, i) => !matchedB.has(i)),
  }
}

// Browser IIFE — URL-based diff mode (?diff=sessionA,sessionB) + panel render
export const TIMELINE_DIFF_JS: string = `(function(){
'use strict';
function eventKey(e){return e.toolName!=null?e.toolName:e.hookType;}
function lcsIdx(a,b){var n=a.length,m=b.length,dp=[];for(var i=0;i<=n;i++)dp.push(new Array(m+1).fill(0));for(var i=1;i<=n;i++)for(var j=1;j<=m;j++){if(a[i-1]===b[j-1])dp[i][j]=dp[i-1][j-1]+1;else dp[i][j]=Math.max(dp[i-1][j],dp[i][j-1]);}var ps=[],ii=n,jj=m;while(ii>0&&jj>0){if(a[ii-1]===b[jj-1]){ps.push([ii-1,jj-1]);ii--;jj--;}else if(dp[ii-1][jj]>=dp[ii][jj-1])ii--;else jj--;}return ps.reverse();}
function diffEvs(a,b){var ka=a.map(eventKey),kb=b.map(eventKey),ms=lcsIdx(ka,kb),mA=new Set(ms.map(function(p){return p[0];})),mB=new Set(ms.map(function(p){return p[1];}));return{both:ms.map(function(p){return[a[p[0]],b[p[1]]];}),onlyA:a.filter(function(_,i){return!mA.has(i);}),onlyB:b.filter(function(_,i){return!mB.has(i);})};}
function checkDiffMode(){try{var p=new URLSearchParams(location.search),dv=p.get('diff');if(!dv)return;var pts=dv.split(',');if(pts.length<2)return;var sA=pts[0].trim(),sB=pts[1].trim();if(!sA||!sB)return;fetch('/api/diff?a='+encodeURIComponent(sA)+'&b='+encodeURIComponent(sB)).then(function(r){return r.json();}).then(function(d){var c=document.getElementById('content');if(!c)return;if(d.error){c.innerHTML='<div class="empty">Diff error: '+escapeHtml(d.error)+'</div>';return;}if(typeof window.renderFromDiffResult==='function')window.renderFromDiffResult(c,sA,sB,d.result);else if(typeof window.loadAndRenderDiff==='function')window.loadAndRenderDiff(c,sA,sB);}).catch(function(e){console.error('diff',e);});}catch(e){console.error('checkDiffMode',e);}}
window.diffEvents=diffEvs;
document.addEventListener('DOMContentLoaded',function(){setTimeout(checkDiffMode,200);});
})();`
