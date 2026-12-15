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
    const t = db.messages;
    const order = () => t.orderBy('[thread_id+index+order_key+id]').toArray();
    equal(await order(), rows, 'first full index query');
    requests.length = 0;
    equal(await order(), rows, 'fresh index page values');
    equal(
      requests.filter((x) => x === 'getAll').length,
      4,
      'secondary page count',
    );
    equal(
      await t.orderBy('id').limit(256).toArray(),
      rows,
      'primary key pages',
    );
    const revised = expected.map((r, i) => ({
      ...r,
      index: i,
      data: { text: 'revision ' + i },
    }));
    const changes = [];
    const complete = [];
    function onUpdate(diff, key, old) {
      changes.push([key, old.data.text, diff['data.text']]);
      this.onsuccess = (value) => complete.push(value.id);
      return { viaHook: true };
    }
    t.hook('updating', onUpdate);
    try {
      requests.length = 0;
      equal(
        await t.bulkPut(revised, { allKeys: true }),
        keys,
        'allKeys follows input',
      );
      equal(
        requests,
        ['getAllKeys', ...Array(8).fill('getAll')],
        'hook prefetch',
      );
      equal(
        changes,
        expected.map((r, i) => [r.id, r.data.text, revised[i].data.text]),
        'hook old rows and diffs',
      );
      equal(complete, keys, 'hook success callbacks');
      equal(
        await order(),
        revised.map((r) => ({ ...r, viaHook: true })),
        'updated index order despite constant count',
      );
      const abort = await db
        .transaction('rw', t, async () => {
          requests.length = 0;
          await t.bulkPut(rows);
          equal(
            requests,
            Array(256).fill('get'),
            'explicit transaction uses synchronous point requests',
          );
          throw Error('rollback');
        })
        .catch((e) => e.message);
      equal(abort, 'rollback', 'explicit rollback after hooks');
      equal(
        (await order()).map((r) => r.id),
        keys,
        'rollback preserves order',
      );
    } finally {
      t.hook.updating.unsubscribe(onUpdate);
    }
    // Insert a non-matching row between two matching primary keys, with
    // the same number of matching index entries as the previous query.
    await t.put({ id: id(12) + 'a', thread_id: 'other' });
    equal(
      (await order()).map((r) => r.id),
      keys,
      'sparse index fallback',
    );
    const filtered = t
      .where('thread_id')
      .anyOf(['t', 'other', 't'])
      .and((r) => r.index % 2 === 0)
      .filter((r) => r.index < 32);
    const wanted = revised
      .filter((r) => r.index % 2 === 0 && r.index < 32)
      .map((r) => r.id)
      .sort();
    equal(
      (await filtered.toArray()).map((r) => r.id),
      wanted,
      'ordered predicates',
    );
    equal(
      (await filtered.reverse().toArray()).map((r) => r.id),
      wanted.slice().reverse(),
      'reverse predicates',
    );
    // The page ends halfway through duplicate index keys. Predicate
    // invocations matter, including the cursor continuation after a miss.
    for (const reverse of [false, true]) {
      const visited = [];
      const group = t.where('thread_id').equals('t');
      const order = reverse ? rows.slice().reverse() : rows;
      const page = await (reverse ? group.reverse() : group)
        .filter((row) => {
          visited.push(row.id);
          return visited.length % 2 === 0;
        })
        .limit(51)
        .toArray();
      equal(
        visited,
        order.slice(0, 102).map((r) => r.id),
        'exact predicate visits',
      );
      equal(
        page.map((r) => r.id),
        visited.filter((_, i) => i % 2 === 1),
        'resume within duplicate index key',
      );
    }
    const exhausted = await t
      .where('thread_id')
      .equals('t')
      .filter(() => false)
      .limit(256)
      .toArray();
    equal(exhausted, [], 'advance past last index row');
    const failure = await t
      .where('thread_id')
      .equals('t')
      .filter(() => {
        throw Error('predicate failed');
      })
      .toArray()
      .catch((e) => e.message);
    equal(failure, 'predicate failed', 'filter rejection');
    let calls = 0;
    equal(
      (
        await t
          .filter((r) => {
            calls++;
            return r.id === id(200);
          })
          .first()
      ).id,
      id(200),
      'late first match',
    );
    equal(calls, 202, 'first stops at the match');
    await t.delete(id(12) + 'a');
    await t.bulkPut(rows);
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
