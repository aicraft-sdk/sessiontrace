// Craftflow view styles (cf- prefix). Reuses the shared design tokens (--bg-*, --fg, --dim, --accent, --bad,
// --border). Status is text plus colour, never colour alone. No `transition: all`.
export const CRAFTFLOW_CSS = `
.cf-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 12px; }
.cf-filters select, .cf-btn { background: var(--bg-2); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; padding: 3px 8px; font: inherit; cursor: pointer; }
.cf-btn:disabled { color: var(--dim); cursor: default; }
.cf-host-note, .cf-note { font-size: 12px; color: var(--dim); margin: 0 0 14px; }
.cf-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 12px; margin: 0 0 18px; }
.cf-card { background: var(--bg-2); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; min-width: 0; }
.cf-card-value { font-size: 22px; color: var(--fg); font-variant-numeric: tabular-nums; }
.cf-card-label { font-size: 12px; color: var(--accent); text-transform: uppercase; letter-spacing: 0.05em; margin-top: 2px; }
.cf-card-hint { font-size: 11px; color: var(--dim); margin-top: 6px; }
.cf-panels { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; margin: 0 0 18px; }
.cf-panel { background: var(--bg-2); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; min-width: 0; margin: 0 0 18px; }
.cf-panels .cf-panel { margin: 0; }
.cf-panel h2 { margin: 0 0 4px; font-size: 13px; color: var(--fg); }
.cf-hint { margin: 0 0 10px; font-size: 11px; color: var(--dim); }
.cf-bar-row { display: grid; grid-template-columns: 140px 1fr 64px; gap: 10px; align-items: center; padding: 3px 0; }
.cf-bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cf-bar-track { height: 8px; background: var(--bg-3); border-radius: 4px; }
.cf-bar-fill { height: 100%; background: var(--accent); border-radius: 4px; min-width: 1px; }
.cf-bar-value { text-align: right; color: var(--dim); font-variant-numeric: tabular-nums; }
.cf-clickable { cursor: pointer; }
.cf-mono { font-variant-numeric: tabular-nums; word-break: break-all; }
.cf-phase-cell { color: var(--dim); font-size: 12px; }
.cf-empty, .cf-empty-state { color: var(--dim); padding: 24px 4px; }
.cf-error { background: var(--bg-2); border: 1px solid var(--bad); color: var(--bad); border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; }
`
