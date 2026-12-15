import { openResident } from './fork.mjs';
export default async function checks() {
  let passed = 0;
  function ok(value, label) {
    if (!value) throw Error(label);
    passed++;
  }
  async function rejects(fn, label) {
    let rejected = false;
    try {
      await fn();
    } catch {
      rejected = true;
    }
    ok(rejected, label);
  }
  const name = 'checks';
  const open = () => openResident(name, { groupCommit: true });
  let table;
  const proto = IDBDatabase.prototype;
  const original = proto.transaction;
  const writes = [];
  let abort = false;
  proto.transaction = function (...args) {
    const t = original.apply(this, args);
    if (t.mode === 'readwrite' && this.name === 'dexie-resident-v1:' + name) {
      const entry = { durability: t.durability, complete: false };
      writes.push(entry);
      t.addEventListener('complete', () => {
        entry.complete = true;
      });
      if (abort) {
        abort = false;
        queueMicrotask(() => t.abort());
      }
    }
    return t;
  };
  try {
    table = await open();
    await rejects(() => open(), 'refuse second owner');
    writes.length = 0;
    const mutable = {
      id: 1,
      body: { arr: [9] },
      bytes: new Uint8Array([1, 2]),
    };
    const p = table.put(mutable);
    mutable.body.arr.push(11);
    mutable.bytes.fill(5);
    ok(
      (await p) === 1 && writes.length === 1 && writes[0].complete,
      'put acknowledged after commit',
    );
    const value = await table.get(1);
    ok(value.body.arr.length === 1 && value.bytes[0] === 1, 'input snapshot');
    value.body.arr.push(12);
    ok((await table.get(1)).body.arr.length === 1, 'output isolation');
    const repeated = await table.bulkGet([1, 5, 1]);
    ok(
      repeated[1] === undefined && repeated[0].body !== repeated[2].body,
      'bulk clones and misses',
    );
    await table.bulkPut([
      { id: '1' },
      { id: 0 },
      { id: 2 },
      { id: 'abc' },
      { id: 2, v: 3 },
    ]);
    ok((await table.get(2)).v === 3, 'last put wins');
    ok(
      JSON.stringify((await table.toArray()).map((r) => r.id)) ===
        '[0,1,2,"1","abc"]',
      'key order',
    );
    await table.delete('abc');
    await table.bulkDelete([2, 2, 500, '1']);
    ok(
      JSON.stringify((await table.toArray()).map((r) => r.id)) === '[0,1]',
      'delete order',
    );
    let expired;
    const out = await table.transaction(async (tx) => {
      expired = tx;
      await tx.bulkPut([{ id: 3 }, { id: 4 }]);
      await tx.bulkDelete([3, 4]);
      await tx.delete(1);
      ok(
        (await tx.bulkGet([1, 3, 4])).every((r) => r === undefined),
        'staged deletes',
      );
      await tx.put({ id: 2 });
      ok((await tx.toArray()).length === 2, 'staged toArray');
      return 'done';
    });
    ok(out === 'done' && (await table.get(2)).id === 2, 'transaction result');
    await rejects(
      () => expired.put({ id: 'z' }),
      'cannot use closed transaction',
    );
    await rejects(
      () =>
        table.transaction(async (tx) => {
          await tx.clear();
          await tx.put({ id: 'z' });
          throw Error('rollback');
        }),
      'rollback propagates',
    );
    ok(!(await table.get('z')) && !!(await table.get(2)), 'rollback state');
    await rejects(() => table.put({ id: NaN }), 'invalid key');
    await rejects(() => table.bulkPut([{ id: 3 }, {}]), 'missing id');
    await rejects(
      () => table.put({ id: 3, method() {} }),
      'unsupported fields',
    );
    ok((await table.get(3)) === undefined, 'no partial batch');
    const count = writes.length;
    await Promise.all(
      Array.from({ length: 600 }, (_, i) => table.put({ id: i, v: i })),
    );
    ok(
      writes.length === count + 1 && writes.at(-1).complete,
      'concurrent puts share completed transaction',
    );
    const [a, read, b] = await Promise.all([
      table.put({ id: 2, x: 1 }),
      table.get(2),
      table.put({ id: 2, x: 2 }),
    ]);
    ok(
      a === 2 && b === 2 && read.x === 1 && (await table.get(2)).x === 2,
      'read barrier',
    );
    abort = true;
    const failures = await Promise.allSettled([
      table.put({ id: 2, x: 100 }),
      table.put({ id: 2000 }),
    ]);
    ok(
      failures.every((x) => x.status === 'rejected'),
      'failed group rejected',
    );
    ok(
      !(await table.get(2000)) && (await table.get(2)).x === 2,
      'aborted values invisible',
    );
    abort = true;
    await rejects(() => table.checkpoint(), 'aborted checkpoint');
    ok(
      writes.every((w) => w.durability === 'strict'),
      'native strict durability',
    );
    const add = IDBObjectStore.prototype.add;
    let page = 0;
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === 'journal' && ++page === 2)
        throw new DOMException('Injected error', 'QuotaExceededError');
      return add.apply(this, args);
    };
    try {
      await rejects(
        () =>
          table.bulkPut(
            Array.from({ length: 512 }, (_, id) => ({ id: id + 2500 })),
          ),
        'later page error',
      );
      ok(page === 2, 'fault reached the second page');
    } finally {
      IDBObjectStore.prototype.add = add;
    }
    ok(!(await table.get(2500)), 'failed first page not visible');
    const before = JSON.stringify(await table.toArray());
    await table.close();
    await rejects(() => table.get(2), 'closed owner cannot read');
    table = await open();
    ok(
      JSON.stringify(await table.toArray()) === before,
      'aborted checkpoint preserves prior data',
    );
    await table.checkpoint();
    ok((await table.stats()).pageCount === 3, 'checkpoint size');
    await table.close();
    table = await open();
    ok(JSON.stringify(await table.toArray()) === before, 'replay checkpoint');
    await table.transaction(async (tx) => {
      await tx.clear();
      await tx.put({ id: 'after' });
    });
    const cycle = { id: 70 };
    cycle.self = cycle;
    const late = table.put(cycle);
    await table.close();
    await late;
    table = await openResident(name, {groupCommit:false});
    const again = await table.get(70);
    ok(
      again === again.self && (await table.toArray()).length === 2,
      'closing drains accepted writes and preserves cycles',
    );
    const n = writes.length;
    await Promise.all([table.put({ id: 91 }), table.put({ id: 92 })]);
    ok(writes.length === n + 2, 'explicitly independent transactions');
    await table.clear();
    await table.close();
    table = await open();
    ok((await table.toArray()).length === 0, 'clear persists');
  } finally {
    proto.transaction = original;
    await table.close();
  }
  console.log('Resident checks passed', passed);
  return { passed, writes };
}
