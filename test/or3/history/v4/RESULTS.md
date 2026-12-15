# Resident journal and read performance

These benchmarks use Chromium 156.0.8078.79 on Linux and the modern module. Each measurement is the median of seven timed runs after one warm-up, with the order alternating. Ratios divide the baseline median by the current median. Below 1× means slower. Expect larger variation on sub-millisecond operations.

## What changed since the previous fork

The [journal benchmark](../../journal.mjs) runs the same resident API on commit [a98ec260](https://github.com/Saluana/or3-dexie/commit/a98ec260bcdbb1e6fa0c2e3aa1684ab124697c0d) and the current build. Both use `groupCommit: 'writes'` and strict durability. For serial puts the caller waits for each transaction before starting the next one. For the burst, puts share an atomic commit. The 10,000-row bulk write replaces every row. The 100-row write touches 1% of the table.

| Workload | Prior fork ms | Current ms | Speedup |
|---|---:|---:|---:|
| 64 independent strict commits | 30.850 | 20.985 | 1.47× |
| 2,048 concurrent puts | 4.165 | 3.105 | 1.34× |
| 10,000-row bulkPut | 20.405 | 14.910 | 1.37× |
| 10,000-row bulkGet | 0.800 | 0.405 | 1.98× |
| 1,000 scattered keys | 0.090 | 0.080 | 1.13× |
| 10,000-row each | 0.680 | 0.530 | 1.28× |
| 100-row partial bulkPut | 0.710 | 0.460 | 1.54× |
| Reopen after checkpoint | 16.085 | 15.730 | 1.02× |
| Reopen after three full replacements | 60.600 | 16.290 | 3.72× |
| Mutable nested toArray | 13.055 | 3.105 | 4.20× |
| Mutable nested toArray after snapshot | 13.835 | 3.500 | 3.95× |
| 12 warm snapshot scans | 0.830 | 0.830 | 1.00× |

- **Durability.** Writes queue journal pages directly in a single native readwrite transaction. Timing includes transaction completion. The tests check asynchronous page failure, synchronous failure and explicit abort. The journal benchmark also writes in each version and reopens in the other.
- **Reopening.** After a manual checkpoint both builds replay 40 pages. After three further complete replacements, the old build replays 160 pages and the new build replays 40. This optimization reduces replay work when a batch covers all the keys. Applications with only partial updates still pay the normal replay cost.
- **Reads.** A cached array of references in key order trades memory for faster iteration and matching bulk reads. The scattered control uses a deterministic stride. The two nested read cases return mutable copies of 2,000 records, including after the immutable snapshot has been created. The first read of a new ordering may also require sorting.

## Comparison with stock Dexie 4.4.7

The [same benchmark as round three](../../bottlenecks.mjs) uses synthetic messages with a single primary key. The fork column uses the single-owner resident table with a separate journal, except for the count using the ordinary Dexie API. Resident reads are warm except for the reopen measurement. Query results and write state are compared outside the timed sections.

| Workload | Baseline ms | Current ms | Speedup |
|---|---:|---:|---:|
| 64 sequential strict commits | 29.285 | 18.165 | 1.61× |
| 2,048 concurrent puts | 710.335 | 3.060 | 232.14× |
| 2,048 concurrent two-row bulk puts | 749.525 | 6.315 | 118.69× |
| 10,000-row bulkPut | 322.785 | 11.515 | 28.03× |
| 10,000 awaited puts in one strict transaction | 1519.495 | 17.355 | 87.55× |
| 10,000-row bulkGet | 231.555 | 0.460 | 503.38× |
| 10,000-row each | 152.410 | 0.810 | 188.16× |
| offset and limited count, standard layout | 123.430 | 0.795 | 155.26× |
| reopen and first get | 0.930 | 14.130 | 0.07× |
| first snapshot after replacement | 20.370 | 4.895 | 4.16× |
| mutable nested toArray | 18.495 | 3.295 | 5.61× |
| 12 nested reads, structuredClone vs warm snapshot | 156.610 | 1.270 | 123.31× |
| 12 nested reads, IndexedDB vs warm snapshot | 240.140 | 1.270 | 189.09× |

The bulk write, independent strict commits and reopen measurements are important controls. The resident journal loads the dataset into memory on open. Stock Dexie can fetch one key directly. Concurrent calls on the resident table can share failure and commit boundaries. A transaction with 10,000 awaited puts uses one strict commit on each side, with the resident engine staging changes in memory. The structuredClone control starts with an in-memory array and the warm snapshot shares immutable data. Both visit every record on each of 12 reads. These measurements do not predict a universal speedup.

## Reproduction

Follow the [build instructions](../../README.md#build-and-verify) and build `a98ec260` separately for the previous module. Run each benchmark on its own from `test/or3`.

```sh
OR3_PREVIOUS=/absolute/path/to/previous/dist/modern/dexie.mjs node run.mjs journal
npm run bench:bottlenecks
```

[Previous fork samples](journal-10000.json) · [Stock comparison samples](bottlenecks-10000.json) · [Earlier results](../v3/RESULTS.md)
