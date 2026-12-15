# OR3 Dexie experiments

These experiments build from TypeScript on top of upstream commit `c293506814563ee55b5b2f5075370f271c7af87e`. The same source builds the standard, modern, and UMD bundles. The version remains 4.4.7. Load only one Dexie build per application because the package wrapper shares a singleton.

[OR3 Chat timings and native request counts](history/v9/RESULTS.md) compare the drop-in build to stock Dexie in Chromium. See the [previous run](history/v8/RESULTS.md) for the earlier read optimizations.

## Defaults

The installed package uses the standard Dexie constructor, schema, table methods and transaction boundaries. IndexedDB holds one native record per row. The package test installs a fresh tarball offline, checks CommonJS and ESM exports against stock and compiles a TypeScript application. The browser test alternates stock and fork on the same database, aborts an independent write, interleaves a raw writer, verifies atomic outbox capture, and reopens a schema upgrade with stock Dexie.

## Experimental builds only

The `tools/tmp/modern/or3-lab.mjs` and `tools/tmp/or3-lab.mjs` fixtures retain earlier experiments for reproducibility. They are excluded from the installable package. Grouping adjacent independent operations can change abort boundaries or hide a raw writer. The lab enables that grouping by default and permits `{groupCommit: false}` for comparison. The [v6 measurements](history/v6/RESULTS.md) describe that older configuration.

The lab helper `Dexie.openTable('messages')` combines the paging and resident implementations.

- Use plain cloneable records with an own numeric or string `id`. The table supports `get`, `bulkGet`, `put`, `bulkPut`, `delete`, `bulkDelete`, `clear`, `toArray`, `each`, `getSnapshot`, `snapshot`, `transaction` and `close`. It has no secondary indexes, hooks, live subscriptions, sync or cross-table transactions.
- Pending writes share a strict commit by default, with puts and deletes in separate groups. For explicit atomic changes use `table.transaction(async tx => { ... })` and only call the supplied handle inside it. A failed storage transaction rejects the group and leaves the memory copy unchanged. Passing `{ groupCommit: false }` disables grouping.
- Consecutive numeric IDs, including shuffled intervals, use the [paged layout](#paged-tables). Other writes use individual edits. A deletion can mask an older row in a page. A later dense replacement clears the edits it covers in the same transaction.
- After reopening, point reads and small bulk reads fetch only the requested edits and relevant pages. The first scan, transaction, full snapshot or bulk read of at least 128 keys loads the full table in memory. Repeated reads use the memory copy. Ordinary reads return independent copies. Use `snapshot()` or `getSnapshot(id)` to share immutable plain data. See [snapshot constraints](#repeated-reads-and-grouped-writes).
- A Web Lock grants one cooperating owner at a time. Use a secure browser context and await `table.close()` when done. The storage name is `dexie-auto-v1:<name>`. No existing database is moved, imported or deleted. The same name passed to `new Dexie`, `openResident` or `openPaged` still addresses its original storage. Keep the original opener for existing data.

## Build and verify

Use Node 22 or 24, pnpm 10, npm and Chromium. Run these commands from the repository root. Adjust the Chromium path for your installation.

```sh
pnpm --filter dexie install --frozen-lockfile
pnpm run build
pnpm run test:typings
export CHROME_BIN=/usr/bin/chromium
pnpm run test:unit --browsers ChromeHeadless --hostname localhost
export CHROMIUM="$CHROME_BIN"
npm ci --prefix test/or3
npm test --prefix test/or3
npm run bench --prefix test/or3
npm run bench:bottlenecks --prefix test/or3
npm run bench:durable --prefix test/or3
npm run bench:defaults --prefix test/or3
```

The isolated npm install pins stock Dexie and Playwright Core. The comparison module comes from the freshly built `dist/modern/dexie.mjs`. To exercise the compatibility module, run `OR3_MODULE=../../dist/dexie.mjs npm test --prefix test/or3`. Module paths resolve from this test directory. The runner uses fresh browser profiles with synthetic IndexedDB data and a locally intercepted origin.

The targeted tests include 66 drop-in checks, 513 collection and transaction assertions, 79 read checks, 22 write checks, 15 regressions, 34 resident checks, 83 count, grouping, journal and snapshot checks, 137 paged table checks, 35 automatic default checks and six cross-tab lifecycle checks. Three tests cover the performance threshold and input validation. The profiler separately counts native requests and verifies completion.

After starting a disposable OR3 Chat server as described in the [benchmark instructions](history/v9/RESULTS.md#reproduce), run `OR3_CHAT=/path/to/or3-chat npm run bench:chat --prefix test/or3`. This exits unsuccessfully if any of the 16 medians misses 2×. To check an existing result, run `npm run gate:chat --prefix test/or3 -- history/v9/final.json`. See [the regression report](BUGS.md) for cases that require an independent expected result because stock releases give incorrect answers.

## Standard tables

Use the usual Dexie API to keep your existing schema. The core changes include the following.

- Small equality sets and disjoint ranges use ordered bulk reads and native counts. Eligible offset pages bound the extra prefix. For simple offsets and supported disjoint ranges, counts with a limit of at least 1,024 use native counts and apply the cap in JavaScript. This may scan additional index entries for very broad ranges. Complex filters and subscriptions retain cursor fallbacks.
- Range preparation sorts once and merges overlapping intervals. Large array removals use a membership set. Primary-key filters can read up to 512 rows at a time.
- Dense integer and unique string bulk reads verify the interval with a key probe before fetching values. The string path fetches up to 32 records per page in the same read transaction. Sparse batches can cost one extra bounded key probe. Point modifications can skip a redundant key lookup.
- Eligible ordered bulk deletes check the complete stored key sequence in the same write transaction before deleting a range. This protects intervening records, including fractional keys. Sparse lists can incur an extra read.
- Cursor positions and duplicate tracking belong to each execution. Mixed keys keep their IndexedDB identities. Bulk update errors preserve input positions. Extensions relying on private collection callbacks need compatibility testing.

- Eligible forward primary-key pages read the exact keys in a readonly snapshot, then queue 32-row value reads. Verified secondary queries use 32-row ranges above 512 matches, otherwise 64. The readonly path allows at most 16 value requests at a time per scan. Wide bounded equality queries can verify the interval on the first read. The only hint retained across transactions is the index name for a recently large result. Each call reads fresh values.
- Simple indexed filters and equality unions can read a bounded prefix and resume at the first unexamined cursor position. The prefix is limited to the requested size or 8,192 rows. This keeps ties in native order. Cursor algorithms, live subscriptions and explicit transaction filters retain their original paths.
- Hooked temporary writes can fetch existing values in pages before firing creation or update callbacks. The hook still sees the actual stored value. A standalone bulkPut of 128 to 4,096 plain records with an updating hook and distinct inline string keys can skip redundant physical writes if every row matches its original stored value after hooks run. The check preserves property order and signed zero. It falls back on changed rows, nested transaction access, unsupported shapes, explicit transactions, auto-generated keys or custom middleware. A native count request keeps callbacks ordered, and the write promise still waits for the transaction. No cross-transaction value cache is used.

## Resident tables

Import the named export from a lab fixture. This example assumes a browser module served from the root of a built checkout.

```js
import { openResident } from './tools/tmp/modern/or3-lab.mjs';

const messages = await openResident('example');
try {
  await messages.bulkPut([{ id: 1, text: 'Hello', views: 0 }]);
  await messages.transaction(async tx => {
    const row = await tx.get(1);
    row.views += 1;
    await tx.put(row);
  });
  console.log(await messages.get(1));
} finally {
  await messages.close();
}
```

- Use plain cloneable records with an own numeric or string `id`. Avoid accessors and proxies. Ordinary reads return copies. Bulk inputs must be arrays.
- A resident table provides `each`, `getSnapshot`, `snapshot`, `get`, `bulkGet`, `toArray`, `put`, `bulkPut`, `delete`, `bulkDelete`, `clear`, `transaction`, `checkpoint`, `stats` and `close`. It has no secondary indexes, hooks, live queries, synchronization or cross-table transactions. Existing databases remain separate. There is no migration.
- Inside a transaction use the supplied handle exclusively, and await its operations. Waiting on the outer table or nesting another transaction on the same owner can deadlock. Staged changes are visible inside the transaction. Throw to discard them.
- The default `{ groupCommit: 'writes' }` batches consecutive `put` and `bulkPut` calls together, and groups `delete` and `bulkDelete` separately. Use `{ groupCommit: true }` for single puts only or `{ groupCommit: false }` for independent commits. Each group fits up to 4,096 rows. A larger bulk call keeps its own atomic commit. Reads, explicit transactions, changes between puts and deletes, and other operations separate groups. The group shares storage success or failure. Awaiting each put separately still requires individual commits.
- A Web Lock enforces one cooperating owner. Close it before switching tabs. Use a secure context with Web Locks. Direct access to the underlying `dexie-resident-v1:` database bypasses ownership and risks stale reads or lost changes.
- Each write packs changes into pages of up to 256 rows and requests strict IndexedDB durability. The mirror changes after commit. The private journal commits directly through one native transaction, using the existing storage format. Automatic checkpoints atomically compact the journal. A batch of at least 256 puts that contains every existing key exactly once and no other key also replaces the journal in that commit. Call `checkpoint()` for early compaction. Reopening replays up to 32 pages per request. Budget memory for the data, sorted keys, an array of ordered row references, snapshots and result copies. Large values can exceed storage limits. Test this mode with disposable data first.

Mutable reads copy plain nested objects and arrays from the private mirror, preserving cycles and references within a row. They use the browser's structured clone algorithm for built-in objects and deep graphs. Each repeated ID in a bulk read gets its own independent copy.

### Repeated reads and grouped writes

```js
const messages = await openResident('grouped-example');
try {
  await Promise.all([
    messages.put({ id: 1, tags: ['new'] }),
    messages.bulkPut([{ id: 2, tags: [] }, { id: 3, tags: [] }]),
  ]);
  const list = await messages.snapshot();
  console.log(list[0] === (await messages.getSnapshot(1))); // true
  await messages.each(row => console.log(row.id));
} finally {
  await messages.close();
}
```

`each` visits independent mutable copies in ascending primary key order. It takes a synchronous callback and supplies only the record. It does not expose an IndexedDB cursor or await promises returned by the visitor.

`getSnapshot(id)` and `snapshot()` share deeply frozen plain data. They support nested objects, arrays and cycles. Values such as Date, Map, Set, ArrayBuffer and typed arrays cause these methods to reject. Use `get`, `bulkGet` or `toArray` for mutable data. The first snapshot validates and freezes the records. Repeated reads can share the same array until a successful write. Previously returned snapshots remain unchanged and retain memory while in use. These methods and `each` are only available on the outer table.

## Paged tables

Use this experimental layout for dense groups of records with numeric IDs when you want point reads without loading the whole database. Import the named export from a built lab fixture.

```js
import { openPaged } from './tools/tmp/modern/or3-lab.mjs';

const events = await openPaged('example');
try {
  const batch = Array.from({ length: 10000 }, (_, id) => ({
    id, channel: id % 10, value: Math.sin(id)
  }));
  await events.bulkPut(batch);
  await events.put({ id: 51, channel: 1, value: 0 });
  console.log(await events.get(51));
} finally {
  events.close();
}
```

- This API creates a separate `dexie-paged-v1:` IndexedDB database. Existing Dexie and resident databases stay untouched. There is no automatic migration. Use disposable data while evaluating it.
- Supply plain records with an own enumerable `id` data property holding a nonnegative safe integer. Avoid accessors and proxies. Values must be IndexedDB-cloneable. Methods are `get`, `put`, `bulkPut`, `toArray`, `clear` and `close`. There are no secondary indexes, hooks, subscriptions, sync, cross-table transactions or individual deletes. Closing releases the connection. Await outstanding work for its outcome.
- A put uses its own native transaction and returns its key after completion. One bulk call commits atomically and returns the final input key, or undefined for an empty array. Both request strict durability. A failed bulk call rolls back all its rows. Independent calls never share a commit.
- A dense batch has at least 128 distinct IDs covering a gapless interval. The implementation can reorder a shuffled interval in linear time. It writes pages of 2,000 rows and merges partial edges within the same transaction. Small, sparse or duplicate-key batches use individual requests in one transaction. Duplicate keys retain the last input value.
- Complete pages whose rows have the same ordered fields of numbers and strings use numeric columns and strings with UTF-16 offsets. Irregular records use structured cloning. Large values can exceed a browser's per-request size limit. Test the intended record sizes.
- A point read checks the individual edit and its containing page in one read transaction. An edit wins until a subsequent dense write covers its ID. An open connection retains no table-sized JavaScript mirror. A `toArray()` call materializes the entire table and merges the edits in primary-key order.

## Benchmark history

[Round one](history/v1/RESULTS.md) measured collection operations. [Round two](history/v2/RESULTS.md) added the resident engine, committed writes, controls and reopening. These are the original experimental measurements before the TypeScript port. Each directory contains the raw samples. Results depend on the browser, hardware, record shape and transaction size. They do not establish a universal speedup.

[Round three](history/v3/RESULTS.md) measures the four IndexedDB bottlenecks on the built fork. Use `npm run bench:bottlenecks` from this directory to generate `bottlenecks-10000.json`.

[Round four](history/v4/RESULTS.md) compares the journal and mutable reads with the prior fork and repeats the stock comparison. The journal harness also opens the same database with each build to verify format compatibility in both directions.

[Round five](history/v5/RESULTS.md) uses a persistent profile and restarts Chromium. Earlier rounds used private browser contexts. Their strict durability setting still requested a strict transaction, but those runs cannot establish persistent storage latency. Run `npm run bench:durable` from this directory for the persistent test.

The original benchmark command writes fresh JSON and a local RESULTS.md alongside these scripts. It leaves the historical snapshots intact. From this directory, use `node run.mjs io`, `node run.mjs scale`, `node run.mjs readbench`, `node run.mjs writebench` or `node run.mjs bench` to repeat individual comparisons. Run `npm run report` to check the medians and regenerate the summary from the default datasets.
