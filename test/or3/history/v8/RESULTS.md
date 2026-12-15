# OR3 Chat profile with Dexie 4.4.7

The strongest repeatable gain was reading recent threads. The fork returned 51 rows in 0.81 ms versus 3.21 ms on stock. The largest time savings came from loading search content and scanning for a missing attachment. The longer transcript regressed in the final mixed workload. The results do not support an 80× speedup or a general switch for all OR3 Chat installations.

## Disk profiles

Each column gives the median of six measured runs. Each pair used the same fixture, with alternating package order. A ratio over 1 means the fork took less time. The last column counts faster pairs. A tie in the number of wins can still have different medians, and a faster median can be driven by a small number of slow runs in the other group.

| Operation | Stock, ms | Fork, ms | Stock / fork | Fork faster |
|---|---:|---:|---:|---:|
| Read 51 recent threads | 3.21 | 0.81 | 3.96× | 6/6 |
| Filter 1,000 thread titles | 21.62 | 8.38 | 2.58× | 6/6 |
| Read sidebar page | 19.15 | 15.80 | 1.21× | 4/6 |
| Expand thread family | 3.55 | 2.70 | 1.31× | 5/6 |
| Load 10 messages | 0.56 | 0.45 | 1.24× | 6/6 |
| Load 5,000 messages | 161.90 | 205.30 | 0.79× | 2/6 |
| Save a user and assistant turn | 6.16 | 6.62 | 0.93× | 4/6 |
| Load search data | 638.90 | 388.45 | 1.64× | 6/6 |
| Build search index | 327.95 | 320.50 | 1.02× | 3/6 |
| Prepare updated search content after 1,000 edits | 253.95 | 188.40 | 1.35× | 6/6 |
| Prepare search content after one more edit | 223.05 | 171.30 | 1.30× | 6/6 |
| Read 1,000 messages by ID | 32.22 | 31.47 | 1.02× | 3/6 |
| Change 1,000 messages | 272.40 | 252.55 | 1.08× | 5/6 |
| Rewrite 1,000 unchanged messages | 284.05 | 247.12 | 1.15× | 5/6 |
| Scan for an absent file reference | 591.70 | 312.70 | 1.89× | 6/6 |
| Seed workspace | 2928.75 | 2866.55 | 1.02× | 3/6 |

[Raw measurements](final.json) include the warm-up native request counts. Both builds produced the same search digest. The test verified changed rows, a second edit without changing the row count, matched IDs in the original request order, transcript sizes and the number of messages after turn commits.

## Long conversations

Reading the 5,000-message transcript took 205.30 ms with the fork versus 161.90 ms with stock Dexie in the mixed workload. The fork won only two of the six pairs. In a separate [16-pair check](transcript.json) with two fresh disk profiles seeded once each, the fork took 160.65 ms versus 179.40 ms and won 12 pairs. This check called the app’s messagesByThread function on the same thread, verified all 5,000 message positions and excluded one warm-up per package. Repeated reads in isolation gave a different result from reads interleaved with the other app tasks. The mixed workload remains the primary comparison.

## Validation

The packed JavaScript and type declarations matched the build used by the temporary OR3 Chat checkout. The TypeScript consumer test, 321 upstream Chromium tests and both sets of 966 fork and experimental checks passed. In the targeted OR3 Chat run, 2,174 tests passed across 131 files. One optional integration test requires a separate Workflows source checkout and was skipped. No OR3 Chat dependency or workspace data was changed in the original checkout.

## The gap to 80×

With these stock timings the target is about 2.02 ms to load 5,000 messages, 3.41 ms to update 1,000 and 0.077 ms to commit a user and assistant turn. The [native diagnostic](native.json) ran on the same OR3 Chat fixture and physical indexes, with one excluded warm-up and eight measured samples.

| Operation in Chromium | Median |
|---|---:|
| IndexedDB compound-index getAll for 5,000 messages | 179.60 ms |
| In-memory structuredClone of that array | 54.40 ms |
| 1,000 changed native puts through transaction completion | 237.20 ms |

These controls show the costs of specific browser operations. They are separate measurements, cannot be subtracted from the app medians, and do not prove theoretical limits. The native writes bypassed the hooks and were performed exclusively in a disposable fixture. The production package still waits for the IndexedDB commit and preserves hook execution.

## Native request changes

- Recent threads use one indexed read when all 51 pass the predicate. The previous path opened a cursor and advanced it 50 times. If some rows fail the filter, the cursor advances over the evaluated prefix exactly once, including when index keys tie.
- Full search loading reads bounded primary-key pages. The harness counted 89 transactions on each side for the combined search and sidebar probe. Splitting the large reads increased the number of value requests but reduced their size. Index construction runs in the application and showed no reliable gain.
- Refreshing one long chat after edits previously required 5,000 cursor continuations. A simple filter over a supported equality union now processes an ordered prefix of each range. A cursor handles the remainder when necessary. No user predicate is inferred or rewritten.
- A 1,000-message changed bulkPut previously issued 1,000 point reads for hooks. The fork used one key probe and 32 value requests. Both still issued 1,000 writes. Every user and assistant turn still used one transaction, six point reads, two range reads and four writes.
- Pages are assembled within the active transaction. No values or keys are reused across transactions. Large-index hints record index names only, and the code rechecks the current keys. Interleaved or nonmatching keys trigger a fallback. The experimental standalone stores and automatic grouping of independent commits remain outside the package.

## Method and scope

The test used the OR3 Chat 0.1.148 checkout at `8cf25634f67b50dffc2817885377e1ecdde15278`. Chromium 156.0.8078.79 ran headless on Linux with one temporary disk profile per package. Playwright loaded the local Nuxt development app. Only its Dexie dependency was replaced, bundling the published version and the local build with identical esbuild settings. The harness verified the constructor used by Or3DB.

Each run created a new disposable database with 1,000 threads and 14,990 messages. The longest conversation includes 1,000 tool rows that the app excludes from searchable content. The test excluded one warm-up per build. Short operations were repeated inside each run and averaged before computing the medians. Only warm-ups collected native request counts. The app's own workspace probe installs its usual query observer. Other operations use a second connection to that fixture.

The tests use real search, sidebar, history and turn functions. Title filtering and missing-attachment scans exercise their database queries separately from UI rendering or deletion. The refresh timings cover preparation of search resources via loadRecords. They exclude subsequent search indexing. No paid calls, remote sync, model generation or live data were involved. Six pairs provide an engineering comparison with limited precision.

## First pass

The first pass used a cursor for recent threads. It also read unrestricted equality result sets. The final implementation caps the initial filter prefix at 8,192 rows and resumes with a cursor. The transcript timing changed direction between these two runs, so this first pass is retained for comparison. [Raw data](first-pass.json).

| Operation | Stock, ms | Fork, ms | Stock / fork | Fork faster |
|---|---:|---:|---:|---:|
| Read 51 recent threads | 3.03 | 3.98 | 0.76× | 1/6 |
| Filter 1,000 thread titles | 18.98 | 11.07 | 1.72× | 6/6 |
| Read sidebar page | 16.10 | 14.20 | 1.13× | 3/6 |
| Expand thread family | 3.10 | 3.30 | 0.94× | 2/6 |
| Load 10 messages | 0.55 | 0.56 | 1.00× | 3/6 |
| Load 5,000 messages | 183.98 | 173.07 | 1.06× | 5/6 |
| Save a user and assistant turn | 6.25 | 5.49 | 1.14× | 4/6 |
| Load search data | 584.75 | 441.95 | 1.32× | 5/6 |
| Build search index | 302.60 | 329.35 | 0.92× | 2/6 |
| Prepare updated search content after 1,000 edits | 282.40 | 207.60 | 1.36× | 6/6 |
| Prepare search content after one more edit | 229.30 | 185.50 | 1.24× | 5/6 |
| Read 1,000 messages by ID | 30.68 | 25.95 | 1.18× | 6/6 |
| Change 1,000 messages | 265.40 | 230.90 | 1.15× | 5/6 |
| Rewrite 1,000 unchanged messages | 258.38 | 242.53 | 1.07× | 3/6 |
| Scan for an absent file reference | 605.90 | 345.40 | 1.75× | 4/6 |
| Seed workspace | 2743.50 | 2824.50 | 0.97× | 3/6 |

## Reproduce

Start a disposable OR3 Chat checkout with dependencies installed.

```sh
OR3_E2E_PERFORMANCE=true SSR_AUTH_ENABLED=false OR3_SYNC_ENABLED=false OR3_CLOUD_SYNC_ENABLED=false OR3_STORAGE_ENABLED=false OR3_BACKGROUND_STREAMING_ENABLED=false PW_PORT=3151 bun run dev -- --host 127.0.0.1 --port 3151
```

After [building the fork and installing the test dependencies](../../README.md#build-and-verify), run these commands from `test/or3`. The report generator uses the saved results in this directory. Fresh benchmark outputs go to the current working directory.

```sh
export OR3_CHAT=/path/to/or3-chat
DISK=1 node chatbench.mjs
node chat-native.mjs
DISK=1 TRANSCRIPTS=1 ROUNDS=16 node chatbench.mjs
node history/v8/report.mjs
```
