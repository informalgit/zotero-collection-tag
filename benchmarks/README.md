# Performance research (v1.2.1 baseline)

The branch keeps the original JavaScript/Zotero architecture and changes when work is performed, not the persistence model. The v1.2.1 baseline commit is \`c54a0a6\`; the Zotero API reference snapshot is \`8d0b6eaea9346da6b3cd0b55e81f18b9ce62f1bc\`.

## Simulated source-to-source benchmark

Extract the original plugin source and the pinned upstream \`item.js\` file:

    git show c54a0a6:content/collectionTag.js > /tmp/collectionTag-v1.2.1.js
    # Save zotero/zotero@8d0b6eaea9346da6b3cd0b55e81f18b9ce62f1bc/
    # chrome/content/zotero/xpcom/data/item.js as /tmp/zotero-item.js
    node benchmarks/perf.cjs /tmp/collectionTag-v1.2.1.js /tmp/zotero-item.js

The benchmark executes the original and current plugin source against the same deterministic fake Zotero objects and the upstream tag setters. It compares every final tag array and reports object-fetch, data-load, tag-copy, setTags/addTag, save and transaction counts. It does not emulate SQLite, notifier delivery, Zotero UI, network sync, rollback timing, or concurrent edits. Its elapsed times are JavaScript-harness timings, not real-client performance claims.

## Real-client profiling

Open Zotero's developer Run JavaScript dialog, paste \`profile.js\`, and execute it. Perform one representative workload (unmatched event batch, matched batch, existing-item backfill, config sync, or settings panel), then run:

    JSON.stringify(Zotero.CollectionTag.__perfProfile.stop(), null, 2)

The profiler reports aggregate inclusive timings and call counts. Nested and overlapping async durations must not be summed. Instrumentation adds overhead; compare uninstrumented wall time separately. Stop restores wrapped plugin functions. The profiler does not write library data or create background jobs.

For reliable results, use a copied/test library and record Zotero version, item/collection/tag counts, cold/warm cache state, batch size, matched-event ratio, added-tag count, elapsed wall time, P50/P95 event-to-tag latency, throughput, CPU and peak memory. Repeat each case several times. Include two-device sync and rollback/retry tests before claiming production correctness.

## Implemented optimizations

- Skip event batches whose collection ancestry cannot match any rule before fetching item objects.
- Fetch candidate item objects in one \`Zotero.Items.getAsync(ids)\` call and load only \`collections\` and \`tags\` via \`Zotero.Items.loadDataTypes\`.
- Keep per-item fallback when batched primary-data or data-type loading fails.
- Preserve the transaction-time membership/rule recheck, missing tag-definition handling, Zotero \`Item.save()\`, notifier behavior and rollback recovery.
- Replace repeated \`addTag()\` calls with one \`setTags()\` call per changed item while retaining existing tag objects and types.
- Resolve backfill targets from configured collection keys and expand descendants only for rules that enable inheritance.
- Debounce sync-note/group notifications, ignore unrelated known item changes, and ensure a pending sync refresh is applied before a tag flush.
- Avoid preference writes/rule-index rebuilds for unchanged remote config payloads; load only the config note body.
- Defer full tag vocabulary loading until the user opens a tag picker, stop suggestion scans at 50 matches, and memoize collection paths/lookups.

These changes are deliberately limited to the existing Zotero APIs. No direct SQL writes, skipped notifier events, weakened transaction boundaries, extra worker threads, or persistent duplicate caches are introduced.
