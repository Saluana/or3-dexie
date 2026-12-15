export default async function (Stock, Fast, rows = 5000, rounds = 5) {
  const dbs = [Stock, Fast].map((D) => {
    const db = new D('readbench');
    db.version(1).stores({ items: 'id,g' });
    return db;
  });
  const data = Array.from({ length: rows }, (_, id) => ({
    id,
    g: id % 10,
    body: 'Message ' + id + ' ' + 'x'.repeat(96),
  }));
  const keys = data.map((d) => d.id);
  await dbs[0].items.bulkAdd(data);
  await dbs[1].open();
  const scenarios = {
    denseBulkGet: (t) => t.bulkGet(keys),
    filterCount: (t) => t.filter((r) => r.g === 0).count(),
    filterToArray: (t) => t.filter((r) => r.g === 0).toArray(),
    filterPage: (t) =>
      t
        .where('id')
        .above(20)
        .and((r) => r.g === 0)
        .limit(50)
        .toArray(),
    filterReverse: (t) =>
      t
        .filter((r) => r.g === 5)
        .reverse()
        .toArray(),
  };
  const results = [];
  for (const [name, q] of Object.entries(scenarios)) {
    const samples = [[], []];
    let expected;
    for (let i = 0; i <= rounds; i++)
      for (const j of i % 2 ? [0, 1] : [1, 0]) {
        const start = performance.now();
        const result = await q(dbs[j].items);
        const elapsed = performance.now() - start;
        const payload = JSON.stringify(result);
        if (expected === undefined) expected = payload;
        if (expected !== payload) throw Error(name);
        if (i) samples[j].push(elapsed);
      }
    const [stock, fast] = samples.map(
      (s) => [...s].sort((a, b) => a - b)[Math.floor(s.length / 2)],
    );
    results.push({ name, stock, fast, speedup: stock / fast, samples });
    console.log(name, stock, fast, stock / fast);
  }
  dbs[1].close();
  await dbs[0].delete();
  return { rows, rounds, results };
}
