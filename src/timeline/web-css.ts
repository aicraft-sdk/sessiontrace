// Embedded stylesheet for the platform UI. Kept in its own module so
// the HTML composer file stays small (AGENTS.md 500-LOC cap).
export const CSS = `
:root {
  /* Same palette as the Mac app's own screens (desktop/ui/style.css); follows the system light/dark setting. */
  color-scheme: dark;
  --bg: #1c1f26; --bg-2: #252a33; --bg-3: #2e343f;
  --fg: #e8ebf0; --dim: #9aa3b2; --accent: #2bb594; --accent-fg: #ffffff; --accent-soft: rgba(43,181,148,0.16);
  --accent-2: #f5c84c;
  --border: #343a45; --good: #5ef58c; --warn: #f5d05b; --bad: #f55b5b;
  --canvas-bg: #171a20; --canvas-dot: #2a303a; --canvas-edge: #5a6374;
  --radius: 10px; --radius-sm: 6px;
  --font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, monospace;
  --c-Read: #5ef58c; --c-Edit: #ff8c42; --c-Write: #ff8c42; --c-Bash: #f55b5b;
  --c-Grep: #5be0e0; --c-Glob: #5be0e0; --c-Task: #c97bff; --c-Web: #f5d05b;
  --c-Todo: #5b9ef5; --c-Mcp: #888; --c-Stop: #f55b5b; --c-Session: #5ef58c;
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { background: var(--bg); color: var(--fg);
       font: 13px/1.45 var(--font-ui); -webkit-font-smoothing: antialiased; }
code, pre, kbd, .mono, .diagram, .diagram-canvas, .timeline-list table, .inspector pre { font-family: var(--font-mono); }
code { font-size: 12px; }
a { color: var(--accent); text-decoration: none; }

.app { display: grid; grid-template-columns: 220px 1fr; height: 100vh; }

aside.sidebar { background: var(--bg-2); border-right: 1px solid var(--border);
                padding: 18px 0; display: flex; flex-direction: column; gap: 4px; }
aside .brand { padding: 0 18px 16px; border-bottom: 1px solid var(--border);
               margin-bottom: 12px; display: flex; align-items: center; gap: 10px; }
aside .brand .logo { width: 32px; height: 32px; flex: 0 0 auto; }
aside .brand h1 { margin: 0; font-size: 15px; font-weight: 650; color: var(--fg); }
aside .brand .tag { font-size: 11px; color: var(--dim); margin-top: 1px; }
aside .nav-item { display: flex; align-items: center; gap: 10px; margin: 0 10px;
                  padding: 8px 10px; color: var(--fg); cursor: pointer; border-radius: var(--radius-sm);
                  user-select: none; }
aside .nav-item:hover { background: var(--bg-3); }
aside .nav-item.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
aside .nav-item .icon { width: 16px; text-align: center; opacity: 0.85; }
/* hidden must win over display rules like .badge's (the empty update badge showed next to the version). */
[hidden] { display: none !important; }
/* Settings sits at the bottom of the sidebar, above the footer. */
aside .nav-item.nav-settings { margin-top: auto; border-top: 1px solid var(--border); border-radius: 0; }
aside .footer { padding: 12px 18px; color: var(--dim); font-size: 11px; line-height: 1.5; }
.app-only { display: none; }
html[data-app] .app-only { display: inline; }
html[data-app] .cli-only { display: none; }

main { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
header.topbar { display: flex; gap: 12px; align-items: center;
                padding: 12px 20px; border-bottom: 1px solid var(--border);
                background: var(--bg); flex: 0 0 auto; z-index: 5; }
header.topbar h2 { margin: 0; font-size: 17px; font-weight: 650; color: var(--fg); margin-right: 12px; }
header.topbar .meta { color: var(--dim); font-size: 12px; }
header.topbar .filters { margin-left: auto; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
header.topbar select, header.topbar input {
  background: var(--bg-2); color: var(--fg); border: 1px solid var(--border);
  border-radius: var(--radius-sm); padding: 5px 8px; font: inherit; }
header.topbar label { color: var(--dim); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }

.content { flex: 1; min-height: 0; overflow: auto; padding: 18px 20px; }
.content.diagram-mode { display: flex; flex-direction: column; padding: 12px 20px 20px; gap: 10px; overflow: hidden; }
.content.diagram-mode .diagram-canvas { flex: 1; min-height: 0; max-height: none; }
.content.diagram-mode > .card { flex: 0 0 auto; }
.content.diagram-mode .diagram-toolbar { flex: 0 0 auto; }
.content.diagram-mode .cost-panel { flex: 0 0 auto; }

/* tracker grid + cards */
.grid { display: grid; gap: 14px; grid-template-columns: repeat(12, 1fr); }
.card { background: var(--bg-2); border: 1px solid var(--border); border-radius: var(--radius);
        padding: 14px 16px; min-width: 0; }
.card h3 { margin: 0 0 10px; font-size: 12px; color: var(--dim); text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
.card .big { font-size: 24px; font-weight: 600; color: var(--fg); font-variant-numeric: tabular-nums; }
.card .sub { font-size: 11px; color: var(--dim); margin-top: 4px; }
.card.span-3 { grid-column: span 3; } .card.span-4 { grid-column: span 4; }
.card.span-6 { grid-column: span 6; } .card.span-8 { grid-column: span 8; }
.card.span-12 { grid-column: span 12; }
@media (max-width: 1100px) { .card.span-3, .card.span-4 { grid-column: span 6; } }
@media (max-width: 800px)  { .card.span-3, .card.span-4, .card.span-6, .card.span-8 { grid-column: span 12; } }

table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
table th, table td { padding: 5px 8px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
table th { color: var(--dim); font-weight: 500; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
table td.right, table th.right { text-align: right; }
table td.tool { font-weight: 600; }
table tr:hover td { background: var(--bg-3); }

.bar { display: inline-block; height: 8px; background: var(--accent); border-radius: 2px; vertical-align: middle; min-width: 1px; }
.bar.dim { background: var(--bg-3); }

.badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11px; background: var(--bg-3); color: var(--dim); border: 1px solid var(--border); }
.gold { color: var(--accent-2); } .est { cursor: help; text-decoration: underline dotted; text-underline-offset: 3px; } .accent { color: var(--accent); }

/* timeline diagram */
.diagram { position: relative; display: flex; gap: 4px; padding: 8px; overflow-x: auto;
           background: var(--bg-2); border: 1px solid var(--border); border-radius: 8px; min-height: 600px; }
.diagram .lane { display: flex; flex-direction: column; min-width: 100px; max-width: 180px; }
.diagram .lane-header { font-size: 10px; color: var(--dim); padding: 4px 6px;
                        border-bottom: 1px solid var(--border); white-space: nowrap;
                        overflow: hidden; text-overflow: ellipsis; }
.diagram .lane-meta { font-size: 10px; color: var(--dim); padding: 2px 6px 6px; }
.diagram .lane-track { position: relative; flex: 1; min-height: 600px;
                       background: linear-gradient(to bottom, var(--bg-2), var(--bg-3) 50%, var(--bg-2)); }
.diagram .node { position: absolute; left: 4px; right: 4px;
                 padding: 2px 6px; border-radius: 4px; font-size: 10px;
                 white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
                 cursor: default; color: var(--accent-fg); font-weight: 600;
                 box-shadow: 0 1px 0 rgba(0,0,0,0.3); }
.diagram .node.dim { color: var(--fg); background: var(--bg-3); }
.diagram .axis { position: absolute; top: 0; bottom: 0; left: 0; width: 60px;
                 border-right: 1px solid var(--border); padding: 4px 6px;
                 font-size: 10px; color: var(--dim); }
.diagram .axis .tick { position: absolute; left: 6px; right: 6px; font-variant-numeric: tabular-nums; }

.timeline-list table .ts { color: var(--dim); white-space: nowrap; font-variant-numeric: tabular-nums; }
.timeline-list table .session { color: var(--dim); font-size: 11px; }
.timeline-list table .summary { color: var(--fg); white-space: pre; overflow: hidden; text-overflow: ellipsis; max-width: 60vw; }

.toggle-group { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.toggle-group button { background: var(--bg-2); color: var(--dim); border: 0;
                       padding: 5px 10px; font: inherit; cursor: pointer; }
.toggle-group button.active { background: var(--accent); color: var(--accent-fg); }
.toggle-group button:not(:last-child) { border-right: 1px solid var(--border); }

.empty { padding: 36px; text-align: center; color: var(--dim); }
.spinner { display: inline-block; padding: 4px 8px; color: var(--dim); }

.btn-open { background: var(--bg-3); color: var(--accent); border: 1px solid var(--border);
            border-radius: var(--radius-sm); padding: 4px 10px; font: inherit; cursor: pointer; }
.btn-open:hover { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }

.row-link { cursor: pointer; }
.row-link:hover td { background: var(--bg-3); color: var(--fg); }
.row-link:hover td:first-child { box-shadow: inset 2px 0 0 var(--accent); }

/* SVG diagram (per-session navigable timeline) */
.diagram-toolbar { display: flex; gap: 6px; align-items: center;
                   padding: 8px 12px; background: var(--bg-2);
                   border: 1px solid var(--border); border-radius: 8px 8px 0 0;
                   border-bottom: 0; }
.diagram-toolbar button { background: var(--bg-3); color: var(--fg);
                          border: 1px solid var(--border); border-radius: 4px;
                          padding: 3px 10px; font: inherit; cursor: pointer;
                          min-width: 28px; }
.diagram-toolbar button:hover { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.diagram-toolbar .meta { color: var(--dim); font-size: 11px; margin-left: 8px; }
.diagram-canvas { background: var(--bg-2); border: 1px solid var(--border); position: relative;
                  border-radius: 0 0 8px 8px;
                  overflow: auto; max-height: calc(100vh - 220px); }
.diagram-canvas svg { display: block; }
.diagram-canvas .evt:hover circle { filter: brightness(1.4); }
.diagram-canvas .evt:hover rect { filter: brightness(1.25); }
.diagram-canvas .evt.hot rect { filter: brightness(1.4) drop-shadow(0 0 6px #ffd700); stroke: #ffd700 !important; stroke-opacity: 1 !important; stroke-width: 2 !important; }
.diagram-canvas .evt.dim { opacity: 0.22; }
.diagram-canvas path.branch.hot { stroke: #ffd700 !important; stroke-opacity: 1 !important; stroke-width: 3 !important; stroke-dasharray: 0 !important; opacity: 1 !important; }
.diagram-canvas g.evt { cursor: pointer; }

/* Canvas/graph mode */
.diagram-canvas.canvas-mode { overflow: hidden; cursor: grab; user-select: none; background: var(--canvas-bg);
  background-image: radial-gradient(var(--canvas-dot) 1px, transparent 1px); background-size: 24px 24px; }
/* Canvas colours follow the theme: filled nodes keep dark text on their saturated fill; outline nodes use the text inks. */
.diagram-canvas .gt-label { fill: var(--fg); }
.diagram-canvas .gt-sub { fill: var(--dim); }
.diagram-canvas .gnode.filled .gt-label, .diagram-canvas .gnode.filled .gt-sub { fill: #0d1117; }
.diagram-canvas .gnode.filled .gt-sub { fill-opacity: 0.75; }
.diagram-canvas .gbadge.ok { fill: var(--good); } .diagram-canvas .gbadge.err { fill: var(--bad); }
.diagram-canvas .garrow { fill: var(--canvas-edge); }
.diagram-canvas .gturndiv { stroke: var(--border); }
.diagram-canvas .gbracket { stroke: var(--canvas-edge); }
.diagram-canvas.canvas-mode.panning { cursor: grabbing; }
.diagram-canvas.canvas-mode svg { display: block; }
.diagram-canvas.canvas-mode .gnode rect { stroke-width: 1.5; }
.diagram-canvas.canvas-mode .gnode:hover rect { filter: brightness(1.25) drop-shadow(0 0 6px rgba(255,140,66,0.5)); }
.diagram-canvas.canvas-mode .gnode.hot rect { filter: brightness(1.4) drop-shadow(0 0 8px #ffd700); stroke: #ffd700 !important; stroke-width: 2.5 !important; }
.diagram-canvas.canvas-mode .gnode.dim { opacity: 0.18; }
.diagram-canvas.canvas-mode .highlighting .gnode:not(.hot) { opacity: 0.18; }
.diagram-canvas.canvas-mode .gedge { fill: none; stroke: var(--canvas-edge); stroke-width: 1.4; }
.diagram-canvas.canvas-mode .gedge.spawn { stroke: #c97bff; stroke-dasharray: 5,3; }
.diagram-canvas.canvas-mode .gedge.hot { stroke: #ffd700 !important; stroke-width: 2.5 !important; stroke-dasharray: 0 !important; }
.diagram-canvas.canvas-mode path.gedge.merge { stroke: #7b61ff; stroke-width: 1.5; fill: none; stroke-dasharray: 6,4; stroke-opacity: 0.45; }

/* Right-click context menu */
.ctx-menu { position: fixed; background: var(--bg-2); border: 1px solid var(--border);
  border-radius: 6px; box-shadow: 0 8px 24px rgba(0,0,0,0.6); padding: 4px;
  min-width: 200px; z-index: 1000; font-size: 12px; }
.ctx-menu .item { padding: 7px 12px; border-radius: 4px; cursor: pointer; color: var(--fg);
  display: flex; gap: 8px; align-items: center; }
.ctx-menu .item:hover { background: var(--bg-3); color: var(--accent); }
.ctx-menu .item .kbd { color: var(--dim); margin-left: auto; font-size: 10px; }
.ctx-menu .sep { height: 1px; background: var(--border); margin: 4px 0; }
.ctx-menu .header { padding: 6px 12px 4px; font-size: 10px; color: var(--dim); text-transform: uppercase; letter-spacing: 0.06em; }

/* Inspector slide-over */
.inspector { position: fixed; top: 0; right: 0; bottom: 0; width: min(640px, 50vw);
  background: var(--bg-2); border-left: 1px solid var(--border); z-index: 999;
  display: flex; flex-direction: column; box-shadow: -8px 0 24px rgba(0,0,0,0.5); }
.inspector .head { display: flex; align-items: center; gap: 12px; padding: 12px 16px;
  border-bottom: 1px solid var(--border); background: var(--bg); flex: 0 0 auto; }
.inspector .head h3 { margin: 0; font-size: 14px; color: var(--accent); }
.inspector .head .meta { color: var(--dim); font-size: 11px; margin-left: auto; }
.inspector .head .close { background: var(--bg-3); color: var(--fg); border: 1px solid var(--border);
  border-radius: 4px; padding: 4px 10px; font: inherit; cursor: pointer; }
.inspector .head .close:hover { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.inspector .body { flex: 1; overflow: auto; padding: 0; }
.inspector table { width: 100%; }
.inspector table td.depth { color: var(--dim); white-space: nowrap; padding-left: 16px; }
.inspector .d-section { margin-bottom: 14px; }
.inspector .d-h { font-size: 10px; color: var(--dim); text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; margin-bottom: 6px; }
.inspector .d-list { list-style: none; padding: 0; margin: 0; }
.inspector .d-list li { padding: 4px 8px; border-radius: 4px; }
.inspector .d-list li:hover { background: var(--bg-3); }
.inspector .d-pre { white-space: pre-wrap; word-break: break-word; background: var(--bg-3); padding: 10px; border-radius: 6px; font-size: 11px; max-height: 280px; overflow: auto; margin: 0; color: var(--fg); }
.inspector.details-pane { width: min(560px, 45vw); }
.diagram-toolbar #diag-zoom-label { color: var(--dim); font-size: 11px;
                                    min-width: 34px; text-align: center; font-variant-numeric: tabular-nums; }

input[disabled], select[disabled] { opacity: 0.4; cursor: not-allowed; }

/* Search overlay (Phase 04) */
#search-overlay { position:absolute; top:10px; right:10px; z-index:20; background:var(--bg-2); border:1px solid var(--border); border-radius:var(--radius-sm); box-shadow:0 8px 24px rgba(0,0,0,0.25); padding:8px 12px; display:none; flex-direction:column; gap:6px; min-width:260px; }
#search-overlay.open { display:flex; }
#search-input { background:var(--bg); border:1px solid var(--border); border-radius:var(--radius-sm); color:var(--fg); padding:4px 8px; font-size:13px; width:200px; outline:none; }
#search-input:focus { border-color:var(--accent); }
#search-count { font-size:11px; color:var(--dim); }
.filter-chips { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.filter-chip { background:var(--bg-3); border:1px solid var(--border); border-radius:12px; color:var(--dim); font-size:11px; padding:2px 8px; cursor:pointer; user-select:none; }
.filter-chip.active { background:var(--accent-soft); border-color:var(--accent); color:var(--accent); }
.gnode.dim { opacity:0.15; }
/* Hover highlight: the svg carries .highlighting and only the lit family carries .hot (no per-node restyle). */
.highlighting .gnode:not(.hot) { opacity:0.15; }
.highlighting .gnode.hot { opacity:1; }
.gnode.search-hit { outline:2px solid #ff0; }

/* Cost overlay (Phase 05) */
/* Heat marks a costed step by its outline, not a filter: a brightness + drop-shadow filter on every costed node made
   each frame of a pan repaint them all (a frozen drag on long sessions). */
.gnode.cost-hot rect { stroke:#f5d05b !important; stroke-width:2 !important; stroke-opacity:1 !important; }
/* While the diagram is dragged, no node is filtered (hover glow included), so a frame only moves what is drawn. */
.diagram-canvas.canvas-mode.panning .gnode rect { filter: none !important; }
.cost-pill { font-size:9px; fill:#f5d05b; font-family:ui-monospace,Menlo,monospace; }
/* The session's cost as one slim full-width bar above the canvas: the total, then the costliest steps inline
   (scrolls sideways when they don't fit) instead of a tall box that pushed the canvas down. */
.cost-panel { background:var(--bg-2); border:1px solid var(--border); border-radius:6px; padding:4px 6px;
              display:flex; align-items:center; gap:2px; flex-wrap:nowrap; overflow-x:auto; overflow-y:hidden;
              white-space:nowrap; min-height:28px; scrollbar-width:thin; }
.cost-panel h4 { margin:0 8px 0 4px; font-size:10px; color:var(--dim); text-transform:uppercase; letter-spacing:.06em; }
.cost-panel-item { display:inline-flex; align-items:center; gap:5px; padding:3px 8px; border-radius:4px;
                   cursor:pointer; font-size:11px; color:var(--fg); flex:0 0 auto; }
.cost-panel-item:hover { background:var(--bg-3); color:var(--accent); }
.cost-panel-item .rank { color:var(--dim); font-size:10px; }
.cost-panel-total { font-weight:600; cursor:default; border-right:1px solid var(--border); border-radius:0;
                    margin-right:4px; padding-right:12px; }
.cost-panel-total:hover { background:none; color:var(--fg); }
.cost-panel-item .lbl { max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cost-panel-item .cost { color:var(--warn); font-variant-numeric:tabular-nums; white-space:nowrap; }
#cost-toggle { min-width:70px; }

/* Anomaly overlay (Phase 06) */
.anomaly-badge circle { pointer-events:none; }
.gnode.anomaly-error rect { outline:2px solid #ef4444; }
.gnode.anomaly-warn rect { outline:2px solid #f97316; }
.gnode.anomaly-info rect { outline:2px solid #60a5fa; }
/* The anomalies list floats over the top-right of the canvas instead of pushing it down. */
.diagram-canvas { position: relative; }
.anomaly-panel { position:absolute; top:8px; right:8px; z-index:20; background:var(--bg-2); color:var(--fg);
                 border:1px solid var(--border); border-radius:6px; box-shadow:0 6px 24px rgba(0,0,0,0.35);
                 padding:6px; width:min(520px, 60%); max-height:min(60vh, calc(100% - 16px)); overflow-y:auto;
                 cursor:default; user-select:text; }
.anomaly-panel-hidden { display:none; }
.anomaly-summary { display:flex; flex-direction:column; gap:4px; padding:2px 2px 6px; border-bottom:1px solid var(--border); margin-bottom:4px; }
.anomaly-kind { font-size:11px; }
.anomaly-kind .anomaly-hint { color:var(--dim); font-size:10px; margin:2px 0 0 2px; }
.anomaly-panel-item { display:flex; align-items:center; gap:8px; padding:3px 6px; border-radius:4px; cursor:pointer;
                      font-size:11px; color:var(--fg); white-space:nowrap; }
.anomaly-panel-item:hover { background:var(--bg-3); }
.anomaly-dot { width:7px; height:7px; border-radius:50%; flex:0 0 auto; padding:0; }
.anomaly-when { color:var(--dim); font-variant-numeric:tabular-nums; flex:0 0 auto; }
.anomaly-step { font-weight:600; flex:0 0 auto; max-width:180px; overflow:hidden; text-overflow:ellipsis; }
.anomaly-what { color:var(--dim); overflow:hidden; text-overflow:ellipsis; flex:1; min-width:0; font-family:ui-monospace, Menlo, monospace; }
.anomaly-more { margin:6px; font-size:11px; }
.anomaly-severity { font-size:10px; font-weight:700; text-transform:uppercase; padding:1px 4px; border-radius:3px; }
.anomaly-sev-error { background:#ef4444; color:#fff; }
.anomaly-sev-warn { background:#f97316; color:#fff; }
.anomaly-sev-info { background:#60a5fa; color:#fff; }
.anomaly-type { font-weight:600; color:var(--accent); }
.anomaly-msg { color:var(--fg); }
.anomaly-hint { font-size:10px; color:var(--dim); margin-top:2px; }
#anomaly-toggle { min-width:100px; }

/* ROI badge overlay (Phase 10) */
.roi-badge circle { pointer-events:none; cursor:default; }

/* Replay controls (Phase 12) */
.replay-controls { display:flex; align-items:center; gap:6px; padding:6px 12px;
                   background:var(--bg-2); border:1px solid var(--border);
                   border-radius:6px; margin-top:6px; flex-wrap:wrap; }
.replay-controls button { background:var(--bg-3); color:var(--fg);
                           border:1px solid var(--border); border-radius:4px;
                           padding:3px 8px; font:inherit; cursor:pointer; }
.replay-controls button:hover { background:var(--accent); color:#000; border-color:var(--accent); }
.replay-speed-btn.active { background:var(--accent); color:#000; border-color:var(--accent); }
.replay-hidden { opacity:0 !important; pointer-events:none; }
.replay-visible { opacity:1; }

/* Diff overlay (Phase 12) */
.diff-only-a { stroke:green !important; color:#4ade80; }
.diff-only-b { stroke:red !important; color:#f87171; }
.diff-common  { stroke:gray !important; color:var(--dim); opacity:0.5; }
.diff-only-a rect, .diff-only-a circle { stroke:#4ade80 !important; }
.diff-only-b rect, .diff-only-b circle { stroke:#f87171 !important; }
.diff-common  rect, .diff-common  circle { stroke:gray !important; opacity:0.5; }

/* Split-canvas diff view */
.diff-header { display:flex; justify-content:space-between; align-items:center;
               padding:8px 12px; background:var(--bg-2); border:1px solid var(--border);
               border-radius:8px 8px 0 0; font-size:12px; flex-wrap:wrap; gap:8px; }
.diff-counts { display:flex; gap:8px; font-size:11px; }
.diff-split { display:flex; gap:0; height:500px; border:1px solid var(--border);
              border-top:none; border-radius:0 0 8px 8px; overflow:hidden; }
.diff-col { flex:1; overflow:auto; padding:8px; background:var(--bg);
            border-right:1px solid var(--border); }
.diff-col:last-child { border-right:none; }
.diff-col-header { font-size:10px; color:var(--dim); text-transform:uppercase;
                   letter-spacing:.06em; margin-bottom:6px; padding-bottom:4px;
                   border-bottom:1px solid var(--border); }
.diff-row { padding:2px 6px; border-radius:3px; font-size:11px; margin-bottom:2px; }
.diff-row.diff-only-a { background:rgba(74,222,128,0.15); color:#4ade80; }
.diff-row.diff-only-b { background:rgba(248,113,113,0.15); color:#f87171; }
.diff-row.diff-common  { background:rgba(128,128,128,0.1); color:var(--dim); }
.summary-panel { margin-top:8px; border-top:1px solid var(--border); padding-top:8px; }
.summary-panel .d-pre { max-height:200px; overflow-y:auto; white-space:pre-wrap; word-break:break-word; }

/* Pagination (Phase B — sessions list, tracker tables) */
.pagination { display: flex; align-items:center; justify-content:flex-end; gap:6px; margin:6px 0; font-size:11px; color:var(--dim); }
.pagination button { background:var(--bg-3); color:var(--fg); border:1px solid var(--border);
                     border-radius:4px; padding:2px 8px; font:inherit; cursor:pointer; }
.pagination button:hover:not(:disabled) { background:var(--accent); color:#000; border-color:var(--accent); }
.pagination button:disabled { opacity:0.45; cursor:default; }
.pagination .page-indicator { color:var(--dim); padding:0 6px; }

/* Parse-progress bar (Phase B — top-of-page slim progress while parseAllSessions runs) */
.parse-progress-bar { position: fixed; top: 0; left: 0; height:3px; background:var(--accent);
                      transition: width 0.25s ease; z-index: 1001; box-shadow:0 0 6px var(--accent); }

/* Loading overlay + spinner: covers the page (topbar and content) while a foreground load runs; the sidebar stays
   usable. It fades in after a short delay so quick loads don't flash. */
main { position: relative; }
.loading-overlay { position: absolute; inset:0; display:flex; align-items:center; justify-content:center;
                   flex-direction:column; gap:12px; background:rgba(0,0,0,0.45); z-index: 999;
                   color:var(--fg); font-size:12px; animation: tt-fade-in 0.2s ease 0.15s both; }
.loading-overlay .spinner { width:32px; height:32px; border:3px solid var(--border);
                            border-top-color:var(--accent); border-radius:50%;
                            animation: tt-spin 0.9s linear infinite; }
.inline-spinner { display:inline-block; width:10px; height:10px; margin:0 4px 0 6px; vertical-align:-1px;
                  border:2px solid var(--border); border-top-color:var(--accent); border-radius:50%;
                  animation: tt-spin 0.9s linear infinite; }
@keyframes tt-fade-in { from { opacity: 0; } to { opacity: 1; } }
/* A failed load: what went wrong and what to do, instead of an empty page. */
.load-error { display:flex; flex-direction:column; gap:8px; align-items:flex-start; padding:18px; }
.load-error-title { font-size:14px; font-weight:600; }
.load-error-detail { color:var(--dim); max-width:640px; }
.load-error-actions { display:flex; gap:8px; margin-top:4px; }
.timeline-list tr.row-error td.tool { text-decoration: underline wavy #ef4444; }
.load-note { color:var(--dim); font-size:12px; margin:-4px 0 10px; }
.btn-link { background:none; border:0; padding:0; color:var(--accent); cursor:pointer; font:inherit; }
@keyframes tt-spin { to { transform: rotate(360deg); } }

/* Responsive daily bars (Phase B Change B — replaces inline height:80px on tracker daily chart) */
.daily-bars { display:flex; align-items:flex-end; gap:2px; height: clamp(60px, 10vh, 120px);
              padding:4px 0; border-bottom:1px solid var(--border); }
.daily-bars .bar { flex:1; min-width:6px; background:var(--accent); border-radius:2px 2px 0 0;
                   opacity:0.85; transition:opacity 0.15s ease; }
.daily-bars .bar:hover { opacity:1; }

/* Running-cost strip above the diagram (web-js-timeline-steps.ts) */
.step-strip { margin:0 0 6px; padding:4px 8px; background:var(--bg-2); border:1px solid var(--border); border-radius:6px; cursor:pointer; }
.step-strip svg { display:block; width:100%; height:34px; }
.step-strip-label { margin-top:2px; font-size:11px; color:var(--dim); }
.step-strip kbd { padding:0 4px; border:1px solid var(--border); border-radius:3px; font-size:10px; }
.step-keys { margin-left:8px; }
.content.diagram-mode .step-strip { flex:0 0 auto; }
.diagram-toolbar button:disabled { opacity:0.45; cursor:default; }

/* Cost chart over time (web-js-tracker-chart.ts) */
.chart-controls { display:flex; flex-wrap:wrap; gap:14px; align-items:center; margin-bottom:8px; font-size:12px; }
.chart-ctl { display:inline-flex; align-items:center; gap:6px; color:var(--dim); }
.cost-chart { width:100%; height:clamp(110px, 18vh, 170px); display:block; }
.chart-bar { cursor:pointer; }
.chart-bar:hover rect:not([fill="transparent"]) { opacity:0.8; }
.chart-axis { display:flex; justify-content:space-between; color:var(--dim); font-size:10px; margin-top:4px; }
.chart-legend { display:flex; flex-wrap:wrap; gap:4px 14px; margin-top:8px; font-size:11px; color:var(--dim); }
.chart-swatch { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:5px; vertical-align:-1px; }
.chart-swatch.hatch { background:repeating-linear-gradient(45deg, var(--accent) 0 2px, transparent 2px 4px); }
.chart-swatch.line { height:2px; vertical-align:3px; background:var(--accent-2); }
.chart-summary { display:flex; flex-wrap:wrap; gap:4px 18px; margin-top:6px; font-size:12px; color:var(--dim); }
.chart-note { margin-top:4px; font-size:11px; color:var(--dim); }

/* Cursor diagnostic banner (Phase B Change Cursor) */
.diagnostic-banner { background:#78350f; color:#fef3c7; border:1px solid #92400e;
                     border-radius:6px; padding:10px 14px; margin:8px 0; font-size:12px;
                     line-height:1.5; }
.diagnostic-banner strong { color:#fde68a; }
.diagnostic-banner a { color:#fcd34d; text-decoration:underline; }
.diagnostic-banner a:hover { color:#fef3c7; }

/* Anomaly info button + popover (Phase B Change C) */
.anomaly-info-btn { background:transparent; border:1px solid var(--border); color:var(--dim);
                    border-radius:50%; width:18px; height:18px; line-height:14px; padding:0;
                    font-size:11px; cursor:pointer; margin-left:4px; }
.anomaly-info-btn:hover { color:var(--accent); border-color:var(--accent); }
.anomaly-legend-popover { position:absolute; background:var(--bg-2); border:1px solid var(--border);
                          border-radius:6px; padding:10px 12px; font-size:11px; line-height:1.5;
                          max-width:280px; z-index:1000; box-shadow:0 4px 12px rgba(0,0,0,0.4); }
.anomaly-legend-popover .legend-row { display:flex; align-items:flex-start; gap:6px; padding:3px 0; }
.anomaly-legend-popover .legend-emoji { width:18px; flex:none; text-align:center; }
.anomaly-legend-popover .legend-text { flex:1; }
.anomaly-legend-popover .legend-label { font-weight:600; color:var(--accent); }
.anomaly-legend-popover .legend-desc { color:var(--dim); }

/* Light mode: same tokens as the Mac app's light screens. The timeline canvas follows it too. */
@media (prefers-color-scheme: light) {
  :root { color-scheme: light;
    --bg: #f6f7f9; --bg-2: #ffffff; --bg-3: #eef0f3; --fg: #1b1f27; --dim: #5d6675;
    --accent: #1f9d82; --accent-soft: rgba(31,157,130,0.12); --accent-2: #a87908;
    --border: #e2e5ea; --good: #1a8f4c; --warn: #a87908; --bad: #c93636;
    --canvas-bg: #fbfbfc; --canvas-dot: #dfe3e8; --canvas-edge: #9aa3b2; }
  /* Outline nodes: a stronger border on white, where the pale tints would wash out. */
  .diagram-canvas.canvas-mode .gnode:not(.filled) rect { stroke-opacity: 0.9; }
  .diagram .lane-track { background: linear-gradient(to bottom, #f9fafb, var(--bg-3) 50%, #f9fafb); }
}
`
