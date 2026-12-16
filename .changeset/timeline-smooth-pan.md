---
"sessiontrace": patch
---

Context Timeline on long sessions: dragging no longer freezes with the $ heat overlay on (heat now marks costed steps with an outline instead of a glow filter that repainted every node on each frame, and no node is filtered while dragging). Drag and scroll move the diagram once per frame. On a trackpad, two-finger scroll now pans and pinch zooms; with a mouse, the wheel pans and ⌘/Ctrl + wheel zooms (every scroll used to zoom by 10%).
