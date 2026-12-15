# Default API measurements

Chromium 156.0.8078.79 on Linux with a persistent profile. The stock and ordinary schema tables used the same primary key and strict durability to match the standalone table. Neither fork API received any performance flags. Each workload ran once for warm-up and seven times in rotating order. Times are medians in milliseconds. Ratios divide stock time by the corresponding fork time.

| Workload | Stock Dexie 4.4.7 | Ordinary fork | Gain | Standalone fork | Gain |
|---|---:|---:|---:|---:|---:|
| 512 concurrent puts | 441.040 | 37.250 | 11.84× | 5.345 | 82.51× |
| 4000-row bulkPut | 223.055 | 220.755 | 1.01× | 5.425 | 41.12× |
| 4000 shuffled keys, warm | 69.925 | 18.415 | 3.80× | 0.500 | 139.85× |
| Reopen and get one key | 1.000 | 0.795 | 1.26× | 1.035 | 0.97× |

The ordinary fork uses `new Dexie(name)` with a schema and stores one native record per row. Concurrent writes on the same table can share a transaction. The dense shuffled read uses a key probe followed by a range read. An existing bulkPut already uses one transaction and still needs one write request per record.

The standalone fork uses `Dexie.openTable(name)` with a separate database, a Web Lock and one owner. It packs consecutive IDs into pages and keeps records in memory. The warm bulk read uses that memory copy. Concurrent writes can share the same commit and failure boundary. The reopen row measures closing and reopening a database in the same browser process, including the first read. It excludes browser startup and does not measure a fresh process.

The benchmark updates 4,000 records with numeric IDs, short message text and a revision. The first workload updates 512 of those records with concurrent puts. It checks returned results and compares every row after each write workload and the standalone data after reopening. Results depend on data shape, browser and hardware.

After [building and installing the test dependencies](../../README.md#build-and-verify), run `npm run bench:defaults` from `test/or3`.

[Benchmark](../../defaultbench.mjs) · [Raw samples](defaultbench.json)
