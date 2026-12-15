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
    await table.clear();
    const base = rows.slice(0, 512);
    await table.bulkPut(base);
    const requested = await table.bulkGet([0, 1, 2, 2, 3, '3', 4, 1000]);
    ok(
      requested[2] !== requested[3] &&
        requested[3].id === 2 &&
        requested[5] === undefined &&
        requested[6].id === 4 &&
        requested[7] === undefined,
      'ordered prefix with mismatches and misses',
    );
    const frozen = await table.snapshot();
    const replacement = base.map((r) => ({ ...r, v: 1 })).reverse();
    await table.bulkPut(replacement);
    ok(
      (await table.stats()).logged === 512 &&
        (await table.stats()).pageCount === 2,
      'permuted keys checkpoint',
    );
    ok(
      (await table.toArray())[0].v === 1 && !frozen[0].v,
      'replacement refreshes cached order',
    );
    const dup = base.map((r) => ({ ...r, v: 2 }));
    dup[0] = { id: 1, v: 100 };
    await table.bulkPut(dup);
    ok(
      (await table.stats()).logged === 1024 &&
        (await table.get(0)).v === 1 &&
        (await table.get(1)).v === 2,
      'duplicate cannot replace missing row',
    );
    const changed = base.map((r) => ({ ...r, v: 3 }));
    changed[0] = { id: '0', v: 3 };
    await table.bulkPut(changed);
    await table.close();
    table = await open();
    ok(
      (await table.stats()).size === 513 &&
        (await table.get(0)).v === 1 &&
        (await table.get('0')).v === 3,
      'substituted key retains omitted row through replay',
    );
    const current = await table.snapshot();
    const newValues = current.map((x) => ({ ...x, v: 4 }));
    let attempted = 0;
    const originalAdd = store.add;
    // Make two pages collide in IndexedDB after the clear was queued.
    // Cancel the default error action to verify explicit atomic rollback.
    store.add = function (entry) {
      if (this.transaction.db.name !== physical)
        return originalAdd.call(this, entry);
      const req = originalAdd.call(this, { ...entry, seq: 10 });
      ++attempted;
      req.onerror = (e) => e.preventDefault();
      return req;
    };
    try {
      await rejects(
        () => table.bulkPut(newValues),
        'asynchronous second-page constraint failure',
      );
    } finally {
      store.add = originalAdd;
    }
    ok(
      attempted === 3 && (await table.snapshot()) === current,
      'failed replacement keeps old snapshot',
    );
    await table.close();
    table = await open();
    ok(
      JSON.stringify(await table.toArray()) === JSON.stringify(current),
      'failed replacement retains all prior journal pages',
    );
    await table.bulkPut(newValues);
    ok(
      (await table.stats()).logged === 513 &&
        (await table.toArray()).every((x) => x.v === 4),
      'retry commits a full replacement',
    );
    await table.put({ id: 2, v: 6 });
    ok(
      (await table.toArray())[2].v === 6,
      'partial overwrite refreshes sorted rows',
    );
    await table.delete(2);
    ok((await table.toArray())[2].id === 3, 'delete refreshes sorted rows');
    await table.clear();
    const shared = { label: 'nested', n: BigInt(5), undef: undefined };
    const graph = { id: 1, shared, ref: shared, arr: new Array(6) };
    graph.arr[2] = shared;
    graph.arr[4] = graph;
    graph.arr.extra = shared;
    await table.put(graph);
    await table.snapshot();
    const [a, b] = await table.bulkGet([1, 1]);
    ok(
      a.shared === a.ref &&
        a.shared === a.arr[2] &&
        a.arr.extra === a.ref &&
        a.arr[4] === a,
      'aliases and cycles',
    );
    ok(
      !Object.hasOwn(a.arr, 0) &&
        a.arr.length === 6 &&
        Object.hasOwn(a.shared, 'undef') &&
        a.shared.n === 5n,
      'holes and primitives',
    );
    a.shared.n = 0;
    ok(
      b.shared.n === 5n && (await table.get(1)).ref.n === 5n,
      'nested copies are independent',
    );
    const other = {
      id: 2,
      shared,
      set: new Set([shared]),
      date: new Date(0),
      bytes: new Uint8Array([1, 2]),
    };
    await table.put(other);
    const mixed = await table.get(2);
    ok(
      mixed.set.has(mixed.shared) &&
        mixed.date.getTime() === 0 &&
        mixed.bytes[1] === 2,
      'built-in fallback preserves references',
    );
    await table.put({ id: 3, child: JSON.parse('{"__proto__":{"v":10}}') });
    const child = (await table.get(3)).child;
    ok(
      Object.hasOwn(child, '__proto__') &&
        child.__proto__.v === 10 &&
        child.v === undefined,
      'nested prototype-named field',
    );
    const chain = { id: 4 };
    let cursor = chain;
    for (let i = 0; i < 100; i++) cursor = cursor.next = { i };
    cursor.root = chain;
    await table.put(chain);
    const deep = await table.get(4);
    cursor = deep;
    for (let i = 0; i < 100; i++) cursor = cursor.next;
    ok(cursor.root === deep, 'deep graph fallback');
  } finally {
    proto.transaction = transaction;
    store.add = add;
    if (table) await table.close();
  }
  console.log(passed, 'count, group commit and snapshot checks');
  return { passed };
}
