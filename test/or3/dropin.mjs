// Same caller, same database, alternating packages. No lab entry points.
export default async function dropin(Stock, Fork) {
  let passed = 0;
  const equal = (a, b, what) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw Error(what + ': ' + JSON.stringify([a, b]).slice(0, 400));
    ++passed;
  };
  const names = (value) => Object.getOwnPropertyNames(value).sort();
  equal(
    names(await import('/stock.mjs')),
    names(await import('/fork.mjs')),
    'ES module exports',
  );
  equal(names(Stock), names(Fork), 'constructor properties');
  const schema = {
    messages: 'id,thread_id,[thread_id+index+order_key+id]',
    outbox: '++seq,&op',
  };
  const id = (i) => 'message-' + String(i).padStart(5, '0');
  const rows = Array.from({ length: 256 }, (_, i) => ({
    id: id(i),
    thread_id: 't',
    index: i,
    order_key: 'a',
    data: { text: 'body ' + i },
  }));
  const keys = rows.map((_, i) => id((i * 97) % 256));
  const open = async (D, v = 1) => {
    const db = new D('dropin');
    db.version(1).stores(schema);
    if (v === 2)
      db.version(2)
        .stores({ messages: schema.messages + ',data.text' })
        .upgrade((tx) =>
          tx.table('messages').toCollection().modify({ updated: true }),
        );
    await db.open();
    return db;
  };
  let db = await open(Stock);
  const protos = (db) =>
    [db, db.messages, db.messages.toCollection(), db.messages.where('id')].map(
      (x) => names(Object.getPrototypeOf(x)),
    );
  const api = protos(db);
  await db.messages.bulkPut(rows);
  const expected = await db.messages.bulkGet(keys);
  db.close();
  db = await open(Fork);
  equal(protos(db), api, 'prototype methods');
  const proto = IDBObjectStore.prototype;
  const requests = [];
  const originals = {};
  for (const method of ['get', 'getAllKeys', 'getAll']) {
    originals[method] = proto[method];
    proto[method] = function (...args) {
      requests.push(method);
      return originals[method].apply(this, args);
    };
  }
  try {
    equal(await db.messages.bulkGet(keys), expected, 'shuffled string IDs');
    equal(
      requests,
      ['getAllKeys', ...Array(8).fill('getAll')],
      'disjoint string pages',
    );
    requests.length = 0;
    const interval = rows.slice(0, 32);
    equal(
      await db.messages.bulkGet(interval.map((r) => r.id)),
      interval,
      'one full page',
    );
    equal(requests, ['getAllKeys', 'getAll'], 'bounded native read');
    const tail = rows.slice(0, 65).reverse();
    equal(
      await db.messages.bulkGet(tail.map((r) => r.id)),
      tail,
      'one record on last page',
    );
    const missing = [...keys, id(999)];
    equal(
      (await db.messages.bulkGet(missing)).at(-1),
      undefined,
      'missing row',
    );
    const duplicate = await db.messages.bulkGet([...keys, keys[0]]);
    duplicate[0].data.text = 'edit';
    equal(duplicate.at(-1).data.text, 'body 0', 'independent result objects');
    const sparse = keys.filter((_, i) => i % 2);
    const read = db.messages.bulkGet(sparse);
    sparse.fill('overwritten');
    equal(
      await read,
      expected.filter((_, i) => i % 2),
      'interleaved rows and caller mutation',
    );
  } finally {
    Object.assign(proto, originals);
  }
  // A raw write between two Dexie calls must stay between them.
  const native = db.backendDB();
  const first = db.messages.get(id(0));
  native
    .transaction('messages', 'readwrite')
    .objectStore('messages')
    .put({ ...rows[0], revision: 1 });
  const last = db.messages.get(id(0));
  equal(
    (await Promise.all([first, last])).map((x) => x.revision),
    [undefined, 1],
    'raw writer ordering',
  );
  // Abort only the second independent write, after its request succeeds.
  const put = proto.put;
  let writes = 0;
  try {
    proto.put = function (...args) {
      const req = put.apply(this, args);
      if (++writes === 2)
        req.addEventListener('success', () => req.transaction.abort());
      return req;
    };
    const result = await Promise.allSettled([
      db.messages.put({ id: 'kept' }),
      db.messages.put({ id: 'lost' }),
    ]);
    equal(
      result.map((r) => r.status),
      ['fulfilled', 'rejected'],
      'independent commit failures',
    );
  } finally {
    proto.put = put;
  }
  equal(
    await db.messages.bulkGet(['kept', 'lost']),
    [{ id: 'kept' }, undefined],
    'only failed write rolls back',
  );
  const save = (op) =>
    db.transaction('rw', db.messages, db.outbox, async () => {
      await db.messages.put({ id: op });
      await db.outbox.add({ op: 'unique' });
    });
  await save('first');
  const error = await save('conflict').catch((err) => err.name);
  equal(error, 'ConstraintError', 'unique outbox conflict');
  equal(
    await db.messages.get('conflict'),
    undefined,
    'message and outbox are atomic',
  );
  db.close();
  db = await open(Fork, 2);
  equal(
    (await db.messages.where('data.text').equals('body 4').first()).updated,
    true,
    'upgrade and nested index',
  );
  db.close();
  db = await open(Stock, 2);
  equal(
    await db.outbox.toArray(),
    [{ op: 'unique', seq: 1 }],
    'stock reopen after fork upgrade',
  );
  equal(
    (
      await db.messages
        .orderBy('[thread_id+index+order_key+id]')
        .reverse()
        .limit(2)
        .toArray()
    ).map((x) => x.id),
    [id(255), id(254)],
    'compound ordering',
  );
  await db.delete();
  console.log('Drop-in checks passed', passed);
  return { passed };
}
