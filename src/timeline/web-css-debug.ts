// Session debugger view styles (web-js-timeline-debug.ts). Colors come from the theme variables, so light and dark
// both follow the rest of serve.
export const DEBUG_CSS = `
.debug-view { display: flex; flex-direction: column; gap: 14px; }
.dbg-tiles { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 1100px) { .dbg-tiles { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.dbg-tile { background: var(--bg-2); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; }
.dbg-tile-label { font-size: 11px; color: var(--dim); text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
.dbg-tile-value { font-size: 22px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }
.dbg-tile-text { font-size: 15px; line-height: 1.3; display: block; overflow-wrap: anywhere; }
.dbg-tile-sub { font-size: 11px; color: var(--dim); margin-top: 2px; }
.dbg-tile.bad { border-color: var(--bad); } .dbg-tile.bad .dbg-tile-value { color: var(--bad); }
.dbg-tile.warn { border-color: var(--warn); }
.dbg-note { font-size: 12px; color: var(--warn); }
.dbg-card { padding: 14px 16px; }
.dbg-empty { color: var(--dim); font-size: 13px; }
.dbg-chart { width: 100%; height: 220px; display: block; }
.dbg-bar.main { fill: var(--accent); } .dbg-bar.sub { fill: var(--c-Task); }
.dbg-bar:hover { opacity: 0.75; }
.dbg-grid { stroke: var(--border); stroke-width: 1; }
.dbg-window { stroke: var(--dim); stroke-width: 1; stroke-dasharray: 2 3; }
.dbg-compact { stroke: var(--c-Todo); stroke-width: 2; stroke-dasharray: 5 4; }
.dbg-err { fill: var(--bad); }
.dbg-axis { fill: var(--dim); font-size: 11px; font-family: var(--font-ui); }
.dbg-legend { display: flex; gap: 16px; font-size: 12px; color: var(--dim); margin: -4px 0 8px; }
.dbg-legend span, .dbg-lane-name { display: inline-flex; align-items: center; gap: 6px; }
.sw { display: inline-block; width: 10px; height: 10px; border-radius: 3px; }
.sw.main { background: var(--accent); } .sw.sub { background: var(--c-Task); }
.sw.compact { background: transparent; border-left: 2px dashed var(--c-Todo); border-radius: 0; width: 2px; height: 12px; }
.sw.err { background: var(--bad); clip-path: polygon(0 0, 100% 0, 50% 100%); border-radius: 0; }
.dbg-lanes { display: flex; flex-direction: column; gap: 8px; }
.dbg-lane { display: grid; grid-template-columns: 220px 1fr 300px; gap: 12px; align-items: center; font-size: 12px; }
.dbg-lane-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.dbg-lane-name code { color: var(--dim); font-size: 11px; }
.dbg-lane-track { position: relative; height: 18px; background: var(--bg-3); border-radius: 4px; }
.dbg-lane-span { position: absolute; top: 5px; height: 8px; border-radius: 4px; opacity: 0.35; }
.dbg-lane-span.main { background: var(--accent); } .dbg-lane-span.sub { background: var(--c-Task); }
.dbg-tick { position: absolute; top: 3px; width: 2px; height: 12px; margin-left: -1px; background: var(--fg); opacity: 0.55; border-radius: 1px; }
.dbg-dot { position: absolute; top: 4px; width: 10px; height: 10px; margin-left: -5px; border-radius: 50%; background: var(--bad); box-shadow: 0 0 0 2px var(--bg-2); }
.dbg-lane-stats { color: var(--dim); font-variant-numeric: tabular-nums; }
.dbg-axis-row { display: flex; justify-content: space-between; margin: 6px 300px 0 232px; font-size: 11px; color: var(--dim); }
.bad-text { color: var(--bad); }
.badge.bad { color: var(--bad); border-color: var(--bad); }
.dbg-chips { display: flex; flex-wrap: wrap; gap: 8px; }
.dbg-chip { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: var(--bg-3); border: 1px solid var(--border); }
.dbg-chip b { font-variant-numeric: tabular-nums; margin-left: 4px; }
.dbg-chip.bad { color: var(--bad); border-color: var(--bad); }
.dbg-table { width: 100%; font-size: 12px; }
.dbg-table td.dbg-msg { max-width: 560px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dbg-row-err td:first-child { box-shadow: inset 3px 0 0 var(--bad); }
.dbg-kind { font-size: 11px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg-3); white-space: nowrap; }
.dbg-kind.api_error, .dbg-kind.stop_failure { color: var(--bad); border-color: var(--bad); }
.dbg-kind.retry, .dbg-kind.max_tokens, .dbg-kind.tool_error { color: var(--warn); border-color: var(--warn); }
.dbg-calls summary { cursor: pointer; list-style: revert; }
.dim { color: var(--dim); }
`
