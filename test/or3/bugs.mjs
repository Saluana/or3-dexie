// Regression tests use explicit expected results. Stock outcomes are recorded
// as evidence. Only the patched module is required to meet the assertions.
export default async function bugs(Stock, Fast) {
  async function exercise(D, label) {
    const db = new D('dexie-regressions-' + label);
    db.version(1).stores({
      mixed: 'id,left,right,*tags',
      rows: 'id,&name,group,*tags',
    });
    const t = db.rows;
    const cases = [];
    async function check(test, expected, run) {
      let actual;
      try {
        actual = await run();
      } catch (e) {
        actual = { error: e.name };
      }
      const pass = JSON.stringify(actual) === JSON.stringify(expected);
      cases.push({ test, expected, actual, pass });
      if (label === 'fork' && !pass) throw Error(JSON.stringify(cases.at(-1)));
    }
    try {
      const ids = [
        1,
        '1',
        [1],
        ['1'],
        [[1]],
        ['a,b', 'c'],
        ['a', 'b,c'],
        new Date(1),
        new Date(2),
        new Uint8Array([1]).buffer,
        new Uint8Array([2]).buffer,
        '__proto__',
        '[object ArrayBuffer]',
        'a1',
        's1',
        Infinity,
        [Infinity],
        [-Infinity],
      ];
      await db.mixed.bulkAdd(
        ids.map((id, i) => ({ id, i, left: 1, right: 1, tags: ['a', 'b'] })),
      );
      const labels = (rows) => rows.map((x) => x.i).sort((a, b) => a - b);
      const all = ids.map((_, i) => i);
      await check(
        'or preserves distinct IndexedDB identities and deduplicates both branches',
        all,
        async () =>
          labels(
            await db.mixed
              .where('left')
              .equals(1)
              .or('right')
              .equals(1)
              .toArray(),
          ),
      );
      await check('distinct uses IndexedDB key equality', all, async () =>
        labels(await db.mixed.orderBy('tags').distinct().toArray()),
      );
      const keys = [1, 2, 3, 4, 5, 6];
      await t.bulkAdd(
        keys.map((id) => ({
          id,
          name: 'name' + id,
          group: Math.floor((id - 1) / 2),
          tags: ['a', 'b'],
        })),
      );
      await check(
        'distinct state resets between executions',
        [6, 6],
        async () => {
          const c = t.orderBy('tags').distinct();
          return [await c.count(), await c.count()];
        },
      );
      await check('distinct remains before limit', [1, 2, 3], async () =>
        t.orderBy('tags').distinct().limit(3).primaryKeys(),
      );
      await check(
        'repeated anyOf cursor',
        [
          [1, 5],
          [1, 5],
        ],
        async () => {
          const c = t
            .where('id')
            .anyOf(1, 5)
            .filter(() => true);
          return [await c.primaryKeys(), await c.primaryKeys()];
        },
      );
      await check(
        'repeated inAnyRange cursor',
        [
          [1, 2, 5],
          [1, 2, 5],
        ],
        async () => {
          const c = t
            .where('id')
            .inAnyRange([
              [1, 3],
              [5, 6],
            ])
            .filter(() => true);
          return [await c.primaryKeys(), await c.primaryKeys()];
        },
      );
      await check(
        'cloned anyOf reverse stays independent',
        [
          [5, 1],
          [1, 5],
        ],
        async () => {
          const c = t
            .where('id')
            .anyOf(1, 5)
            .filter(() => true);
          return [
            await c.clone().reverse().primaryKeys(),
            await c.primaryKeys(),
          ];
        },
      );
      await check(
        'concurrent range cursors',
        [
          [1, 2, 5],
          [5, 2, 1],
        ],
        async () => {
          const c = t
            .where('id')
            .inAnyRange([
              [1, 3],
              [5, 6],
            ])
            .filter(() => true);
          return Promise.all([
            c.primaryKeys(),
            c.clone().reverse().primaryKeys(),
          ]);
        },
      );
      await check('keys then each still receives rows', keys, async () => {
        const c = t.orderBy('group');
        await c.keys();
        const out = [];
        await c.each((obj) => out.push(obj?.id));
        return out;
      });
      await check(
        'uniqueKeys then keys preserves duplicates',
        [0, 0, 1, 1, 2, 2],
        async () => {
          const c = t.orderBy('group');
          await c.uniqueKeys();
          return c.keys();
        },
      );
      await check(
        'reverse noneOf ignores duplicate exclusions',
        [6, 5, 2, 1],
        async () => {
          return t.where('group').noneOf(1, 1, 3).reverse().primaryKeys();
        },
      );
      await check('until needs values for primaryKeys', [1, 2], async () => {
        return t
          .orderBy('id')
          .until((row) => row?.id === 3)
          .primaryKeys();
      });
      await check('until needs values for keys', [0, 0], async () => {
        return t
          .orderBy('group')
          .until((row) => row?.group === 1)
          .keys();
      });
      await check(
        'cloned ignoreCase queries are independent',
        [
          [5, 1],
          [1, 5],
        ],
        async () => {
          const c = t.where('name').anyOfIgnoreCase('NAME1', 'NAME5');
          return [
            await c.clone().reverse().primaryKeys(),
            await c.primaryKeys(),
          ];
        },
      );
      if (typeof t.bulkUpdate === 'function') {
        await check(
          'bulkUpdate maps every failed position after skipping a missing row',
          [1, 2],
          async () => {
            try {
              await t.bulkUpdate(
                [99, 1, 2].map((key) => ({ key, changes: { name: 'name6' } })),
              );
            } catch (e) {
              if (e.name !== 'BulkError') throw e;
              return Object.keys(e.failuresByPos).map(Number);
            }
          },
        );
      }
      return {
        version: D.semVer,
        passed: cases.filter((c) => c.pass).length,
        cases,
      };
    } finally {
      await db.delete();
    }
  }
  const stock = await exercise(Stock, 'stock');
  const fork = await exercise(Fast, 'fork');
  console.log(
    'Regression checks',
    fork.passed,
    'passed. Stock',
    stock.version,
    'failed',
    stock.cases.filter((c) => !c.pass).length,
  );
  return { stock, fork };
}
