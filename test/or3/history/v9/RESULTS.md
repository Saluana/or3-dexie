# OR3 Chat performance threshold

**Keep OR3 Chat on stock Dexie 4.4.7.** The final fork cleared the 2× threshold on 4 of 16 operations. Four had slower medians. The difference between repeating unchanged writes (4.41×) and committing actual edits (1.09×) matters for this decision.

## Results

Each row compares the medians of six paired runs in separate Chromium disk profiles. Higher ratios are better. The threshold uses the full precision of each median. The last two columns count individual pairs. For example, the first search refresh cleared 2× in only three of six pairs despite a 2.11× ratio of medians.

| OR3 Chat operation | Stock, ms | Fork, ms | Speedup | Faster pairs | Pairs ≥2× |
|---|---:|---:|---:|---:|---:|
| Read 51 recent threads | 2.97 | 0.89 | **3.34×** | 6/6 | 6/6 |
| Filter 1,000 thread titles | 20.57 | 8.57 | **2.40×** | 6/6 | 5/6 |
| Read sidebar page | 15.70 | 15.95 | 0.98× | 3/6 | 0/6 |
| Expand a thread family | 2.90 | 3.60 | 0.81× | 3/6 | 0/6 |
| Load 10 messages | 0.53 | 0.75 | 0.70× | 2/6 | 0/6 |
| Load 5,000 messages | 197.30 | 180.48 | 1.09× | 3/6 | 0/6 |
| Read 1,000 messages by ID | 36.88 | 26.02 | 1.42× | 4/6 | 0/6 |
| Load search data | 729.40 | 518.75 | 1.41× | 5/6 | 0/6 |
| Build search index | 329.20 | 374.25 | 0.88× | 3/6 | 0/6 |
| Refresh search content after 1,000 edits | 417.95 | 198.15 | **2.11×** | 5/6 | 3/6 |
| Refresh after another edit | 240.80 | 169.15 | 1.42× | 5/6 | 1/6 |
| Scan for an absent attachment | 515.00 | 382.45 | 1.35× | 6/6 | 2/6 |
| Save a user and assistant turn | 7.17 | 5.90 | 1.22× | 4/6 | 0/6 |
| Change 1,000 messages | 250.50 | 230.30 | 1.09× | 4/6 | 0/6 |
| Rewrite 1,000 unchanged messages | 284.60 | 64.55 | **4.41×** | 6/6 | 6/6 |
| Seed the workspace | 2916.35 | 2778.55 | 1.05× | 6/6 | 0/6 |

[Raw runs and request counts](final.json) · [Threshold report](gate.json) · [Native controls](native.json)

## What changed

- The fork can skip a redundant standalone `bulkPut` when every input matches a fresh row in the same transaction. It snapshots the old data before updating hooks, checks the final data and cloneability, preserves transaction completion and runs the normal notification machinery. A native count request preserves callback ordering. In two 1,000-row rewrites the trace counted 2,000 native puts on stock and zero on the fork. Both ran two readwrite transactions.
- Any changed row makes the entire batch use native writes. Both packages issued 1,000 puts for the edit workload. This optimization applies to batches of 128 to 4,096 plain data trees with unique inline string keys and an updating hook. Explicit transactions, observed access to the native transaction, custom middleware, duplicate IDs and unsupported value types fall back. The check temporarily observes the implicit transaction’s `idbtrans` property through an accessor during input inspection and hook execution. Extensions that capture private handles during transaction creation or table resolution can bypass this observation and require separate validation. The regression suite exercises a caller that reads the transaction from an array getter, then deletes a row from an updating hook.
- An unbounded forward primary-key filter starts with up to 192 rows. Compact records continue in direct pages. Nested or large rows switch to smaller concurrent value requests. Three title filters used 18 range reads versus 3,000 cursor continuations on stock.
- Large readonly scans cap outstanding value requests at 16 per operation. Wide bounded equality queries verify primary keys on the first read, so the first refresh no longer needs a previous request to learn that the index can return many rows. The fork checks the current key range in the transaction and retains the original order.
- The turn workload used one transaction, six point reads, two range reads and four puts per turn on both builds. No independent commits were combined. Each promise still waits for transaction completion.

## Remaining costs

The app builds its search index by calling `PaletteSourceIndex.replaceAll` on resources that have already been loaded. Both warm-ups recorded one call to this method and zero IndexedDB requests inside it. Timing differences here can include JavaScript scheduling and garbage collection. A database optimization offers no direct way to halve this application step.

A separate diagnostic used the same disposable OR3 fixture and eight measured rounds after a warm-up. These are independent medians and cannot be subtracted from the app times.

| Native diagnostic | Median, ms |
|---|---:|
| Read 5,000 messages from the compound index | 178.85 |
| Structured clone of 5,000 messages in memory | 52.80 |
| Commit 1,000 changed puts on the original OR3 schema | 247.30 |
| Commit 1,000 changes in a second test database with 13 secondary indexes | 222.75 |
| Same updates in a primary-key-only store in that test database | 104.80 |

The last two rows used the same 1,000 existing messages and alternated execution order. The 2.13× difference is a diagnostic of index maintenance. OR3 Chat uses its secondary indexes, and the application benchmark retained all of them. With the stock app timings above, the 2× budget for 1,000 edits is 125.25 ms. Even the direct native measurement on the original schema exceeded that budget. This experiment does not establish a universal browser limit.

## Strict durability controls

[Separate measurements](strict.json) used the drop-in packages and the same 13 message indexes in a synthetic database. The harness restarted Chromium before each trial and timed the first full read after opening the database. The browser restart clears process memory. OS caches can still be warm. No OR3 hooks or UI were involved. The write measurements include transaction completion. Each warm-up observed 161 completed strict transactions across the three write tests.

| Operation | Stock, ms | Fork, ms | Speedup |
|---|---:|---:|---:|
| Read 1,000 messages after restart | 51.30 | 49.40 | 1.04× |
| Await 32 independent puts in sequence | 59.90 | 67.25 | 0.89× |
| Issue 128 independent puts concurrently | 148.35 | 157.40 | 0.94× |
| Commit a changed batch of 1,000 | 221.00 | 212.75 | 1.04× |

## Method

OR3 Chat 0.1.148 at `8cf25634f67b50dffc2817885377e1ecdde15278` ran in a temporary checkout. The fork includes upstream `c293506814563ee55b5b2f5075370f271c7af87e`. The benchmark bundled the published package and fork with identical esbuild settings and verified the constructor loaded by Or3DB. Chromium 156.0.8078.79 ran headless on Linux.

Each pair used new synthetic databases with 1,000 threads and 14,990 messages. Package order alternated. One warm-up per package collected request counts and was excluded from the timings. Short operations repeated within each trial were averaged. The harness checked transcript positions, shuffled primary keys, search digests, persisted rewrites and edits, and a second edit without a row-count change. Refresh timings cover search content preparation. The no-match attachment scan exercises the query without deleting any files. The benchmark excludes UI rendering, remote sync, paid model calls and real user data. A new database in an existing profile does not guarantee an OS-cold disk cache.

[First pass](first-pass.json) used the earlier title pages and waited for a large result before paging secondary equality reads. [Second pass](second-pass.json) included both read changes. The [table resolution test](table-resolution.json) revealed that observing every native access from the start disabled the shortcut on OR3. Its transaction adapter reads objectStoreNames to map physical tables. The final build resolves the transaction table first, then tracks native access before input length inspection. The OR3 harness now asserts both the zero-put rewrite and the 1,000-put changed batch in every warm-up. All runs are retained because scheduling and garbage collection affect the short timings.

## Reproduce

Follow [the build instructions](../../README.md#build-and-verify). In a disposable OR3 Chat checkout with dependencies installed, run

```sh
OR3_E2E_PERFORMANCE=true SSR_AUTH_ENABLED=false OR3_SYNC_ENABLED=false OR3_CLOUD_SYNC_ENABLED=false OR3_STORAGE_ENABLED=false OR3_CLOUD_STORAGE_ENABLED=false OR3_BACKGROUND_STREAMING_ENABLED=false PW_PORT=3151 bun run dev -- --host 127.0.0.1 --port 3151
```

From the fork's `test/or3` directory, run

```sh
export OR3_CHAT=/path/to/or3-chat
node strict.mjs
node chat-native.mjs
npm run bench:chat
```

The benchmark exits with status 1 if any metric misses 2×. Use `npm run gate:chat -- history/v9/final.json` to check the saved data. The checker requires a complete balanced run with at least six pairs, matching outputs, all 16 metrics and positive finite timings.
