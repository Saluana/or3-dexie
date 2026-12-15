export default async function writeChecks(Stock, Fast) {
  let passed = 0;
  const equal = (name, a, b) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw new Error(
        name +
          ' mismatch ' +
          JSON.stringify(a)?.slice(0, 80) +
          ' / ' +
          JSON.stringify(b)?.slice(0, 80),
      );
    ++passed;
  };
  const dbs = [Stock, Fast].map((D, i) => {
    const db = new D('write-checks-' + i);
    db.version(1).stores({ items: 'id,&tag', other: ',tag' });
    return db;
  });
  const ids = Array.from({ length: 160 }, (_, i) => i);
  const obj = (id) => ({ id, tag: 'tag-' + id, nested: { value: 1 } });
  async function compare(name, fn) {
    const result = [];
    for (const db of dbs) {
      await db.items.clear();
      await db.items.bulkAdd(ids.map(obj));
      result.push([await fn(db.items, db), await db.items.toArray()]);
    }
    equal(name, result[1], result[0]);
  }
  await compare('ascending', (t) => t.bulkDelete(ids));
  await compare('descending', (t) => t.bulkDelete(ids.slice().reverse()));
  await compare('adjacent', (t) => t.bulkDelete(ids.slice(3, -4)));
  await compare('permuted', (t) =>
    t.bulkDelete(ids.map((i) => (i * 37) % 160)),
  );
  await compare('duplicate', (t) => t.bulkDelete(ids.concat(1)));
  await compare('sparse', async (t) => {
    await t.bulkAdd([obj(15.25), obj(-1), obj('trailing')]);
    await t.bulkDelete(ids);
  });
  await compare('equal-sized different set', async (t) => {
    await t.delete(5);
    await t.put(obj(7.5));
    await t.bulkDelete(ids);
  });
  await compare('strings', async (t) => {
    const strings = ids.map((i) => 'str' + i).sort();
    await t.bulkAdd(strings.map(obj));
    await t.bulkDelete(strings);
  });
  await compare('input mutation', async (t) => {
    const snapshot = ids.slice();
    const deleting = t.bulkDelete(snapshot);
    snapshot[2] = 500;
    await deleting;
  });
  await compare('hook', async (t) => {
    let calls = [];
    const hook = (key, row) => calls.push([key, row.id]);
    t.hook('deleting', hook);
    try {
      await t.bulkDelete(ids);
    } finally {
      t.hook('deleting').unsubscribe(hook);
    }
    return calls;
  });
  await compare('explicit concurrent writes', (t, db) =>
    db.transaction('rw', t, async () => {
      await Promise.all([t.bulkDelete(ids), t.put(obj(101))]);
    }),
  );
  await compare('explicit rollback', async (t, db) => {
    try {
      await db.transaction('rw', t, async () => {
        await t.bulkDelete(ids);
        throw Error('rollback');
      });
    } catch (e) {
      if (e.message !== 'rollback') throw e;
    }
  });
  await compare('point update', (t) => t.update(2, { 'nested.value': 3 }));
  await compare('missing', (t) => t.update(500, { tag: 'missing' }));
  await compare('plain object', (t) => t.update(obj(1), { tag: 'changed' }));
  await compare('no-op', (t) => t.update(2, { tag: 'tag-2' }));
  await compare('function', (t) =>
    t.update(1, (row, context) => {
      row.tag = 'row-' + context.primKey;
    }),
  );
  await compare('primary key change', (t) =>
    t.update(1, { id: 500, tag: 'tag-500' }),
  );
  await compare('constraint failure', async (t) => {
    try {
      await t.update(1, { tag: 'tag-2' });
    } catch (err) {
      return [err.name, err.successCount, err.failures?.[0]?.name];
    }
    throw Error('Expected unique constraint violation');
  });
  await compare('update hooks', async (t) => {
    const events = [];
    const hook = (changes, key, old) => {
      events.push([changes, key, old]);
      return { extra: 1 };
    };
    t.hook('updating', hook);
    try {
      await t.update(1, { tag: 'new-tag' });
    } finally {
      t.hook('updating').unsubscribe(hook);
    }
    return events;
  });
  await compare('outbound', async (t, db) => {
    await db.other.bulkAdd(ids.map(obj), ids);
    const changed = await db.other.update(101, { tag: 'new' });
    const row = await db.other.get(101);
    await db.other.bulkDelete(ids);
    return [changed, row, await db.other.count()];
  });
  for (const db of dbs) await db.delete();
  const custom = new Fast('write-custom');
  custom.version(1).stores({ items: 'id' });
  const operations = [];
  custom.use({
    stack: 'dbcore',
    create: (core) => ({
      table(name) {
        const table = core.table(name);
        return {
          ...table,
          mutate(req) {
            operations.push(req.type);
            return table.mutate(req);
          },
        };
      },
    }),
  });
  await custom.items.bulkAdd(ids.map(obj));
  await custom.items.bulkDelete(ids);
  equal('custom operations', operations, ['add', 'delete']);
  await custom.delete();
  console.log('Write checks passed', passed);
  return { passed };
}
