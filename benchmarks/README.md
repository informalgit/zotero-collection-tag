# Performance research (v1.2.1 baseline)
Source baseline: c54a0a6a6c1486bb4a255e22dcee83d48d0a4374.
The plugin source and XPI are unchanged on this branch.

## Simulated CPU/API-count benchmark
Download the pinned upstream [item.js](https://github.com/zotero/zotero/blob/8d0b6eaea9346da6b3cd0b55e81f18b9ce62f1bc/chrome/content/zotero/xpcom/data/item.js) as a local file. Run:

    node benchmarks/perf.cjs /path/to/item.js

The script executes the plugin's original JS and a research prototype using upstream tag setters, with fake DB, cache and timer. It checks all resulting item tags. It cannot measure SQLite, Zotero UI, network, transaction rollback or concurrent updates. Timings depend on JS engine; operation counts are the main metric. Do not ship the research prototype without differential tests for concurrent rule changes, tree moves, trash, permissions and pending edits.

## Actual client profile
Open Zotero's developer Run JavaScript dialog, paste the content of profile.js, and execute it. Perform one workload (unmatched batch, matched batch, existing-item backfill, config sync, or settings), then execute:

    JSON.stringify(Zotero.CollectionTag.__perfProfile.stop(), null, 2)

Wait for the workload to finish before stopping. The profiler reports aggregate inclusive times and counts; nested and overlapping async times must not be summed. Instrumentation adds measurement overhead, so compare uninstrumented wall time separately. It makes no library writes on its own. Stop restores original plugin functions; no background jobs are created. Repeat using the same library snapshot, cold/warm states and workload; avoid using the production library for destructive benchmarks. No server sync is exercised unless the user performs it.

Use Zotero debug output or a test build for SQL query/transaction timings. A real-client performance claim needs end-to-end latency and throughput plus correctness checks across two synced devices; mock timings are not sufficient.
