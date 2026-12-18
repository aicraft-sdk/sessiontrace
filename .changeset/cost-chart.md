---
'sessiontrace': minor
---

The Token Tracker's "Daily Activity" bars are now a cost chart over time. It follows the period and provider filters, can show daily or weekly bars, can split each bar by model, project or provider, draws estimated (Cursor) cost hatched, and adds a cumulative-spend line and, for the month period, a month-end projection. Clicking a bar opens the sessions that were active in that day or week. `/api/tracker.json` `daily` entries now carry `byModel`, `byProject` and `byProvider` cost splits.
