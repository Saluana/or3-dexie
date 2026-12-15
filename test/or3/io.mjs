import { openResident } from './fork.mjs';

export default async function io(Stock, Fast, rows, rounds) {
  if (rows < 1000 || !Number.isInteger(rows) || rounds < 1 || rounds % 2 !== 1)
    throw Error('Use at least 1000 rows and odd rounds');
  const size = +rows;
  const raw = Array.from({ length: size }, (_, id) => ({
    id,
    channel: id % 10,
    body: 'Message ' + id + ' ' + 'x'.repeat(96),
  }));
  const dbs = [Stock, Fast].map((D, i) => {
    const db = new D('io' + i, { chromeTransactionDurability: 'strict' });
    db.version(1).stores({ items: 'id' });
    return db;
  });
  for (const db of dbs) await db.open();
  let resident = await openResident('test', { groupCommit: true });
  const tables = [...dbs.map((db) => db.items), resident];
  const range = Array.from({ length: size }, (_, i) => i);
  const rand = Array.from(
    { length: Math.min(1000, size) },
    (_, i) => (i * 7919 + 997) % size,
  );
  const chunk = rand.slice(0, 300);
  const tx = (t, mode, fn) =>
    t === resident ? t.transaction(fn) : t.db.transaction(mode, t, () => fn(t));
  const times = [];
  const median = (vals) =>
    vals.slice().sort((a, b) => a - b)[Math.floor(vals.length / 2)];
  async function measure(name, fn, { setup, verify } = {}) {
    const samples = [[], [], []];
    for (let j = 0; j <= rounds; j++) {
      let reference;
      const fixture = setup ? await setup(j) : null;
      for (const i of [
        [0, 1, 2],
        [2, 0, 1],
        [1, 2, 0],
      ][j % 3]) {
        const t = tables[i];
        const start = performance.now();
        const result = await fn(t, fixture);
        const ms = performance.now() - start;
        const actual = JSON.stringify(
          verify ? [result, await verify(t)] : result,
        );
        if (reference === undefined) reference = actual;
        if (reference !== actual) throw Error('different results: ' + name);
        if (j > 0) samples[i].push(ms);
      }
    }
    const [stock, fast, packed] = samples.map(median);
    console.log(
      name,
      ...[stock, fast, packed, stock / fast, stock / packed].map((x) =>
        x.toFixed(2),
      ),
    );
    times.push({
      name,
      stock,
      fast,
      packed,
      fastGain: stock / fast,
      residentGain: stock / packed,
      samples,
    });
  }
  const full = (t) => t.toArray();
  const getChunk = (t) => t.bulkGet(chunk);
  await measure('bulkPut all', (t, data) => t.bulkPut(data), {
    setup: (j) => raw.map((r) => ({ ...r, channel: (r.id + j) % 10 })),
    verify: full,
  });
  await measure('get 1000 random sequential', async (t) => {
    const out = [];
    for (const id of rand) out.push(await t.get(id));
    return out;
  });
  await measure('bulkGet random', (t) => t.bulkGet(rand));
  await measure('bulkGet dense', (t) => t.bulkGet(range));
  await measure('toArray', full);
  await measure('transaction 300 gets', (t) =>
    tx(t, 'r', async (table) => {
      const out = [];
      for (const id of chunk) out.push(await table.get(id));
      return out;
    }),
  );
  await measure(
    'transaction 300 puts',
    (t, data) =>
      tx(t, 'rw', async (table) => {
        const out = [];
        for (const row of data) out.push(await table.put(row));
        return out;
      }),
    {
      setup: (j) => chunk.map((id) => ({ ...raw[id], channel: j })),
      verify: getChunk,
    },
  );
  await measure(
    'transaction 1000 puts',
    (t, data) =>
      tx(t, 'rw', async (table) => {
        const out = [];
        for (const row of data) out.push(await table.put(row));
        return out;
      }),
    {
      setup: (j) =>
        rand.map((id) => ({
          ...raw[id],
          channel: j,
          body: 'change ' + j + raw[id].body,
        })),
      verify: (t) => t.bulkGet(rand),
    },
  );
  await measure(
    'transaction 300 read-modify-writes',
    (t) =>
      tx(t, 'rw', async (table) => {
        for (const id of chunk) {
          const r = await table.get(id);
          r.channel++;
          await table.put(r);
        }
      }),
    { verify: getChunk },
  );
  await measure(
    '50 independent puts',
    async (t, data) => {
      for (const r of data) await t.put(r);
    },
    {
      setup: (j) =>
        chunk.slice(0, 50).map((id) => ({ ...raw[id], channel: j })),
      verify: getChunk,
    },
  );
  await measure(
    '300 concurrent puts',
    (t, data) => Promise.all(data.map((row) => t.put(row))),
    {
      setup: (j) => chunk.map((id) => ({ ...raw[id], channel: j + 20 })),
      verify: getChunk,
    },
  );
  await measure(
    '1000 concurrent puts',
    (t, data) => Promise.all(data.map((row) => t.put(row))),
    {
      setup: (j) => rand.map((id) => ({ ...raw[id], channel: j + 40 })),
      verify: (t) => t.bulkGet(rand),
    },
  );
  await measure('bulkPut 1000 random', (t, data) => t.bulkPut(data), {
    setup: (j) => rand.map((id) => ({ ...raw[id], channel: j })),
    verify: (t) => t.bulkGet(rand),
  });
  const stats = await resident.stats();
  await measure('reopen + first get', async (t) => {
    if (t === resident) {
      await resident.close();
      tables[2] = resident = await openResident('test', { groupCommit: true });
      return resident.get(5);
    }
    t.db.close();
    await t.db.open();
    return t.db.items.get(5);
  });
  const expected = JSON.stringify(await tables[0].toArray());
  for (const t of tables.slice(1))
    if (JSON.stringify(await t.toArray()) !== expected)
      throw Error('Reopen mismatch');
  await resident.close();
  for (const db of dbs) db.close();
  return { rows, rounds, stats, times };
}
