export default async function bench(Stock, Fast, rows, rounds) {
  if (
    !Number.isInteger(rows) ||
    rows < 1000 ||
    !Number.isInteger(rounds) ||
    rounds < 1
  )
    throw Error('Invalid size');
  const dbs = [Stock, Fast].map((D) => {
    const db = new D('bench');
    db.version(1).stores({ messages: 'id,channel,[channel+id]', lists: 'id' });
    return db;
  });
  const data = Array.from({ length: rows }, (_, id) => ({
    id,
    channel: id % 10,
    body: 'Message ' + id + ' ' + 'x'.repeat(96),
  }));
  await dbs[0].messages.bulkAdd(data);
  await dbs[1].open();
  const exclusions = Array.from({ length: 4000 }, (_, i) => i * 3);
  const largeExclusions = Array.from({ length: 12000 }, (_, i) => i * 2);
  const { remove: removeStock } = await import('/stock.mjs');
  const { remove: removeFast } = await import('/fork.mjs');
  const ids = Array.from({ length: 60000 }, (_, i) => i);
  const toRemove = ids.filter((id) => id % 2 === 0);
  const scenarios = {
    'primary index keys': (t) => t.orderBy('id').keys(),
    'offset count': (t) => t.offset(250).count(),
    'offset key page': (t) => t.offset(250).limit(5000).primaryKeys(),
    'offset row page': (t) => t.offset(250).limit(5000).toArray(),
    'anyOf count': (t) => t.where('channel').anyOf(2, 5, 8).count(),
    'anyOf index keys': (t) => t.where('channel').anyOf(2, 5, 8).keys(),
    'sparse anyOf, 10 IDs': (t) =>
      t
        .where('id')
        .anyOf(1, 5, 55, 131, 184, 277, 299, 333, 555, 788)
        .toArray(),
    'anyOf primary keys': (t) =>
      t.where('channel').anyOf(2, 5, 8).primaryKeys(),
    'anyOf full rows': (t) => t.where('channel').anyOf(2, 5, 8).toArray(),
    'disjoint range count': (t) =>
      t
        .where('id')
        .inAnyRange([
          [0, rows / 3],
          [rows / 2, rows],
        ])
        .count(),
    'exclude 4000 IDs, first page': (t) =>
      t.where('id').noneOf(exclusions).limit(30).toArray(),
    'exclude 12000 IDs, first page': (t) =>
      t.where('id').noneOf(largeExclusions).limit(30).toArray(),
    'remove 30000 of 60000 array IDs': (t, k) =>
      t.db.lists.update(1, { ids: [removeStock, removeFast][k](toRemove) }),
    'plain full scan (control)': (t) => t.toArray(),
    '100 sequential gets (control)': async (t) => {
      const a = [];
      for (let id = 0; id < 100; id++) a.push(await t.get(id));
      return a;
    },
  };
  const results = [];
  const median = (a) => {
    const sorted = a.slice().sort((a, b) => a - b);
    return (
      (sorted[Math.floor(a.length / 2)] +
        sorted[Math.floor((a.length - 1) / 2)]) /
      2
    );
  };
  for (const [name, query] of Object.entries(scenarios)) {
    const samples = [[], []];
    let reference, n;
    for (let i = 0; i <= rounds; i++) {
      for (const k of i % 2 ? [1, 0] : [0, 1]) {
        const t = dbs[k].messages;
        const update = name.startsWith('remove');
        if (update) await t.db.lists.put({ id: 1, ids });
        const start = performance.now();
        const result = await query(t, k);
        const elapsed = performance.now() - start;
        const json = JSON.stringify(
          update ? [result, await t.db.lists.get(1)] : result,
        );
        if (reference === undefined) {
          reference = json;
          n = Array.isArray(result)
            ? result.length
            : typeof result === 'number'
              ? result
              : 1;
        }
        if (json !== reference) throw Error(name + ' mismatch');
        if (i) samples[k].push(elapsed);
      }
    }
    const [stock, fast] = samples.map(median);
    console.log(
      name,
      n,
      stock.toFixed(3),
      fast.toFixed(3),
      (stock / fast).toFixed(1) + 'x',
    );
    results.push({ name, n, stock, fast, speedup: stock / fast, samples });
  }
  dbs[1].close();
  await dbs[0].delete();
  return { rows, rounds, results };
}
