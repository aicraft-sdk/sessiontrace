---
"sessiontrace": patch
---

Token counts just below a million no longer show as `1000.0K`. A value that would round up to 1000 of one unit now shows in the next one (999,999 is `1.0M`, 999,949 stays `999.9K`) in the dashboard, CLI, `top`, `compare` and the timeline.
