# Dexie 4.4.7 performance experiment

Five of 15 workloads exceeded 80× at 30,000 rows. The largest gains came from replacing cursor scans with native counts and eliminating quadratic range planning. Reading 9,000 complete records with `anyOf` improved 2.3×. The unchanged controls show the cost of fetching and cloning data in Chromium.

## Measurements

Median elapsed milliseconds in headless Chromium 156.0.8078.79 on Linux, using browser IndexedDB. Speedup divides the stock median by the experimental median. The last column shows speedup when the table holds 3,000 rows. Small timings are especially sensitive to timer resolution and machine load.

| Operation | Stock ms | Fork ms | 30k speedup | 3k speedup |
|---|---:|---:|---:|---:|
| primary index keys | 235.8 | 28.5 | 8.3× | 8.8× |
| offset count | 411.4 | 1.1 | 374.0× | 100.0× |
| offset key page | 39.9 | 5.2 | 7.7× | 8.7× |
| offset row page | 75.8 | 41.1 | 1.8× | 1.8× |
| anyOf count | 146.7 | 0.9 | 163.0× | 30.5× |
| anyOf index keys | 89.3 | 0.9 | 99.2× | 19.8× |
| sparse anyOf, 10 IDs | 2.3 | 1.1 | 2.1× | 2.8× |
| anyOf primary keys | 85.8 | 10.6 | 8.1× | 6.8× |
| anyOf full rows | 147.2 | 63.0 | 2.3× | 3.2× |
| disjoint range count | 376.9 | 1.2 | 314.1× | 80.5× |
| exclude 4000 IDs, first page | 60.2 | 3.0 | 20.1× | 15.6× |
| exclude 12000 IDs, first page | 482.2 | 3.6 | 133.9× | 111.4× |
| remove 30000 of 60000 array IDs | 73.4 | 9.2 | 8.0× | 6.4× |
| plain full scan (control) | 225.1 | 209.4 | 1.1× | 1.0× |
| 100 sequential gets (control) | 18.7 | 18.2 | 1.0× | 1.4× |

## What changed

- Simple offset counts subtract the skipped prefix from an IndexedDB count. Eligible offset pages fetch a bounded extra prefix and slice it off. Deep offsets retain the cursor.
- Small equality sets and disjoint ranges use ordered DBCore count or bulk read requests in the same transaction. Limited reads stop once the page fills. The implementation caps fan-out at 32 ranges. It uses the original paths for filters, unions, reading hooks, and live query reads.
- Primary index `keys()` can use `getAllKeys`. For exact string or number matches on a secondary index, `keys()` repeats the known index key once per matching row. `primaryKeys()` still retrieves actual record IDs.
- `noneOf` builds adjacent ranges in one pass. `inAnyRange` sorts and merges them in O(n log n) time, copying the pairs to avoid mutating caller data. Large array removals build a Set for membership checks and retain the original sort.
- The experiment adds no application-level data cache and changes no schema or durability setting.
