---
"sessiontrace": patch
---

Dashboard: the period and provider filters now work on every tab. The Timeline session list is filtered by last activity and tool, Work Log follows the provider (new `source=` parameter) and maps the period onto Today or an Insights range (new "This month" range), and Craftflow maps the provider onto its host filter and the period onto a new `since=` parameter. They are only off on Settings and inside a single session.
