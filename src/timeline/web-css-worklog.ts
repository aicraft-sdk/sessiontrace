// Work log styles. Reuses the existing design tokens (--bg-*, --fg, --dim,
// --accent, --good, --warn, --bad, --border). Status is text plus colour,
// never colour alone. No `transition: all`.
export const WORKLOG_CSS = `
.wl-summary-line { font-size: 15px; margin: 0 0 16px; color: var(--fg); }
.wl-unattributed { display: block; font-size: 12px; color: var(--dim); margin: -8px 0 16px; cursor: pointer; }
.wl-pref-hint { font-style: italic; margin-left: 4px; }
.wl-updating { color: var(--dim); font-size: 12px; font-style: italic; margin: 0 0 6px; }
.wl-data-notes { font-size: 12px; color: var(--dim); margin: -8px 0 16px; }
.wl-lanes { background: var(--bg-2); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; margin-bottom: 20px; }
.wl-lane { display: grid; grid-template-columns: 160px 1fr 72px auto; align-items: center; gap: 12px; padding: 6px 0; }
.wl-lane-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wl-lane-total { text-align: right; color: var(--dim); font-variant-numeric: tabular-nums; }
.wl-track { position: relative; height: 22px; background: var(--bg-3); border-radius: 4px; }
.wl-axis-row { display: grid; grid-template-columns: 160px 1fr 72px auto; gap: 12px; height: 16px; }
.wl-axis { position: relative; }
.wl-tick { position: absolute; top: 0; transform: translateX(-50%); font-size: 10px; color: var(--dim); }
.wl-bar { position: absolute; top: 3px; bottom: 3px; min-width: 3px; background: var(--accent); border-radius: 3px;
          transition: left 160ms ease-out, width 160ms ease-out; }
.wl-tasks { list-style: none; margin: 0; padding: 0; }
.wl-task { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; padding: 8px 0; border-bottom: 1px solid var(--border); }
.wl-status { font-size: 11px; padding: 1px 8px; border-radius: 10px; border: 1px solid currentColor; }
.wl-doing { color: var(--warn); }
.wl-done { color: var(--good); }
.wl-title { color: var(--fg); }
.wl-meta { color: var(--dim); font-size: 12px; }
.wl-summary { flex-basis: 100%; color: var(--dim); font-size: 12px; padding-left: 4px; }
.wl-empty, .wl-note { color: var(--dim); padding: 24px 4px; }
.wl-empty p, .wl-note { margin: 0 0 8px; }
.wl-empty ul { margin: 4px 0 0; padding-left: 18px; }
.wl-indexing { color: var(--dim); font-size: 12px; padding: 0 4px 6px; }
.wl-error { background: var(--bg-2); border: 1px solid var(--bad); color: var(--bad); border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; }
.wl-retry { margin-left: 8px; background: var(--bg-3); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; padding: 2px 10px; cursor: pointer; }
.wl-pager { display: flex; align-items: center; gap: 10px; margin: 0 0 14px; }
.wl-pager-label { font-variant-numeric: tabular-nums; min-width: 160px; text-align: center; }
.wl-step, .wl-hide, .wl-unhide, .wl-forget, .wl-back, .wl-pname { background: var(--bg-3); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; padding: 2px 10px; cursor: pointer; font: inherit; }
.wl-hide { font-size: 11px; color: var(--dim); padding: 1px 8px; }
.wl-pname { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-color: transparent; background: transparent; text-align: left; padding: 2px 4px; text-decoration: underline; text-underline-offset: 3px; }
.wl-hidden-bar { margin: 16px 0 0; font-size: 12px; color: var(--dim); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.wl-h { font-size: 13px; font-weight: 600; color: var(--dim); text-transform: uppercase; letter-spacing: 0.04em; margin: 22px 0 8px; display: flex; align-items: center; gap: 8px; }
.wl-dim { color: var(--dim); font-size: 12px; }
.wl-swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; flex: none; background: hsl(var(--wl-hue) 60% 55%); }
.wl-weekrow { display: grid; grid-template-columns: 70px 1fr 190px; align-items: center; gap: 12px; padding: 5px 0; }
.wl-weekday { font-variant-numeric: tabular-nums; }
.wl-day-link { color: var(--fg); text-underline-offset: 3px; }
.wl-wbar { background: hsl(var(--wl-hue) 60% 55%); }
.wl-legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--dim); margin: -8px 0 8px; }
.wl-legend-item { display: inline-flex; align-items: center; gap: 6px; }
.wl-split { list-style: none; margin: 0; padding: 0; }
.wl-prow { display: grid; grid-template-columns: 14px minmax(120px, 200px) 1fr 72px 44px 70px auto; align-items: center; gap: 10px; padding: 5px 0; border-bottom: 1px solid var(--border); }
.wl-prow-week { grid-template-columns: 14px minmax(120px, 200px) 1fr 72px 44px auto; }
.wl-pname-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wl-pbar { height: 10px; background: var(--bg-3); border-radius: 4px; overflow: hidden; }
.wl-pfill { height: 100%; background: hsl(var(--wl-hue) 60% 55%); }
.wl-share { text-align: right; font-variant-numeric: tabular-nums; }
.wl-heatmap { display: flex; gap: 3px; overflow-x: auto; padding-bottom: 4px; }
.wl-hm-col { display: flex; flex-direction: column; gap: 3px; }
.wl-hm { width: 12px; height: 12px; border-radius: 2px; background: var(--bg-3); border: 1px solid var(--border); }
.wl-hm[data-level="1"] { background: color-mix(in srgb, var(--accent) 25%, var(--bg-3)); }
.wl-hm[data-level="2"] { background: color-mix(in srgb, var(--accent) 50%, var(--bg-3)); }
.wl-hm[data-level="3"] { background: color-mix(in srgb, var(--accent) 75%, var(--bg-3)); }
.wl-hm[data-level="4"] { background: var(--accent); }
.wl-hm-legend { font-size: 12px; color: var(--dim); margin: 6px 0 0; }
.wl-daily { display: flex; align-items: flex-end; gap: 2px; height: 90px; background: var(--bg-2); border: 1px solid var(--border); border-radius: 6px; padding: 6px; }
.wl-dbar { flex: 1 1 0; min-width: 2px; background: var(--accent); border-radius: 2px 2px 0 0; }
.wl-detail .wl-back { margin-bottom: 8px; }
aside .nav-item:focus-visible, .toggle-group button:focus-visible, .wl-retry:focus-visible, .wl-step:focus-visible, .wl-hide:focus-visible,
.wl-unhide:focus-visible, .wl-forget:focus-visible, .wl-hide:focus-visible, .wl-step:focus-visible, .wl-retry:focus-visible, .wl-back:focus-visible, .wl-pname:focus-visible, .wl-day-link:focus-visible, .wl-unattributed input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.wl-recaps { margin: -8px 0 20px; }
.wl-recap { font-size: 13px; padding: 3px 0; }
.wl-recap-row { grid-column: 1 / -1; padding: 0 0 4px 82px; margin-top: -2px; }
.wl-recap-name { font-weight: 600; }
.wl-recap-titles { color: var(--dim); }
.wl-recap-tag { color: var(--dim); font-size: 11px; font-style: italic; margin-left: 4px; }
@media (prefers-reduced-motion: reduce) { .wl-bar { transition: none; } }
.wl-h-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.wl-csv { width: 100%; font-family: ui-monospace, Menlo, monospace; font-size: 11px; margin: 6px 0 10px; }
.wl-cost-link { margin-left: 12px; font-size: 12px; white-space: nowrap; }
.wl-summary-line .ui-stats { margin: 8px 0 12px; }
`
