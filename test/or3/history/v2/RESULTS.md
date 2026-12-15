# Measured results

Chromium 156.0.8078.79 on Linux, comparing the modern ES module from Dexie 4.4.7 with the experimental fork. All times are medians in milliseconds. Each speedup divides the stock median by the median for the specified alternative. Below 1× means slower. Small timings are sensitive to browser timer resolution. All samples are included in the JSON files.

## General operations

The standard fork uses the original object-store layout. The resident table keeps a private memory copy backed by a separate packed journal. All three use a primary key only, 10,000 synthetic messages and strict IndexedDB durability. The resident column uses groupCommit for concurrent puts. Ordinary sequential puts still commit individually. The table is already open except in the final row.

| Workload | Stock ms | Standard fork ms | Standard gain | Resident ms | Resident gain |
|---|---:|---:|---:|---:|---:|
| bulkPut all | 328.5 | 327.0 | 1.00× | 16.7 | 19.73× |
| get 1000 random sequential | 161.8 | 153.0 | 1.06× | 0.955 | 169.47× |
| bulkGet random | 19.3 | 19.7 | 0.98× | 0.435 | 44.29× |
| bulkGet dense | 193.2 | 80.3 | 2.41× | 0.705 | 274.09× |
| toArray | 63.3 | 62.9 | 1.01× | 0.765 | 82.76× |
| transaction 300 gets | 26.9 | 31.9 | 0.84× | 0.250 | 107.42× |
| transaction 300 puts | 40.0 | 42.3 | 0.95× | 1.545 | 25.91× |
| transaction 1000 puts | 137.6 | 136.4 | 1.01× | 2.510 | 54.81× |
| transaction 300 read-modify-writes | 76.7 | 76.0 | 1.01× | 1.520 | 50.48× |
| 50 independent puts | 15.3 | 14.7 | 1.04× | 17.0 | 0.90× |
| 300 concurrent puts | 75.3 | 72.9 | 1.03× | 1.320 | 57.02× |
| 1000 concurrent puts | 265.2 | 273.8 | 0.97× | 2.305 | 115.05× |
| bulkPut 1000 random | 27.8 | 31.5 | 0.88× | 1.915 | 14.50× |
| reopen + first get | 0.875 | 0.665 | 1.32× | 18.6 | 0.05× |

Each scenario ran once per build to warm up, then 7 timed rounds in rotating order. The input payloads match across builds. The test checks returned data or written state after every run and compares all rows after reopening. Pseudorandom IDs follow a deterministic stride. The resident table performed 3 automatic checkpoints during these workloads and had 11000 logged entries across 44 pages before reopening.

## Effect of write batch size

Both transaction columns await one put at a time within a single committed transaction. Both bulk columns issue one bulkPut for the entire batch. Each pair receives the same freshly generated messages with shuffled keys, a new revision and new random text. Grouping of concurrent puts is disabled. The timing includes the final commit. The test verifies every affected row and the full resident table after replay.

| Records | Stock transaction ms | Resident transaction ms | Gain | Stock bulk ms | Resident bulk ms | Gain |
|---:|---:|---:|---:|---:|---:|---:|
| 10 | 2.900 | 0.800 | 3.62× | 1.200 | 0.700 | 1.71× |
| 100 | 16.8 | 1.000 | 16.80× | 2.800 | 1.000 | 2.80× |
| 1000 | 152.6 | 4.000 | 38.15× | 32.6 | 2.600 | 12.54× |
| 3000 | 487.1 | 6.700 | 72.70× | 106.0 | 7.200 | 14.72× |
| 6000 | 901.2 | 9.600 | 93.88× | 173.8 | 9.200 | 18.89× |

The scale test uses 7 timed rounds after one warm-up. It includes 4 automatic checkpoints. The two APIs expose the cost of awaiting each native request. Applications already using bulkPut should use the two bulk columns to estimate the potential gain.

## Standard reads

5000 rows, 5 timed rounds after one warm-up, default browser durability.

| Workload | Stock ms | Standard fork ms | Gain |
|---|---:|---:|---:|
| denseBulkGet | 86.8 | 37.9 | 2.29× |
| filterCount | 71.8 | 44.7 | 1.61× |
| filterToArray | 64.8 | 34.0 | 1.91× |
| filterPage | 9.000 | 6.100 | 1.48× |
| filterReverse | 60.4 | 36.3 | 1.66× |

## Standard writes

3000 rows, 5 timed rounds after one warm-up, default browser durability.

| Workload | Stock ms | Standard fork ms | Gain |
|---|---:|---:|---:|
| 100 sequential updates | 86.3 | 76.6 | 1.13× |
| 100 standalone put | 45.4 | 46.6 | 0.97× |
| bulk put | 165.3 | 143.8 | 1.15× |
| raw IndexedDB put in one transaction | 159.3 | 167.1 | 0.95× |
| bulk delete | 198.2 | 11.6 | 17.09× |
| bulk delete unindexed | 183.6 | 7.300 | 25.15× |

## Original collection workloads

30000 rows, 5 timed rounds after one warm-up, default browser durability.

| Workload | Stock ms | Standard fork ms | Gain |
|---|---:|---:|---:|
| primary index keys | 266.4 | 29.7 | 8.97× |
| offset count | 388.9 | 1.200 | 324.08× |
| offset key page | 35.9 | 4.900 | 7.33× |
| offset row page | 70.9 | 38.6 | 1.84× |
| anyOf count | 150.4 | 1.000 | 150.40× |
| anyOf index keys | 86.8 | 1.000 | 86.80× |
| sparse anyOf, 10 IDs | 2.800 | 1.000 | 2.80× |
| anyOf primary keys | 85.4 | 9.900 | 8.63× |
| anyOf full rows | 134.6 | 61.9 | 2.17× |
| disjoint range count | 346.2 | 1.300 | 266.31× |
| exclude 4000 IDs, first page | 55.7 | 3.100 | 17.97× |
| exclude 12000 IDs, first page | 475.0 | 3.400 | 139.71× |
| remove 30000 of 60000 array IDs | 71.4 | 9.900 | 7.21× |
| plain full scan (control) | 208.1 | 199.3 | 1.04× |
| 100 sequential gets (control) | 20.1 | 18.2 | 1.10× |

Each script runs in a fresh Playwright browser context. Setup, input construction and post-operation validation are outside the timers. In each JSON file the order of the sample arrays matches the timing columns. Warm reads use freshly copied values. The resident replay test closes and reopens handles within a browser session. It does not simulate a machine restart or power failure.
