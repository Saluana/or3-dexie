# OR3 Chat with the drop-in package

**I would keep OR3 Chat on stock Dexie for now.** Filtering 1,000 thread titles was 2.59× faster in the fork and won all six pairs. Reading 1,000 shuffled message IDs was 1.21× faster at the median and won four pairs. Those results apply to direct database calls. The sidebar and 1,000-message rewrite were slower in five of six pairs. Neither loading conversations nor saving a turn showed a consistent benefit. There is no demonstrated overall speedup.

## Test setup

- OR3 Chat 0.1.148 at `8cf25634f67b50dffc2817885377e1ecdde15278`, running the Nuxt development server offline. Both sides loaded the same app and used its own Or3DB, history hooks, sidebar, search and message functions. Only the Vite dependency for Dexie changed. Both package entries were bundled with the same esbuild settings. The harness checks that Or3DB extends the selected constructor.
- Chromium 156.0.8078.79 on Linux, local IndexedDB and temporary disk profiles. The stock dependency is the published Dexie 4.4.7 package. The fork uses the standard constructor and default options. The lab builds were excluded.
- One excluded warm-up and six measured pairs, alternating which package ran first. Each run created a disposable database with 1,000 threads and 14,990 messages, including one thread with 5,000 messages and some large tool payloads. Search content digests, row counts, message ordering by requested ID and saved turn counts were checked.
- Values are median milliseconds per operation. A negative time change is faster. The final column counts the pairs in which the fork took less time. Short operations were repeated within each run. The benchmark averages those calls before comparing runs.
- Search and sidebar measurements use the application's workspace-scale probe, which installs a request observer. The separate message and filter measurements use a second Or3DB connection without that observer. The title filter is a direct database workload from the populated-workspace benchmark. The command palette has a separate loading and indexing pipeline.
- Results cover local data operations only. They exclude network requests, model generation, full UI rendering and production startup. These small samples do not establish statistical significance.

## Disk profiles after tuning

| Operation | Stock, ms | Fork, ms | Change in time | Fork faster |
|---|---:|---:|---:|---:|
| Seed workspace | 2760.05 | 2572.05 | -6.8% | 4/6 |
| Load search data | 677.35 | 645.35 | -4.7% | 4/6 |
| Build search index | 311.80 | 320.90 | +2.9% | 2/6 |
| Read sidebar page | 12.60 | 15.10 | +19.8% | 1/6 |
| Expand thread family | 2.70 | 2.60 | -3.7% | 3/6 |
| Read 51 recent threads | 2.73 | 2.97 | +8.8% | 3/6 |
| Filter 1,000 thread titles | 19.22 | 7.43 | -61.3% | 6/6 |
| Load 10 messages | 0.51 | 0.55 | +8.8% | 3/6 |
| Load 5,000 messages | 173.55 | 184.98 | +6.6% | 2/6 |
| Read 1,000 messages by ID | 35.47 | 29.23 | -17.6% | 4/6 |
| Rewrite 1,000 messages | 232.02 | 255.52 | +10.1% | 1/6 |
| Save user and assistant turn | 5.03 | 5.48 | +9.1% | 3/6 |

## What changed

The first version probed the key range and then requested all matching string-keyed values at once. On this fixture the fork lost all six pairs for 1,000 shuffled IDs in both the [disk comparison](before-disk.json) and the [private-context comparison](before-memory.json). The disk median was 51.67 ms against 30.47 ms for stock. Reducing request count alone made a poor prediction of latency.

The revised version issues disjoint reads of up to 32 records after verifying the key range. The 1,000-message read now takes one key probe and 32 value requests in a single readonly transaction. The requested order is reconstructed after the reads. A gap containing another record causes a fallback to the original point lookups. Repeated keys retain independent objects.

The title scan uses two value reads in place of 1,000 cursor continuations. Other app work is less affected. A transcript loads through one indexed bulk read in both packages. OR3 Chat installs creation and update hooks to track history revisions. Each 1,000-message rewrite still issued 1,000 reads and 1,000 writes in each package. Each local turn still used one transaction, six point reads, two range reads and four writes. Native call counts were collected during warm-up only and are available in the [raw disk data](after-disk.json).

## Reproduction

Install the dependencies in a disposable OR3 Chat checkout, then run its server locally.

```sh
OR3_E2E_PERFORMANCE=true SSR_AUTH_ENABLED=false OR3_SYNC_ENABLED=false OR3_CLOUD_SYNC_ENABLED=false OR3_STORAGE_ENABLED=false OR3_CLOUD_STORAGE_ENABLED=false OR3_BACKGROUND_STREAMING_ENABLED=false PW_PORT=3151 bun run dev -- --host 127.0.0.1 --port 3151
```

After [building the fork and installing the test dependencies](../../README.md#build-and-verify), run from `test/or3`.

```sh
OR3_CHAT=/path/to/or3-chat DISK=1 node chatbench.mjs
```

Results are written to `chatbench-disk.json`. Omit `DISK=1` for private browser contexts and `chatbench.json`. Each run generates new synthetic data. The earlier implementation is available at `1579b9f3`.

Run `node history/v7/report.mjs` from `test/or3` to generate a standalone interactive HTML report from the three saved datasets.

## Before tuning, disk profiles

| Operation | Stock, ms | Fork, ms | Change in time | Fork faster |
|---|---:|---:|---:|---:|
| Seed workspace | 3019.95 | 2774.10 | -8.1% | 3/6 |
| Load search data | 721.75 | 759.20 | +5.2% | 3/6 |
| Build search index | 358.90 | 325.75 | -9.2% | 4/6 |
| Read sidebar page | 15.50 | 15.90 | +2.6% | 3/6 |
| Expand thread family | 2.60 | 2.90 | +11.5% | 2/6 |
| Read 51 recent threads | 2.74 | 2.44 | -10.9% | 5/6 |
| Filter 1,000 thread titles | 19.70 | 8.13 | -58.7% | 6/6 |
| Load 10 messages | 0.53 | 0.80 | +50.9% | 2/6 |
| Load 5,000 messages | 220.60 | 228.52 | +3.6% | 3/6 |
| Read 1,000 messages by ID | 30.47 | 51.67 | +69.6% | 0/6 |
| Rewrite 1,000 messages | 243.02 | 262.38 | +8.0% | 3/6 |
| Save user and assistant turn | 5.12 | 5.70 | +11.2% | 2/6 |
