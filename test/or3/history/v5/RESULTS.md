# Persistent storage benchmarks

Chromium 156.0.8078.79 on Linux, stock Dexie 4.4.7 and the modern fork module. These tests use persistent Chromium profiles on the cloud machine. Earlier benchmark rounds used Playwright private contexts. Their strict transaction requests did not measure the cost of writing to a persistent profile. Avoid comparing absolute times between the two environments.

## End-to-end results

All times are medians in milliseconds. Speedup divides the stock median by the paged median. The resident and paged APIs store data separately and have different features. Each benchmark uses only a primary key. The [paged API](../../README.md#paged-tables) has no secondary indexes or subscriptions.

| Operation | Stock | Resident | Paged | Paged speedup |
|---|---:|---:|---:|---:|
| 64 independent strict puts | 73.220 | 48.870 | 44.265 | 1.65× |
| 10,000 ordered messages | 507.845 | 25.135 | 7.720 | 65.78× |
| 10,000 shuffled messages | 508.445 | 29.040 | 5.505 | 92.36× |
| 10,000 numeric events | 464.170 | 23.925 | 3.395 | 136.72× |
| 9,600 messages with partial edges | 510.965 | 23.430 | 9.710 | 52.62× |
| 1,000 scattered updates | 39.170 | 2.885 | 47.220 | 0.83× |
| 10,000 varied message bodies | 456.885 | 25.415 | 10.915 | 41.86× |
| Reopen and read one key | 2.395 | 21.970 | 1.980 | 1.21× |
| Shared-process restart and read one key | 11.305 | 39.475 | 6.140 | 1.84× |
| Isolated restart and read one key | 46.695 | 62.395 | 31.820 | 1.47× |

The main suite uses 10,000 existing records, a warm-up and seven timed rounds with rotating order. It compares return values and checks the full contents of each table after every write workload outside the timer. Each bulk write is a single call that waits for the strict transaction to complete. Each independent put finishes before the next begins.

The ordered and shuffled messages contain repeated padding. The shuffled order uses a fixed permutation. Numeric events contain four numbers. The unaligned batch starts at key 137. The scattered batch uses a deterministic stride over 10,000 keys. The varied text control uses 132 pseudorandom printable characters per row. Data generation is untimed. Dense batches cross 80× in some cases. The ordered and shuffled results overlap across individual samples, so the ordering difference alone cannot establish that shuffling helps. Scattered updates use one request per record and can be slower than stock.

## Independent writes

The target for all 64 puts was **0.915 ms**, or 14.3 microseconds per commit. The paged implementation took 44.265 ms. Native controls on the same browser provide context for that gap.

| Diagnostic for 64 writes | Median ms |
|---|---:|
| Direct IndexedDB, automatic commit | 43.750 |
| Direct IndexedDB, explicit commit | 42.820 |
| Synchronous portion of the explicit commit loop | 3.460 |
| Direct OPFS writes with one flush each | 13.290 |

Each IndexedDB control checks strict durability and waits for completion. The synchronous portion covers starting the transaction, issuing the put and commit, and registering completion handlers. Most time elapsed waiting for the browser. This includes scheduling and storage work. The test does not isolate device flush time. The worker-based origin-private file system (OPFS) diagnostic overwrites 160-byte slots with a synchronous access handle and flushes each one. It lacks IndexedDB transaction recovery and is only a cost probe. These numbers are observations for this system, not universal lower bounds.

## Cold reads

The primary cold-read control gives each implementation its own fresh Chromium process for each of seven reads. All processes reuse the same persistent profile and origin. Timing starts after JavaScript imports, immediately before opening the database, and includes the first key lookup. The OS file cache may still be warm. Browser startup itself is excluded. A native control reads the stock database directly. Every returned row is verified. There is no warm-up in this suite.

| Implementation | Open alone, ms | Open and fetch, ms |
|---|---:|---:|
| stock | 45.305 | 46.695 |
| resident | 62.190 | 62.395 |
| paged | 30.465 | 31.820 |
| native | 30.715 | 31.400 |

An 80× isolated cold read would take 0.584 ms. The direct native open alone took 30.715 ms. The paged table fetches the relevant page and point edit without replaying the resident journal. The other restart row in the main suite opens three databases in rotating order inside each new process, so later opens can benefit from shared storage initialization. It uses the varied text data. The isolated suite uses the original padded messages.

In an already running browser, a separate small native store opened in 0.240 ms and returned a key in 0.410 ms including open. This control has only 64 rows.

## Bulk write timing

The synchronous interval ends when the JavaScript call returns its promise. It includes input checks, any packing and immediately queued requests. Promise resolution also includes deferred work and commit. These are medians of separately recorded intervals, so their sums can differ from end-to-end medians.

| Paged write | Before promise, ms | From promise to completion, ms |
|---|---:|---:|
| 10,000 ordered messages | 4.290 | 1.620 |
| 10,000 shuffled messages | 4.225 | 1.145 |
| 10,000 numeric events | 1.985 | 1.255 |
| 9,600 messages with partial edges | 4.410 | 5.510 |
| 1,000 scattered updates | 10.190 | 37.030 |
| 10,000 varied message bodies | 5.385 | 5.745 |

## Reproduction

Follow the [build instructions](../../README.md#build-and-verify). Run `npm run bench:durable` in `test/or3` with no other benchmarks running. The scripts use and remove dedicated temporary profiles. They verify clean restart persistence and do not simulate power loss.

[Main benchmark](../../durable.mjs) · [Main samples](durable.json) · [Isolated restart benchmark](../../restart.mjs) · [Restart samples](restart.json)
