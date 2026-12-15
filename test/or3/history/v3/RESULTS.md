# IndexedDB bottlenecks

Chromium 156.0.8078.79 on Linux. The [benchmark](../../bottlenecks.mjs) compares the built modern module with Dexie 4.4.7 from npm. Each row reports the median of seven timed rounds per implementation after a warm-up. Order alternates. Speedup is the ratio of medians. Results below 1× are slower. These are synthetic workloads in one browser.

## End-to-end measurements

The baseline is stock Dexie except for the explicit in-memory structuredClone control. The fork uses the experimental resident table except for the standard count. Both databases have only a primary key. Timings include strict commit completion for writes. Validation runs outside the timer.

| Workload | Baseline ms | Fork ms | Speedup |
|---|---:|---:|---:|
| 64 sequential strict commits | 29.090 | 33.710 | 0.86× |
| 2048 concurrent puts | 717.875 | 5.050 | 142.15× |
| 2048 concurrent two-row bulk puts | 851.525 | 9.000 | 94.61× |
| 10000-row bulkPut | 312.085 | 13.360 | 23.36× |
| 10000 awaited puts in one strict transaction | 1402.730 | 16.690 | 84.05× |
| 10000-row bulkGet | 186.885 | 0.850 | 219.86× |
| 10000-row each | 137.440 | 0.830 | 165.59× |
| offset and limited count, standard layout | 124.205 | 0.735 | 168.99× |
| reopen and first get | 0.940 | 43.465 | 0.02× |
| first snapshot after replacement | 19.875 | 5.150 | 3.86× |
| mutable nested toArray | 20.000 | 14.130 | 1.42× |
| 12 nested reads, structuredClone vs warm snapshot | 143.325 | 0.640 | 223.95× |
| 12 nested reads, IndexedDB vs warm snapshot | 231.885 | 0.625 | 371.02× |

## How to interpret the numbers

- **Transactions.** The resident configuration uses `groupCommit: 'writes'`. The concurrent cases share success or failure within a group. Serial puts still require one strict commit each. No writes are acknowledged ahead of commit.
- **Requests.** The resident engine stages puts and stores up to 256 changes per journal page. The one-transaction comparison awaits each put separately on both sides. The single bulkPut comparison shows what happens when the caller already batches. Warm bulkGet uses the in-memory copy and returns separate objects.
- **Iteration.** Both each calls collect all 10,000 rows in key order. The resident visitor receives independent copies without a native cursor. The standard count uses one native count and applies the offset and limit without reading 8,000 records.
- **Cloning.** Each repeated read visits all 2,000 nested records and calculates a checksum. The immutable path shares a validated, frozen array. The structuredClone control starts with a materialized array in memory. The first snapshot row includes validation after replacing every record. The mutable toArray row includes fresh copies.
- **Reopening.** The table contains 10,000 messages. After 5 automatic checkpoints, reopening replays 30,000 logged changes across 120 pages. This cost and the RAM needed for the mirror matter for short sessions. Reopening includes closing the previous owner. The test compares every row after replay.

## Changes since the previous fork

The [incremental comparison](../../incremental.mjs) uses the previous fork commit `34824b77` as the baseline. The earlier resident engine already grouped individual puts and packed journal writes. For the two-row workload it uses `groupCommit: true` and the new build uses `groupCommit: 'writes'`. The count uses ordinary Dexie tables on both builds.

| Workload | Previous ms | Current ms | Speedup |
|---|---:|---:|---:|
| 2,048 concurrent two-row bulk puts | 920.450 | 7.815 | 117.78× |
| Offset 250, limit 8,000, count | 119.470 | 0.755 | 158.24× |

## Reproduction

Follow the [build instructions](../../README.md#build-and-verify). From `test/or3`, run `npm run bench:bottlenecks`. For the incremental comparison, build revision `34824b77` separately, then run `OR3_PREVIOUS=/absolute/path/to/previous/dist/modern/dexie.mjs node run.mjs incremental` from this checkout's test directory. See the [stock comparison samples](bottlenecks-10000.json) and [previous fork samples](incremental.json).
