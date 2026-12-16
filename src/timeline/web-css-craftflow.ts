// Craftflow view styles (cf- prefix). Reuses the shared design tokens (--bg-*, --fg, --dim, --accent, --bad,
// --border). Status is text plus colour, never colour alone. No `transition: all`.
export const CRAFTFLOW_CSS = `
.cf-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 12px; }
.cf-filters select, .cf-btn { background: var(--bg-2); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; padding: 3px 8px; font: inherit; cursor: pointer; }
.cf-btn:disabled { color: var(--dim); cursor: default; }
.cf-host-note, .cf-note { font-size: 12px; color: var(--dim); margin: 0 0 14px; }
.cf-clickable { cursor: pointer; }
.cf-mono { font-variant-numeric: tabular-nums; word-break: break-all; }
.cf-phase-cell { color: var(--dim); font-size: 12px; }
.wf-cf-empty { grid-column: 1 / -1; }
.cf-back { margin: 0 0 10px; font-size: 12px; }
.cf-empty { color: var(--dim); padding: 24px 4px; }
.cf-empty-state { max-width: 720px; }
.cf-empty-state p { margin: 0 0 10px; }
.cf-empty-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
a.cf-btn { text-decoration: none; display: inline-block; }
.cf-btn.primary { background: var(--accent); color: #000; border-color: var(--accent); }
.cf-error { background: var(--bg-2); border: 1px solid var(--bad); color: var(--bad); border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; }
`
