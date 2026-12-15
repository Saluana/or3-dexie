import { openResident } from './fork.mjs';

export default async function benchmark(Stock, Fast, rows, rounds) {
  if (
    rows !== 10000 ||
    !Number.isInteger(rounds) ||
    rounds < 1 ||
    rounds % 2 === 0
  )
    throw Error('Use 10000 rows and an odd number of rounds');
  const strict = { chromeTransactionDurability: 'strict' };
  const db = new Stock('stock-four', strict);
  const fork = new Fast('fork-four', strict);
  for (const d of [db, fork])
    d.version(1).stores({ items: 'id', nested: 'id' });
  const open = () => openResident('four', { groupCommit: 'writes' });
  let resident = await open();
  const data = Array.from({ length: rows }, (_, id) => ({
    id,
    channel: id % 10,
    body: 'Message ' + id + ' ' + 'x'.repeat(96),
  }));
  const keys = data.map((r) => r.id);
  for (const t of [db.items, fork.items, resident]) await t.bulkPut(data);
  const results = [];
  async function compare(name, control, candidate, { prepare, verify } = {}) {
    const samples = [[], []];
    for (let i = 0; i <= rounds; i++) {
      const args = prepare ? await prepare(i) : undefined;
      const answers = [];
      for (const k of i % 2 ? [1, 0] : [0, 1]) {
        const fn = k ? candidate : control;
        const start = performance.now();
        const out = await fn(args);
        const elapsed = performance.now() - start;
        if (i) samples[k].push(elapsed);
        answers[k] = JSON.stringify(out);
      }
      if (answers[0] !== answers[1]) throw Error('Output mismatch in ' + name);
      if (verify) await verify(args);
    }
    const [before, after] = samples.map(
      (s) => s.slice().sort((a, b) => a - b)[(rounds - 1) / 2],
    );
    if (!before || !after)
      throw Error('Insufficient timer resolution for ' + name);
    console.log(
      name,
      before.toFixed(3),
      after.toFixed(3),
      (before / after).toFixed(1) + 'x',
    );
    results.push({ name, before, after, speedup: before / after, samples });
  }
  const changes = (n) => ({
    prepare: (i) =>
      data
        .slice(0, n)
        .map((r) => ({ ...r, body: r.body + ' round ' + i + ' size ' + n })),
    verify: async (entries) => {
      const expected = JSON.stringify(entries);
      for (const table of [db.items, resident]) {
        const actual = await table.bulkGet(keys.slice(0, n));
        if (JSON.stringify(actual) !== expected) throw Error('Incorrect write');
      }
    },
  });
  const single = (t) => async (entries) => {
    for (const row of entries) await t.put(row);
  };
  await compare(
    '64 sequential strict commits',
    single(db.items),
    single(resident),
    changes(64),
  );
  const burst = (t) => (entries) =>
    Promise.all(entries.map((row) => t.put(row)));
  await compare(
    '2048 concurrent puts',
    burst(db.items),
    burst(resident),
    changes(2048),
  );
  const small = (t) => (entries) => {
    const pending = [];
    for (let i = 0; i < entries.length; i += 2)
      pending.push(t.bulkPut([entries[i], entries[i + 1]]));
    return Promise.all(pending);
  };
  await compare(
    '2048 concurrent two-row bulk puts',
    small(db.items),
    small(resident),
    changes(4096),
  );
  await compare(
    '10000-row bulkPut',
    (input) => db.items.bulkPut(input),
    (input) => resident.bulkPut(input),
    changes(rows),
  );
  const sequentialPuts = async (tx, input) => {
    for (const row of input) await tx.put(row);
  };
  await compare(
    '10000 awaited puts in one strict transaction',
    (input) =>
      db.transaction('rw', db.items, () => sequentialPuts(db.items, input)),
    (input) => resident.transaction((tx) => sequentialPuts(tx, input)),
    {
      ...changes(rows),
      prepare: (i) =>
        data.map((r) => ({ ...r, body: r.body + ' transaction ' + i })),
    },
  );
  await compare(
    '10000-row bulkGet',
    () => db.items.bulkGet(keys),
    () => resident.bulkGet(keys),
  );
  const iterate = (t) => async () => {
    const values = [];
    await t.each((row) => {
      values.push(row);
    });
    return values;
  };
  await compare('10000-row each', iterate(db.items), iterate(resident));
  const count = (t) => () => t.offset(250).limit(8000).count();
  await compare(
    'offset and limited count, standard layout',
    count(db.items),
    count(fork.items),
  );
  const afterWrites = await resident.stats();
  // Replay costs include the native open, the first read and releasing the old owner.
  await compare(
    'reopen and first get',
    async () => {
      db.close();
      await db.open();
      return db.items.get(5);
    },
    async () => {
      await resident.close();
      resident = await open();
      return resident.get(5);
    },
  );
  if (
    JSON.stringify(await db.items.toArray()) !==
    JSON.stringify(await resident.toArray())
  )
    throw Error('Replay mismatch');
  await resident.close();
  const nested = await openResident('nested-four');
  const messages = data.slice(0, 2000).map((row) => ({
    ...row,
    meta: {
      seen: [1, 3, 7],
      language: 'en',
      edits: Array.from({ length: 4 }, (_, n) => ({
        n,
        previous: 'Revision ' + n,
        flags: [true, false],
      })),
    },
  }));
  await db.nested.bulkPut(messages);
  await nested.bulkPut(messages);
  // The checksum forces each consumer to visit every record. This measures
  // immutable reuse separately from ordinary mutable reads and from first use.
  function visit(list) {
    let n = 0;
    for (const row of list)
      n += row.id + row.meta.edits[3].n + row.meta.seen[1];
    return n;
  }
  await compare(
    'first snapshot after replacement',
    () => db.nested.toArray(),
    () => nested.snapshot(),
    {
      prepare: async (i) => {
        const copy = messages.map((row) => ({ ...row, revision: i }));
        await db.nested.bulkPut(copy);
        await nested.bulkPut(copy);
      },
    },
  );
  await compare(
    'mutable nested toArray',
    () => db.nested.toArray(),
    () => nested.toArray(),
  );
  const source = await db.nested.toArray();
  if (JSON.stringify(source) !== JSON.stringify(await nested.snapshot()))
    throw Error('Snapshot drift');
  const repeat = async (read) => {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += visit(await read());
    return sum;
  };
  await compare(
    '12 nested reads, structuredClone vs warm snapshot',
    () => repeat(() => structuredClone(source)),
    () => repeat(() => nested.snapshot()),
  );
  await compare(
    '12 nested reads, IndexedDB vs warm snapshot',
    () => repeat(() => db.nested.toArray()),
    () => repeat(() => nested.snapshot()),
  );
  await nested.close();
  db.close();
  fork.close();
  return { rows, rounds, afterWrites, results };
}
