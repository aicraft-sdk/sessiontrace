---
"sessiontrace": patch
---

The Context Timeline stays smooth on long sessions. Hovering or dragging across the diagram used to restyle every node and edge on each pointer move and rebuild the anomaly badges by scanning the whole SVG (100 to 180 ms frames on a 3,400-node session); now a hover lights only the hovered node's family, moving within one node or dragging does nothing, and overlays find nodes through an index built once per render (frames at 50 ms or less on the same session). The cost, anomalies and subagent ROI requests a session view makes together now share one read of the session instead of three.
