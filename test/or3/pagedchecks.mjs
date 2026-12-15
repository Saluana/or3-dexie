import { openPaged } from './fork.mjs';

export default async function checks() {
  let passed = 0;
  const ok = (condition, label) => {
    if (!condition) throw Error(label);
    passed++;
  };
  const rejects = async (fn, label) => {
    try {
      await fn();
    } catch {
      ok(true, label);
      return;
    }
    throw Error(label);
  };
  const name = 'paged-atomic';
  const open = () => openPaged(name);
  let t = await open(),
    other = await open();
  const proto = IDBDatabase.prototype;
  const original = proto.transaction,
    store = IDBObjectStore.prototype,
    put = store.put;
  const log = [];
  proto.transaction = function (...args) {
    const tx = original.apply(this, args);
    if (this.name === 'dexie-paged-v1:' + name && tx.mode === 'readwrite') {
      const entry = { strict: tx.durability === 'strict', done: false };
      tx.addEventListener('complete', () => {
        entry.done = true;
      });
      log.push(entry);
    }
    return tx;
  };
  try {
    const expected = new Map();
    const readAll = async (label, table = t) => {
      const list = Array.from(expected.values()).sort((a, b) => a.id - b.id);
      ok(JSON.stringify(await table.toArray()) === JSON.stringify(list), label);
    };
    const range = (start, n, rev) =>
      Array.from({ length: n }, (_, i) => ({
        id: start + i,
        v: rev,
        body: 'text\0😀' + i,
      }));
    async function write(input, label) {
      const n = log.length;
      const p = t.bulkPut(input);
      for (const row of input) expected.set(row.id, structuredClone(row));
      if (input.length) input[0].body = 'caller changed input';
      ok((await p) === input.at(-1)?.id, label + ' last key');
      ok(
        log.length === n + (input.length ? 1 : 0) &&
          (!input.length || (log[n].strict && log[n].done)),
        label + ' strict atomic commit',
      );
      await readAll(label, other);
    }
    await rejects(() => openPaged(''), 'empty name');
    for (const id of [
      -1,
      0.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '1',
      null,
    ]) {
      await rejects(() => t.put({ id }), 'invalid put');
      await rejects(() => t.get(id), 'invalid get');
    }
    await rejects(() => t.put(Object.create({ id: 1 })), 'inherited key');
    await rejects(
      () =>
        t.bulkPut([
          {
            get id() {
              return 1;
            },
          },
        ]),
      'id getter',
    );
    await rejects(() => t.bulkPut([{}, ...range(0, 1999, 0)]), 'missing key');
    await write([], 'empty');
    await write(range(13, 2100, 1), 'sparse edges');
    ok(
      (await t.get(4)) === undefined && (await t.get(2113)) === undefined,
      'holes',
    );
    await write(range(0, 6000, 2), 'three full pages');
    for (const id of [0, 1, 1999, 2000, 3999, 5999]) {
      const row = await other.get(id);
      ok(row.body === expected.get(id).body, 'unicode point read');
      row.v = 22;
      ok((await t.get(id)).v === 2, 'detached read');
    }
    const n = log.length;
    for (let id = 0; id < 64; id++) {
      const update = { id, v: 3, body: 'point ' + id };
      await t.put(update);
      expected.set(id, update);
      ok(
        log.length === n + id + 1 && log.at(-1).done && log.at(-1).strict,
        'independent strict put',
      );
    }
    await readAll('overlay from second connection', other);
    await write(range(32, 4240, 4), 'partial first and last pages');
    ok(
      (await other.get(31)).v === 3 && (await other.get(32)).v === 4,
      'point outside update preserved',
    );
    await write(
      [
        { id: 80, v: 1 },
        { id: 81, v: 5 },
        { id: 80, v: 9 },
      ],
      'duplicate keys',
    );
    await write(range(6090, 350, 5).reverse(), 'shuffled keys');
    const permuted = range(0, 4000, 7);
    await write(
      permuted.map((_, i) => permuted[(i * 37 + 99) % 4000]),
      'shuffled whole pages',
    );
    const collision = range(0, 2000, 8);
    collision[1000] = { id: 81, v: 33 };
    await write(collision, 'duplicate with a dense-looking span');
    ok(
      (await t.get(1000)).v === 7 && (await t.get(81)).v === 33,
      'preserve missing slot on duplicate',
    );
    const before = await t.toArray();
    let count = 0;
    store.put = function (...args) {
      if (this.name === 'pages' && ++count === 2)
        throw new DOMException('Injected failure', 'QuotaExceededError');
      return put.apply(this, args);
    };
    await rejects(() => t.bulkPut(range(0, 6000, 9)), 'second page rollback');
    store.put = put;
    ok(count === 2, 'fault reached page 2');
    await readAll('point removal and first page rolled back');
    store.put = function (...args) {
      if (this.name === 'points' && args[0].id === 80) return this.add(...args);
      return put.apply(this, args);
    };
    await rejects(
      () => t.bulkPut([{ id: 8000 }, { id: 80 }]),
      'async conflict abort',
    );
    store.put = put;
    ok(
      (await t.get(8000)) === undefined,
      'failed transaction published no row',
    );
    const late = range(1, 310, 99);
    store.put = function (...args) {
      if (this.name === 'pages') throw Error('edge write');
      return put.apply(this, args);
    };
    await rejects(() => t.bulkPut(late), 'aborted asynchronous edge write');
    store.put = put;
    t.close();
    await rejects(() => t.get(30), 'closed handle');
    t = await open();
    ok(
      JSON.stringify(await t.toArray()) === JSON.stringify(before),
      'recovery after aborted updates',
    );
    const special = range(0, 2000, 4);
    special[100].v = -0;
    special[101].v = NaN;
    special[102].v = Infinity;
    special[103].body = '\ud800';
    special[104].body = '';
    special[105].body = '\udfff';
    await t.bulkPut(special);
    ok(
      Object.is((await t.get(100)).v, -0) &&
        Number.isNaN((await t.get(101)).v) &&
        (await t.get(102)).v === Infinity,
      'special numbers',
    );
    ok(
      (await t.get(103)).body === '\ud800' &&
        (await t.get(104)).body === '' &&
        (await t.get(105)).body === '\udfff',
      'surrogate boundaries',
    );
    const irregular = range(0, 2000, 6);
    const root = { id: 0, date: new Date(42), bytes: new Uint8Array([7]) };
    root.self = root;
    irregular[0] = root;
    irregular[1] = JSON.parse('{"id":1,"__proto__":{"n":7}}');
    await t.bulkPut(irregular);
    const saved = await t.get(0);
    ok(
      saved.self === saved &&
        saved.date.getTime() === 42 &&
        saved.bytes[0] === 7,
      'structured clone fallback',
    );
    ok(Object.hasOwn(await t.get(1), '__proto__'), 'own prototype property');
    await t.clear();
    ok((await other.toArray()).length === 0, 'atomic clear');
    await Promise.all([
      t.bulkPut(range(1, 222, 0)),
      other.bulkPut(range(430, 222, 1)),
    ]);
    ok(
      (await t.toArray()).length === 444,
      'two connections merge partial page writes',
    );
    await t.put({ id: Number.MAX_SAFE_INTEGER, value: 7 });
    ok(
      (await other.get(Number.MAX_SAFE_INTEGER)).value === 7,
      'maximum safe integer',
    );
  } finally {
    store.put = put;
    proto.transaction = original;
    t.close();
    other.close();
  }
  console.log('Paged table checks passed', passed);
  return { passed };
}
