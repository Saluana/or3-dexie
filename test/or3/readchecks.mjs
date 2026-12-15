export default async function readchecks(Stock, Fast) {
  let passed = 0;
  const check = (name, condition) => {
    if (!condition) throw Error('Read check failed: ' + name);
    passed++;
  };
  const integers = (start, n) => Array.from({ length: n }, (_, i) => start + i);
  const dbs = [Stock, Fast].map((D, k) => {
    const db = new D('readchecks-' + k);
    db.version(1).stores({
      items: 'id,g',
      external: '',
      dates: 'id',
      mixed: 'id',
    });
    return db;
  });
  const rows = integers(-10, 1160).map((id) => ({ id, g: id % 5 }));
  for (const db of dbs) {
    await db.items.bulkAdd(rows);
    await db.items.bulkDelete([0, 128, 300, 433]);
    await db.items.add({ id: 810.5, g: 5 });
    await db.external.bulkAdd(
      rows,
      rows.map((row) => row.id),
    );
    await db.dates.bulkAdd(
      rows.map((row) => ({ ...row, id: new Date(row.id) })),
    );
    await db.mixed.bulkAdd(rows.map((row) => ({ ...row, id: [[], row.id] })));
  }
  const same = async (name, fn) => {
    const [a, b] = await Promise.all(dbs.map(fn));
    check(name, JSON.stringify(a) === JSON.stringify(b));
  };
  for (const [name, keys] of [
    ['ascending holes', integers(-50, 680)],
    ['shuffled holes', integers(0, 256).map((i) => (i * 97 + 13) % 256)],
    [
      'shuffled fractional fallback',
      integers(0, 256).map((i) => 700 + ((i * 97 + 13) % 256)),
    ],
    [
      'dense span with repeated keys',
      integers(0, 128).map((i) => (i === 10 ? 5 : i)),
    ],
    ['descending holes', integers(-50, 680).reverse()],
    ['all absent', integers(1200, 60)],
    ['fractional interval', integers(600, 420)],
    ['duplicates', [...integers(100, 400), 100]],
    ['sparse', integers(0, 50).map((i) => i * 4)],
    ['null key', [...integers(400, 45), null, undefined]],
    ['typed input', Int32Array.from(integers(-5, 700))],
  ]) {
    await same(name, async (db) => {
      const result = await db.items.bulkGet(keys);
      return [Object.keys(result), result];
    });
  }
  await same('outbound', (db) =>
    db.external.bulkGet(integers(-1, 200).reverse()),
  );
  await same('duplicate references', async (db) => {
    const records = await db.items.bulkGet([...integers(10, 100), 10]);
    records[0].g = 88;
    return records[100].g;
  });
  await same('fractional fallback snapshot', async (db) => {
    const keys = integers(700, 150);
    const p = db.items.bulkGet(keys);
    keys.fill(10);
    return p;
  });
  await same('read hook', async (db) => {
    const hook = (v) => v?.id;
    db.items.hook('reading', hook);
    try {
      return await db.items.bulkGet(integers(-5, 300));
    } finally {
      db.items.hook('reading').unsubscribe(hook);
    }
  });
  await same('write transaction', (db) =>
    db.transaction('rw', db.items, async () => {
      await db.items.put({ id: 40, g: 10 });
      return db.items.bulkGet(integers(-5, 300));
    }),
  );
  await same('get after commit', (db) => db.items.bulkGet(integers(1, 115)));
  const filters = {
    full: (db) => db.items.filter((x) => x.g === 1),
    allPass: (db) => db.items.filter(() => true),
    empty: (db) => db.items.filter(() => false),
    between: (db) =>
      db.items
        .where('id')
        .between(10, 1150, true, false)
        .and((x) => x.id % 2 === 1),
    tightEnd: (db) =>
      db.external
        .where(':id')
        .between(0, 511, true, true)
        .and((x) => x.id > 300),
    exactEnd: (db) =>
      db.items
        .where('id')
        .between(1, 515, true, true)
        .and((x) => x.id > 300),
    dates: (db) =>
      db.dates
        .where('id')
        .between(new Date(1), new Date(1024), true, true)
        .and((x) => {
          x.id.setTime(0);
          return x.g === 1;
        }),
    nested: (db) => db.mixed.filter((x) => x.g === 2),
    limit: (db) => db.items.filter((x) => x.g === 2).limit(64),
    chained: (db) =>
      db.items
        .filter((x) => x.g === 2)
        .and((x) => x.id % 3 === 1)
        .limit(40),
    offset: (db) => db.items.filter((x) => x.g === 2).offset(12),
    small: (db) => db.items.filter((x) => x.g === 3).limit(5),
    secondary: (db) =>
      db.items
        .where('g')
        .above(1)
        .and((x) => x.id % 5 === 2),
    stopBefore: (db) =>
      db.items
        .toCollection()
        .until((x) => x.id === 45)
        .and((x) => x.id > 15),
    stopAfter: (db) =>
      db.items.filter((x) => x.id > 15).until((x) => x.id === 45),
  };
  for (const [name, query] of Object.entries(filters)) {
    for (const direction of ['next', 'prev'])
      for (const method of ['toArray', 'count']) {
        await same([name, direction, method].join(' '), (db) => {
          const c = query(db);
          return (direction === 'next' ? c : c.reverse())[method]((r) => [r]);
        });
      }
  }
  await same('predicate call count', async (db) => {
    let calls = 0;
    const out = await db.items
      .filter((row) => {
        calls++;
        return row.id % 3 === 0;
      })
      .limit(65)
      .toArray();
    return [out, calls];
  });
  await same('predicate error', async (db) => {
    try {
      await db.items
        .filter((row) => {
          if (row.id === 600) throw Error('bad row');
          return true;
        })
        .count();
    } catch (err) {
      return [err.name, err.message];
    }
    throw Error('Expected callback rejection');
  });
  for (const db of dbs) await db.delete();
  return { passed };
}
