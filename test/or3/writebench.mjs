export default async function (Stock, Fast, rows, rounds) {
  const dbs = [Stock, Fast].map((D, i) => {
    const db = new D('write' + i);
    db.version(1).stores({ u: 'id', t: 'id,g,[g+id]' });
    return db;
  });
  const data = Array.from({ length: rows }, (_, id) => ({
    id,
    g: id % 10,
    v: 0,
    body: 'body'.repeat(24),
  }));
  const ids = data.map((r) => r.id);
  for (const db of dbs) {
    await db.u.bulkAdd(data);
    await db.t.bulkAdd(data);
  }
  const results = [];
  let version, updates;
  const fns = {
    '100 sequential updates': async (t) => {
      for (let i = 0; i < 100; i++) await t.update(i, { v: version });
    },
    '100 standalone put': async (t) => {
      for (let i = 0; i < 100; i++) await t.put(updates[i]);
    },
    'bulk put': (t) => t.bulkPut(updates),
    'raw IndexedDB put in one transaction': (t) =>
      new Promise((resolve, reject) => {
        const tx = t.db.backendDB().transaction('t', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        const store = tx.objectStore('t');
        for (const row of updates) store.put(row);
      }),
    'bulk delete': (t) => t.bulkDelete(ids),
    'bulk delete unindexed': (t) => t.bulkDelete(ids),
  };
  for (const [name, fn] of Object.entries(fns)) {
    const samples = [[], []];
    let expected;
    for (let i = 0; i <= rounds; i++) {
      version = i + 10 * results.length + 1;
      updates = data.map((row) => ({ ...row, v: version }));
      expected = undefined;
      for (const k of i % 2 ? [0, 1] : [1, 0]) {
        const t = name.endsWith('unindexed') ? dbs[k].u : dbs[k].t;
        if (name.startsWith('bulk delete')) await t.bulkPut(data);
        const start = performance.now();
        await fn(t);
        const elapsed = performance.now() - start;
        if (i) samples[k].push(elapsed);
        const a = JSON.stringify(await t.toArray());
        if (expected == null) expected = a;
        if (a !== expected) throw Error('different results ' + name);
      }
    }
    const [stock, fast] = samples.map(
      (a) => a.slice().sort((a, b) => a - b)[Math.floor(a.length / 2)],
    );
    results.push({ name, stock, fast, speedup: stock / fast, samples });
    console.log(
      name,
      stock.toFixed(1),
      fast.toFixed(1),
      (stock / fast).toFixed(1) + 'x',
    );
  }
  for (const db of dbs) await db.delete();
  return { rows, rounds, results };
}
