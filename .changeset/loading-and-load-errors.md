---
"sessiontrace": patch
---

Dashboard: a loading overlay with a spinner covers the page on every load you wait for (opening a session, the tracker pages, Work Log, Craftflow), not only the first one, and the sidebar stays usable meanwhile. A load that fails now says why with a retry, instead of showing an empty page. A session too big to load in one go (over the 128 MiB limit) offers to open its last 24 hours or 7 days, where it used to say "No events". A node's full output that fails to load says so instead of "loading the rest…" forever.
