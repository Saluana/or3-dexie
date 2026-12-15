# OR3 Dexie experiments

These experiments build from TypeScript on top of upstream commit `c293506814563ee55b5b2f5075370f271c7af87e`. The same source builds the standard, modern, and UMD bundles. The version remains 4.4.7. Load only one Dexie build per application because the package wrapper shares a singleton.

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
```

The isolated npm install pins stock Dexie and Playwright Core. The comparison module comes from the freshly built `dist/modern/dexie.mjs`. To exercise the compatibility module, run `OR3_MODULE=../../dist/dexie.mjs npm test --prefix test/or3`. Module paths resolve from this test directory. The runner uses fresh browser profiles with synthetic IndexedDB data and a locally intercepted origin.

The targeted tests include 513 collection and transaction assertions, 76 read checks, 22 write checks, 15 regressions, 34 resident checks, 83 count, grouping, journal and snapshot checks and three cross-tab lifecycle checks. The profiler separately counts native requests and verifies completion. See [the regression report](BUGS.md) for cases that require an independent expected result because stock releases give incorrect answers.

## Standard tables

Use the usual Dexie API to keep your existing schema. The core changes include the following.

- Small equality sets and disjoint ranges use ordered bulk reads and native counts. Eligible offset pages bound the extra prefix. For simple offsets and supported disjoint ranges, counts with a limit of at least 1,024 use native counts and apply the cap in JavaScript. This may scan additional index entries for very broad ranges. Complex filters and subscriptions retain cursor fallbacks.
- Range preparation sorts once and merges overlapping intervals. Large array removals use a membership set. Primary-key filters can read up to 512 rows at a time.
- Dense integer bulk reads verify the interval with a key probe before fetching values. Point modifications can skip a redundant key lookup.
- Eligible ordered bulk deletes check the complete stored key sequence in the same write transaction before deleting a range. This protects intervening records, including fractional keys. Sparse lists can incur an extra read.
- Cursor positions and duplicate tracking belong to each execution. Mixed keys keep their IndexedDB identities. Bulk update errors preserve input positions. Extensions relying on private collection callbacks need compatibility testing.

## Resident tables

Import the named export from the fork. This example assumes a browser module served from the root of a built checkout.

```js
import { openResident } from './dist/modern/dexie.mjs';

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
- Each standalone put commits separately by default. Passing `{ groupCommit: true }` to `openResident` lets up to 4,096 consecutive pending puts share a commit. Passing `{ groupCommit: 'writes' }` also batches consecutive `put` and `bulkPut` calls together, and groups `delete` and `bulkDelete` separately. Each group fits up to 4,096 rows. A larger bulk call keeps its own atomic commit. Reads, explicit transactions, changes between puts and deletes, and other operations separate groups. The group shares storage success or failure. Awaiting each put separately still requires individual commits.
- A Web Lock enforces one cooperating owner. Close it before switching tabs. Use a secure context with Web Locks. Direct access to the underlying `dexie-resident-v1:` database bypasses ownership and risks stale reads or lost changes.
- Each write packs changes into pages of up to 256 rows and requests strict IndexedDB durability. The mirror changes after commit. The private journal commits directly through one native transaction, using the existing storage format. Automatic checkpoints atomically compact the journal. A batch of at least 256 puts that contains every existing key exactly once and no other key also replaces the journal in that commit. Call `checkpoint()` for early compaction. Reopening replays up to 32 pages per request. Budget memory for the data, sorted keys, an array of ordered row references, snapshots and result copies. Large values can exceed storage limits. Test this mode with disposable data first.

Mutable reads copy plain nested objects and arrays from the private mirror, preserving cycles and references within a row. They use the browser's structured clone algorithm for built-in objects and deep graphs. Each repeated ID in a bulk read gets its own independent copy.

### Repeated reads and grouped writes

```js
const messages = await openResident('grouped-example', { groupCommit: 'writes' });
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

## Benchmark history

[Round one](history/v1/RESULTS.md) measured collection operations. [Round two](history/v2/RESULTS.md) added the resident engine, committed writes, controls and reopening. These are the original experimental measurements before the TypeScript port. Each directory contains the raw samples. Results depend on the browser, hardware, record shape and transaction size. They do not establish a universal speedup.

[Round three](history/v3/RESULTS.md) measures the four IndexedDB bottlenecks on the built fork. Use `npm run bench:bottlenecks` from this directory to generate `bottlenecks-10000.json`.

[Round four](history/v4/RESULTS.md) compares the journal and mutable reads with the prior fork and repeats the stock comparison. The journal harness also opens the same database with each build to verify format compatibility in both directions.

The original benchmark command writes fresh JSON and a local RESULTS.md alongside these scripts. It leaves the historical snapshots intact. From this directory, use `node run.mjs io`, `node run.mjs scale`, `node run.mjs readbench`, `node run.mjs writebench` or `node run.mjs bench` to repeat individual comparisons. Run `npm run report` to check the medians and regenerate the summary from the default datasets.
