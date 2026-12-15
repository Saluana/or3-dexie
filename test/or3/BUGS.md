# Longstanding correctness defects in Dexie

I ran the same regression cases in Chromium 156.0.8078.79 against published npm modules with a fresh database for each run. The cases use explicit expected results. The counts describe failing assertions, including several manifestations of the same bug. They do not establish whether upstream developers knew about each one.

| Module | Failed checks | Passed |
|---|---:|---:|
| Dexie 3.2.4 | 13 | 1 |
| Dexie 4.0.11 | 14 | 1 |
| Dexie 4.4.7 | 14 | 1 |
| Experimental fork | 0 | 15 |

The older 3.2.4 release lacks `bulkUpdate`, so that check ran only on 4.x. All other failures reproduced on all three stock versions. The passing control checks that `distinct()` still runs before a limit.

| Failure | Reproduction on stock | Change in the fork |
|---|---|---|
| Lost and duplicated records in `or()` and `distinct()` | With 18 different keys, an OR query emitted 11 rows and a multi-entry distinct scan emitted 10. Both returned the same `"__proto__"` record twice. Plain stringification also conflated keys such as `1`, `"1"` and `[1]`. | Deduplicate with a Set and type-aware identities. Encode dates by timestamp, binary keys by bytes, and arrays with length-delimited parts. |
| Cursor state survives execution | The same distinct query counted 6, then 0. A filtered `anyOf(1,5)` returned `[1,5]`, then `[5]`. Reusing `inAnyRange()` also skipped matches. Reverse clones of set, range and case-insensitive queries could throw DataError. | Allocate filter state and cursor positions per execution. Traverse the sorted input in the chosen direction without reordering a shared array. |
| Reverse exclusions miss valid rows | With groups 0, 1 and 2, `noneOf(1,1,3).reverse()` dropped group 2. | Traverse ranges from the final entry when descending, so a repeated boundary cannot hide the nonempty range at the same lower bound. |
| Key reads leak settings or skip a stop condition | After `keys()`, `each()` saw undefined rows. After `uniqueKeys()`, `keys()` lost repeats. An `until()` predicate requiring values saw no row values on key cursors and returned all six keys instead of two. | Keep key and uniqueness settings local to the read. Request values for stop predicates. |
| Missing error positions in `bulkUpdate()` | Skip a missing key, then attempt two writes violating a unique index. The reported failed positions were `[2]` instead of `[1,2]`. | Map each failure to a fresh output object. Updating the old map in place overwrote a pending failure. |

## Evidence and scope

See `bugs.mjs` for runnable cases and [history.json](history/v2/history.json) for expected and actual stock results plus SHA-256 hashes. The 3.2.4 and 4.0.11 files came from `dist/dexie.mjs`. The 4.4.7 file came from `dist/modern/dexie.mjs`. To repeat a historical comparison, load the desired package file as the stock module in the browser runner and leave the experimental module as the comparison build.

The broader 513-check suite now computes expected results directly for 16 cases involving reverse duplicate exclusions or key projections after `until()`. The stock implementations reproduce incorrect results for these query shapes. The changes affect internal collection callbacks, so extensions that inspect private collection state need their own compatibility checks. The mixed-key representation uses extra memory for compound and binary keys.
