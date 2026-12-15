import { openTable, openResident, openPaged } from './fork.mjs';

export default async function checks(Stock, Dexie) {
  let passed = 0;
  function ok(x, label) {
    if (!x) throw Error(label);
    passed++;
  }
  async function rejects(fn, label) {
    try {
      await fn();
    } catch {
      ok(true, label);
      return;
    }
    throw Error(label);
  }
  ok(
    Dexie.openTable === openTable &&
      Dexie.openResident === openResident &&
      Dexie.openPaged === openPaged,
    'default import',
  );
  const proto = IDBDatabase.prototype,
    original = proto.transaction;
  const store = IDBObjectStore.prototype,
    put = store.put;
  let log = [],
    failPage = false,
    pages = 0;
  proto.transaction = function (...args) {
    const t = original.apply(this, args);
    const event = { name: this.name, mode: t.mode, durability: t.durability };
    t.addEventListener('complete', () => (event.done = true));
    log.push(event);
    return t;
  };
  store.put = function (...args) {
    if (
      this.name === 'pages' &&
      this.transaction.db.name.startsWith('dexie-auto-v1:')
    ) {
      ++pages;
      if (failPage && pages === 2)
        throw new DOMException('fail', 'QuotaExceededError');
    }
    return put.apply(this, args);
  };
  const writes = () => log.filter((x) => x.mode === 'readwrite');
  const reads = () => log.filter((x) => x.mode === 'readonly');
  const name = 'default-table';
  const schema = { items: 'id,&code', other: 'id' };
  let db, table;
  try {
    db = new Stock(name);
    db.version(1).stores(schema);
    await db.items.put({ id: 0, code: 'old' });
    db.close();
    db = new Dexie(name);
    db.version(1).stores(schema);
    await db.open();
    ok((await db.items.get(0)).code === 'old', 'stock data visible');
    log = [];
    const out = await Promise.all([
      db.items.put({ id: 1 }),
      db.items.bulkPut([{ id: 2 }, { id: 3 }]),
      db.items.put({ id: 4 }),
    ]);
    ok(
      out.join() === '1,3,4' && writes().length === 1 && writes()[0].done,
      'ordinary Dexie writes grouped ' + JSON.stringify(log),
    );
    log = [];
    const lookups = await Promise.all([
      db.items.get(1),
      db.items.bulkGet([3, 4]),
    ]);
    ok(
      reads().length === 1 && lookups[1][1].id === 4,
      'ordinary reads share one snapshot',
    );
    log = [];
    const [, middle] = await Promise.all([
      db.items.put({ id: 1, v: 1 }),
      db.items.get(1),
      db.items.put({ id: 1, v: 2 }),
    ]);
    ok(
      middle.v === 1 &&
        writes().length === 2 &&
        (await db.items.get(1)).v === 2,
      'read barrier',
    );
    log = [];
    await db.items.put({ id: 1 });
    await db.items.put({ id: 2 });
    ok(writes().length === 2, 'independent when awaited');
    log = [];
    await Promise.all([db.items.delete(2), db.items.bulkDelete([3, 4])]);
    ok(writes().length === 1, 'group deletes');
    const result = await Promise.allSettled([
      db.items.put({ id: 1, code: 'a' }),
      db.items.put({ id: 2, code: 'a' }),
      db.items.put({ id: 3, code: 'b' }),
    ]);
    ok(
      result.map((r) => r.status).join() === 'fulfilled,rejected,fulfilled' &&
        (await db.items.get(3)).code === 'b',
      'constraint failure isolation',
    );
    await rejects(
      () =>
        db.transaction('rw', db.items, db.other, async () => {
          await db.items.put({ id: 5 });
          await db.other.put({ id: 6 });
          throw Error('abort');
        }),
      'explicit abort',
    );
    ok(
      !(await db.items.get(5)) && !(await db.other.get(6)),
      'explicit rollback retains scope',
    );
    let calls = 0;
    const cb = () => {
      calls++;
    };
    db.items.hook('creating', cb);
    log = [];
    await Promise.all([db.items.put({ id: 7 }), db.items.put({ id: 8 })]);
    ok(
      calls === 2 && writes().length === 2,
      'hooks retain original transactions',
    );
    db.items.hook.creating.unsubscribe(cb);
    db.close();
    db = new Dexie(name, { groupCommit: false });
    db.version(1).stores(schema);
    await db.open();
    log = [];
    await Promise.all([db.items.put({ id: 11 }), db.items.put({ id: 12 })]);
    ok(writes().length === 2, 'standard opt out');
    db.close();
    db = new Stock(name);
    db.version(1).stores(schema);
    ok((await db.items.get(12)).id === 12, 'standard data readable by stock');
    db.close();
    table = await openResident(name);
    log = [];
    await Promise.all([table.put({ id: 1 }), table.bulkPut([{ id: 2 }])]);
    ok(writes().length === 1, 'resident default grouped writes');
    await table.close();
    table = await Dexie.openTable(name);
    await rejects(() => openTable(name), 'single owner');
    const data = Array.from({ length: 4000 }, (_, id) => ({
      id,
      body: 'msg ' + id,
      v: 0,
    }));
    log = [];
    pages = 0;
    const keys = await Promise.all([
      table.bulkPut(data.slice(0, 2000)),
      table.bulkPut(data.slice(2000)),
    ]);
    ok(
      keys.join() === '1999,3999' &&
        pages === 2 &&
        writes().length === 1 &&
        writes()[0].done &&
        writes()[0].durability === 'strict',
      'automatic combined commit and packing',
    );
    log = [];
    const first = await table.get(1);
    first.v = 5;
    ok(
      (await table.get(1)).v === 0 && reads().length === 0,
      'mutable reads isolated in memory',
    );
    const frozen = await table.snapshot();
    ok(
      Object.isFrozen(frozen) && frozen === (await table.snapshot()),
      'frozen snapshot reused',
    );
    failPage = true;
    pages = 0;
    await rejects(
      () => table.bulkPut(data.map((r) => ({ ...r, v: 4 }))),
      'page rollback',
    );
    failPage = false;
    ok(
      frozen === (await table.snapshot()),
      'aborted replacement kept snapshot',
    );
    await table.close();
    table = await openTable(name);
    log = [];
    ok(
      (await table.get(3277)).v === 0 && reads().length === 1,
      'direct cold read',
    );
    ok(
      (await table.get(3277)).v === 0 && reads().length === 1,
      'cached second read',
    );
    const some = await table.bulkGet([1, 1, 1999, 3277, 3000, 'missing']);
    ok(
      reads().length === 2 &&
        some[0] !== some[1] &&
        some[2].id === 1999 &&
        some[3].id === 3277 &&
        some[4].id === 3000 &&
        some[5] === undefined,
      'selective cold bulk read',
    );
    const cached = await table.getSnapshot(1);
    ok(
      cached.id === 1 && reads().length === 2,
      'point cache after selective bulk read',
    );
    await table.put({ id: 1, v: 7 });
    await table.delete(2);
    log = [];
    const full = await table.toArray();
    ok(
      full.length === 3999 &&
        full[1].v === 7 &&
        full[2].id === 3 &&
        reads().length === 1,
      'hydrate after cold edits',
    );
    log = [];
    ok(
      (await table.bulkGet([0, 3, 5]))[1].id === 3 && reads().length === 0,
      'warm bulk reads',
    );
    await table.transaction(async (tx) => {
      await tx.put({ id: '1', data: { x: 9 } });
      await tx.put({ id: -7 });
      await tx.delete(10);
      await tx.put({ id: 11, v: 1 });
    });
    await table.close();
    table = await Dexie.openTable(name);
    ok(
      !(await table.get(2)) &&
        !(await table.get(10)) &&
        (await table.get(11)).v === 1,
      'deleted base rows stay deleted',
    );
    ok(
      (await table.get('1')).data.x === 9 &&
        (await table.get(1)).v === 7 &&
        (await table.get(-7)).id === -7,
      'mixed IDs',
    );
    await table.bulkPut(data.slice().reverse());
    ok((await table.get(2)).id === 2, 'replacement revives tombstone');
    await table.close();
    table = await openTable(name);
    ok(
      (await table.toArray()).length === 4002 && (await table.get(1)).v === 0,
      'reopen after replacement',
    );
    await rejects(
      () =>
        table.transaction(async (tx) => {
          await tx.clear();
          throw Error('abort');
        }),
      'clear abort',
    );
    ok((await table.toArray()).length === 4002, 'aborted clear invisible');
    await table.transaction(async (tx) => {
      await tx.clear();
      await tx.bulkPut(data.slice(0, 2010));
    });
    await table.close();
    table = await Dexie.openTable(name, { groupCommit: false });
    ok(
      (await table.toArray()).length === 2010 && !(await table.get('1')),
      'atomic clear replacement',
    );
    log = [];
    await Promise.all([table.put({ id: 2 }), table.put({ id: 3 })]);
    ok(writes().length === 2, 'standalone opt out');
    await table.clear();
    await table.close();
    table = await openTable(name);
    ok((await table.toArray()).length === 0, 'cleared across reopen');
  } finally {
    db?.close();
    await table?.close();
    proto.transaction = original;
    store.put = put;
  }
  console.log('Default checks passed', passed);
  return { passed };
}
