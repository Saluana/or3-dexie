export default async function checks(Stock, Fast) {
  let passed = 0;
  function same(name, a, b) {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw Error(
        name +
          ' mismatch ' +
          JSON.stringify(a)?.slice(0, 180) +
          ' vs ' +
          JSON.stringify(b)?.slice(0, 180),
      );
    ++passed;
  }
  const databases = [Stock, Fast].map((D, k) => {
    const db = new D('checks-' + k);
    db.version(1).stores({
      items: 'id,g,stamp,*tags,[x+id],name',
      external: ',g',
    });
    return db;
  });
  const rows = Array.from({ length: 90 }, (_, id) => ({
    id,
    g: id % 5,
    stamp: new Date(id % 7),
    tags: [id % 3, 'test'],
    x: id % 8,
    name: 'row-' + id,
  }));
  for (const db of databases) {
    await db.items.bulkAdd(rows);
    await db.external.bulkAdd(
      rows,
      rows.map((row) => row.id + 200),
    );
  }
  const cases = {
    all: (t) => t.orderBy('id'),
    scalar: (t) => t.where('g').equals(2),
    stringKey: (t) => t.where('name').equals('row-4'),
    primary: (t) => t.where(':id').between(20, 70),
    any: (t) => t.where('g').anyOf(4, 0, 2, 4, 50),
    missing: (t) => t.where('g').anyOf(-2, 8),
    empty: (t) => t.where('g').anyOf([]),
    dates: (t) =>
      t.where('stamp').anyOf([new Date(1), new Date(5), new Date(1)]),
    virtual: (t) => t.where('x').anyOf(1, 2),
    compound: (t) =>
      t.where('[x+id]').anyOf([
        [1, 1],
        [2, 2],
        [1, 1],
        [1, 17],
      ]),
    ranged: (t) =>
      t.where('id').inAnyRange([
        [20, 32],
        [1, 4],
        [30, 45],
        [70, 74],
      ]),
    adjacent: (t) =>
      t.where('id').inAnyRange([
        [1, 4],
        [4, 9],
      ]),
    inclusive: (t) =>
      t.where('id').inAnyRange(
        [
          [1, 4],
          [4, 9],
        ],
        { includeUppers: true },
      ),
    exclusive: (t) =>
      t.where('id').inAnyRange(
        [
          [1, 4],
          [4, 9],
        ],
        { includeLowers: false },
      ),
    prefix: (t) => t.where('name').startsWithAnyOf('row-1', 'row-3'),
    ne: (t) => t.where('g').notEqual(3),
    none: (t) => t.where('g').noneOf(1, 2, 4),
    duplicateExclusion: (t) => t.where('g').noneOf(1, 1, 3),
    multi: (t) => t.where('tags').anyOf(1, 'test'),
    distinct: (t) => t.where('tags').anyOf(1, 'test').distinct(),
    legacy: (t) =>
      t.where('id').anyOf(Array.from({ length: 40 }, (_, i) => 2 * i)),
    page: (t) => t.orderBy('g').offset(5),
    pastEnd: (t) => t.offset(200),
    filter: (t) =>
      t
        .where('g')
        .anyOf(0, 2, 3)
        .filter((r) => r.id % 2 === 0),
    until: (t) =>
      t
        .where('id')
        .above(3)
        .until((r) => r?.id === 18),
    offsetAfterLimit: (t) => t.limit(9).offset(3),
    doubleOffset: (t) => t.offset(5).offset(3),
    doubleLimit: (t) => t.limit(14).limit(8),
    offsetAndAny: (t) => t.where('g').anyOf(1, 2).offset(5),
    anyCloned: (t) => t.where('g').anyOf(0, 3).clone(),
    negative: (t) => t.where('id').anyOf(1, 2, 3).limit(0),
  };
  for (const [name, q] of Object.entries(cases)) {
    for (const rev of name === 'anyCloned' ? [false] : [false, true])
      for (const limit of [null, 10]) {
        for (const method of ['toArray', 'keys', 'primaryKeys', 'count']) {
          const query = async (db) => {
            // Two known stock defects. Compute these oracle results directly.
            if (
              db === databases[0] &&
              ((name === 'duplicateExclusion' && rev) ||
                (name === 'until' && ['keys', 'primaryKeys'].includes(method)))
            ) {
              let expected =
                name === 'duplicateExclusion'
                  ? rows
                      .filter((r) => r.g !== 1 && r.g !== 3)
                      .sort((a, b) => b.g - a.g || b.id - a.id)
                  : rows.filter((r) => r.id > 3);
              if (name === 'until') {
                if (rev) expected.reverse();
                expected = expected.slice(
                  0,
                  expected.findIndex((r) => r.id === 18),
                );
              }
              if (limit !== null) expected = expected.slice(0, limit);
              if (method === 'count') return { result: expected.length };
              if (method === 'toArray') return { result: expected };
              return {
                result: expected.map((r) =>
                  method === 'keys' && name === 'duplicateExclusion'
                    ? r.g
                    : r.id,
                ),
              };
            }
            let c = q(db.items);
            if (rev) c = c.reverse();
            if (limit !== null) c = c.limit(limit);
            return c[method]((a) => ({ result: a }));
          };
          same(
            [name, rev, limit, method].join(' '),
            await query(databases[0]),
            await query(databases[1]),
          );
        }
      }
  }
  console.log('Query matrix passed', passed);
  async function compare(name, fn) {
    const a = await fn(databases[0]);
    const b = await fn(databases[1]);
    same(name, a, b);
  }
  await compare('outbound keys', (db) =>
    db.external.where(':id').above(222).keys(),
  );
  await compare('outbound indexed', (db) =>
    db.external.where('g').anyOf(1, 2).primaryKeys(),
  );
  await compare('unique', (db) =>
    db.items.where('g').anyOf(1, 2, 3).uniqueKeys(),
  );
  await compare('union', async (db) =>
    (
      await db.items.where('id').below(20).or('g').anyOf(1, 2).primaryKeys()
    ).sort(),
  );
  await compare('each', async (db) => {
    const result = [];
    await db.items
      .where('g')
      .anyOf(1, 2, 3)
      .each((item, cursor) => result.push([item.id, cursor.key]));
    return result;
  });
  await compare('read hook', async (db) => {
    const hook = (r) => ({ ...r, read: true });
    db.items.hook('reading', hook);
    try {
      return await db.items.where('g').anyOf(2, 3).toArray();
    } finally {
      db.items.hook('reading').unsubscribe(hook);
    }
  });
  await compare('transaction', async (db) =>
    db.transaction('rw', db.items, async () => {
      const n = await db.items.where('g').anyOf(0, 2).count();
      const a = await db.items
        .where('g')
        .anyOf(0, 2)
        .reverse()
        .limit(30)
        .primaryKeys();
      await db.items.put({ ...rows[0], g: 1 });
      const m = await db.items.where('g').anyOf(0, 2).count();
      return [n, a, m];
    }),
  );
  await compare('rollback', async (db) => {
    try {
      await db.transaction('rw', db.items, async () => {
        await db.items.where('g').anyOf(0, 2).delete();
        throw Error('rollback');
      });
    } catch (e) {
      if (e.message !== 'rollback') throw e;
    }
    return db.items.toArray();
  });
  await compare('errors', async (db) => {
    const result = [];
    for (const q of [
      (t) => t.where('unknown').anyOf(1, 2),
      (t) => t.where('id').inAnyRange([[20, 3]]),
      (t) => t.where('g').anyOf(null),
    ]) {
      try {
        result.push(await q(db.items).count());
      } catch (e) {
        result.push(e.name);
      }
    }
    return result;
  });
  const [stock, fast] = await Promise.all([
    import('/stock.mjs'),
    import('/fork.mjs'),
  ]);
  const ref = {};
  const values = [
    NaN,
    undefined,
    -0,
    ref,
    {},
    ...Array.from({ length: 100 }, (_, i) => i % 52),
  ];
  for (const size of [0, 1, 31, 32, 50, 100]) {
    const remove = [
      ref,
      NaN,
      undefined,
      0,
      ...Array.from({ length: size }, (_, i) => 2 * i),
    ].slice(0, size);
    const a = stock.remove(remove),
      b = fast.remove(remove);
    for (let i = 0; i < 2; i++) {
      const left = a.execute(values),
        right = b.execute(values);
      same(
        'array removal ' + size + ' ' + i,
        left.length === right.length &&
          left.every((v, j) => Object.is(v, right[j])),
        true,
      );
      remove.push(3);
    }
  }
  const t = databases[1].items;
  const cloned = t.where('g').anyOf(0, 3).clone().reverse();
  const ordered = (await t.toArray())
    .filter((r) => [0, 3].includes(r.g))
    .sort((a, b) => b.g - a.g || b.id - a.id);
  same('cloned reverse', await cloned.toArray(), ordered);
  const frozen = Object.freeze([Object.freeze([3, 9]), Object.freeze([6, 14])]);
  same('frozen ranges', await t.where('id').inAnyRange(frozen).count(), 11);
  same(
    'bridging overlap',
    await t
      .where('id')
      .inAnyRange([
        [1, 4],
        [8, 10],
        [3, 15],
      ])
      .primaryKeys(),
    Array.from({ length: 14 }, (_, i) => i + 1),
  );
  await new Promise((resolve, reject) => {
    const seen = [];
    const timer = setTimeout(() => {
      sub.unsubscribe();
      reject(Error('live query timeout ' + seen));
    }, 5000);
    const sub = fast
      .liveQuery(() => t.where('g').anyOf(1, 2).count())
      .subscribe({
        next(n) {
          seen.push(n);
          if (seen.length === 1)
            t.put({ ...rows[0], id: 101, g: 2 }).catch(reject);
          else {
            clearTimeout(timer);
            sub.unsubscribe();
            try {
              same('live invalidation', seen, [37, 38]);
              resolve();
            } catch (e) {
              reject(e);
            }
          }
        },
        error: reject,
      });
  });
  for (const db of databases) await db.delete();
  console.log('All checks passed', passed);
  return { passed };
}
