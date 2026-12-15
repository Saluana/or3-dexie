import { openResident } from './fork.mjs';

export default async function checks(Stock, Fast) {
  let passed = 0;
  function ok(condition, label) {
    if (!condition) throw Error(label);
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
  const db = new Fast('native-count');
  db.version(1).stores({ items: 'id,group' });
  const rows = Array.from({ length: 4096 }, (_, id) => ({ id, group: id % 4 }));
  const t = db.items;
  await t.bulkPut(rows);
  for (const limit of [1023, 1024, 2048, 6000]) {
    ok(
      (await t.offset(999).limit(limit).count()) === Math.min(limit, 3097),
      'offset and limit',
    );
    ok(
      (await t.reverse().offset(999).limit(limit).count()) ===
        Math.min(limit, 3097),
      'reverse count',
    );
    ok(
      (await t.where('group').anyOf(2, 3, 3).limit(limit).count()) ===
        Math.min(limit, 2048),
      'capped anyOf',
    );
    ok(
      (await t
        .where('id')
        .inAnyRange([
          [20, 901],
          [750, 1500],
          [2000, 2400],
        ])
        .limit(limit)
        .count()) === Math.min(limit, 1880),
      'capped disjoint ranges',
    );
  }
  ok((await t.offset(5000).limit(1024).count()) === 0, 'offset beyond end');
  ok((await t.limit(2000).offset(50).count()) === 1950, 'limit before offset');
  ok(
    (await t.offset(400).limit(2000).offset(50).count()) === 1950,
    'repeated offset',
  );
  ok(
    (await t.offset(100).limit(3000).limit(1024).count()) === 1024,
    'two caps',
  );
  ok(
    (await t.where('group').anyOf(1, 3).offset(10).limit(3000).count()) ===
      2038,
    'offset after algorithm',
  );
  db.close();

  const proto = IDBDatabase.prototype,
    transaction = proto.transaction;
  const store = IDBObjectStore.prototype,
    add = store.add;
  const name = 'group-checks',
    physical = 'dexie-resident-v1:' + name;
  const writes = [];
  let abort = false,
    adds = 0,
    table;
  proto.transaction = function (...args) {
    const tx = transaction.apply(this, args);
    if (this.name === physical && tx.mode === 'readwrite') {
      const state = { complete: false, strict: tx.durability === 'strict' };
      writes.push(state);
      tx.addEventListener('complete', () => {
        state.complete = true;
      });
      if (abort) {
        abort = false;
        queueMicrotask(() => tx.abort());
      }
    }
    return tx;
  };
  store.add = function (...args) {
    if (this.transaction.db.name === physical) adds++;
    return add.apply(this, args);
  };
  try {
    for (const groupCommit of [false, true, 'writes']) {
      table = await openResident(name, { groupCommit });
      await table.clear();
      writes.length = 0;
      const ids = await Promise.all([
        table.put({ id: 1 }),
        table.put({ id: 2 }),
        table.bulkPut([{ id: 3 }, { id: 4 }]),
        table.bulkPut([{ id: 5 }]),
      ]);
      ok(ids.join() === '1,2,4,5', 'bulk result keys');
      ok(
        writes.length === (groupCommit === 'writes' ? 1 : groupCommit ? 3 : 4),
        'group policy',
      );
      writes.length = 0;
      await Promise.all([
        table.delete(1),
        table.bulkDelete([2, 3]),
        table.delete(4),
      ]);
      ok(writes.length === (groupCommit === 'writes' ? 1 : 3), 'delete policy');
      await table.close();
    }
    const open = () => openResident(name, { groupCommit: 'writes' });
    table = await open();
    await table.clear();
    writes.length = adds = 0;
    const pending = [];
    for (let i = 0; i < rows.length; i += 2)
      pending.push(table.bulkPut(rows.slice(i, i + 2)));
    const ids = await Promise.all(pending);
    ok(
      ids.every((id, i) => id === 2 * i + 1),
      'per-call result',
    );
    ok(
      writes.length === 1 &&
        writes[0].strict &&
        writes[0].complete &&
        adds === 16,
      'one completed strict transaction with 16 packed pages',
    );
    writes.length = adds = 0;
    await Promise.all(rows.map((row) => table.delete(row.id)));
    ok(
      writes.length === 1 &&
        writes[0].complete &&
        adds === 16 &&
        (await table.stats()).size === 0,
      'packed deletes',
    );
    writes.length = 0;
    await Promise.all([
      table.bulkPut(rows.slice(0, -1)),
      table.bulkPut(rows.slice(-2)),
      table.put({ id: 1 }),
    ]);
    ok(writes.length === 2, 'group cap without splitting a call');
    await table.clear();
    writes.length = 0;
    const [, view, , missing] = await Promise.all([
      table.put({ id: 2, v: 1 }),
      table.snapshot(),
      table.delete(2),
      table.getSnapshot(2),
      table.put({ id: 2, v: 2 }),
    ]);
    ok(
      view[0].v === 1 &&
        missing === undefined &&
        (await table.getSnapshot(2)).v === 2 &&
        writes.length === 3,
      'reads separate groups',
    );
    writes.length = 0;
    await Promise.all([
      table.put({ id: 2 }),
      table.delete(2),
      table.bulkPut([
        { id: 2, v: 3 },
        { id: 2, v: 4 },
      ]),
    ]);
    ok(
      writes.length === 3 && (await table.get(2)).v === 4,
      'operation order and duplicate keys',
    );
    const row = { id: 1, meta: { edits: [{ n: 1 }] } };
    row.self = row;
    const symbol = Symbol();
    await table.bulkPut([row, { id: '1', [symbol]: { unsafe: true } }]);
    const snap = await table.snapshot();
    ok(
      snap === (await table.snapshot()) &&
        snap[0] === (await table.getSnapshot(1)),
      'snapshot reuse',
    );
    ok(
      snap[0].self === snap[0] && snap[2][symbol] === undefined,
      'cycles and ignored symbols',
    );
    await rejects(() => snap.pop(), 'frozen result');
    await rejects(() => {
      snap[0].meta.edits[0].n = 5;
    }, 'deep freeze');
    await rejects(() => snap[0].meta.edits.push({}), 'frozen array');
    row.meta.edits[0].n = 10;
    const visited = [];
    await table.each((x) => {
      visited.push(x.id);
      if (x.meta) x.meta.edits[0].n = 9;
    });
    ok(
      JSON.stringify(visited) === '[1,2,"1"]' &&
        (await table.get(1)).meta.edits[0].n === 1,
      'ordered independent copies',
    );
    await rejects(
      () =>
        table.each(() => {
          throw Error('stop');
        }),
      'visitor throws',
    );
    abort = true;
    const failed = await Promise.allSettled([
      table.put({ id: 1 }),
      table.bulkPut([{ id: 3 }]),
    ]);
    ok(
      failed.every((v) => v.status === 'rejected') &&
        snap === (await table.snapshot()),
      'whole group fails before publication',
    );
    await rejects(
      () =>
        table.transaction(async (tx) => {
          await tx.clear();
          throw Error('rollback');
        }),
      'rollback',
    );
    ok(snap === (await table.snapshot()), 'no stale cache after abort');
    await table.transaction((tx) => tx.put({ id: 2, v: 5 }));
    const next = await table.snapshot();
    ok(
      snap !== next &&
        next[1].v === 5 &&
        snap[1].v === 4 &&
        next[0] === snap[0],
      'same-size replacement',
    );
    await table.close();
    table = await open();
    ok(
      !(await table.get(3)) &&
        (await table.getSnapshot(1)).meta.edits[0].n === 1 &&
        (await table.get(2)).v === 5,
      'replay after rollback',
    );
    await table.bulkDelete([1, 2]);
    ok((await table.snapshot()).length === 1, 'delete invalidation');
    await table.clear();
    ok((await table.snapshot()).length === 0, 'clear invalidation');
    for (const bad of [
      new Date(),
      new Map(),
      new Set(),
      new ArrayBuffer(4),
      new Uint8Array([2]),
    ]) {
      await table.put({ id: 1, bad });
      await rejects(() => table.getSnapshot(1), 'reject built-in');
      await rejects(() => table.snapshot(), 'reject repeated read');
      ok(
        (await table.get(1)).bad.constructor === bad.constructor,
        'regular read still works',
      );
    }
    await table.put(JSON.parse('{"id":1,"__proto__":{"test":7}}'));
    const own = await table.getSnapshot(1);
    ok(
      Object.hasOwn(own, '__proto__') &&
        own.__proto__.test === 7 &&
        Object.isFrozen(own.__proto__),
      'own prototype-named data',
    );
  } finally {
    proto.transaction = transaction;
    store.add = add;
    if (table) await table.close();
  }
  console.log(passed, 'count, group commit and snapshot checks');
  return { passed };
}
