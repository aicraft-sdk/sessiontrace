---
"sessiontrace": patch
---

Context Timeline fixes from a live test: the $ overlay's dim and heat modes work (switching modes no longer threw away the session's costs and said "No cost data"). "fit" on a very long session starts at the left edge instead of a blank canvas. The session cost is one slim full-width bar above the diagram instead of a tall box. The anomalies list floats over the canvas, counts each kind once with its hint, and names the step and time of each anomaly (200 at a time). Long MCP tool names fit their node ("Atlassian: searchJira…"). The list view shows each tool call once, dates its rows when a session spans days, and says up front when it shows only the newest 1,000.
