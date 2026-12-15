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
  // Exercise the same standalone bulkPut with history hooks as OR3 Chat.
  {
    const t = db.messages;
    const originalPut = proto.put;
    // OR3 resolves legacy and physical store names via the transaction.
    const table = db.Transaction.prototype.table;
    const originalTable = Object.getOwnPropertyDescriptor(
      db.Transaction.prototype,
      'table',
    );
    db.Transaction.prototype.table = function (name) {
      return table.call(
        this,
        this.idbtrans.objectStoreNames.contains(name) ? name : 'messages',
      );
    };
    let writes = 0;
    let hook;
    const calls = [];
    const after = [];
    function updating(diff, key, old, tx) {
      calls.push(key);
      this.onsuccess = (row) => after.push(row.id);
      return hook?.(diff, key, old, tx);
    }
    t.hook('updating', updating);
    proto.put = function (...args) {
      writes++;
      return originalPut.apply(this, args);
    };
    try {
      const again = await t.bulkGet(keys);
      equal(await t.bulkPut(again, { allKeys: true }), keys, 'unchanged keys');
      equal(
        [writes, calls, after],
        [0, keys, keys],
        'unchanged hook and success order',
      );
      equal(await t.bulkPut(again), keys.at(-1), 'unchanged last key');
      equal(writes, 0, 'no redundant native writes');
      hook = (_, key, old, tx) => {
        if (key === keys[0]) tx.idbtrans.objectStore('messages').delete(key);
      };
      await t.bulkPut(again);
      equal(writes, keys.length, 'native transaction access falls back');
      equal(await t.get(keys[0]), again[0], 'write follows raw hook delete');
      // A caller-controlled length getter can observe the implicit
      // transaction before key extraction. If it does, preimages are unsafe.
      let captured;
      const observed = new Proxy(again, {
        get(target, key, receiver) {
          if (key === 'length' && Fork.currentTransaction)
            captured ??= Fork.currentTransaction.idbtrans;
          return Reflect.get(target, key, receiver);
        },
      });
      hook = (_, key) => {
        if (key === keys[0]) captured.objectStore('messages').delete(key);
      };
      await t.bulkPut(observed);
      equal(await t.get(keys[0]), again[0], 'native handle captured by input');
      // Updating hooks may enqueue another Dexie write in the same tx.
      hook = (_, key, old, tx) => {
        if (key === keys[1]) tx.table('messages').delete(key);
      };
      await t.bulkPut(again);
      equal(
        await t.get(keys[1]),
        again[1],
        'outer put follows nested Dexie delete',
      );
      hook = undefined;
      const accessors = structuredClone(again);
      let reads = 0;
      Object.defineProperty(accessors[2].data, 'text', {
        get() {
          ++reads;
          return again[2].data.text;
        },
        enumerable: true,
      });
      writes = 0;
      await t.bulkPut(accessors);
      equal(
        [writes, reads],
        [again.length, 2],
        'native write invokes accessor after hook diff',
      );
      // Structured clone must still reject a Proxy with data properties.
      const invalid = structuredClone(again);
      invalid[0] = new Proxy(invalid[0], {});
      equal(
        await t.bulkPut(invalid).catch((e) => e.name),
        'DataCloneError',
        'reject non-cloneable input',
      );
      const abort = proto.count;
      let fence = false;
      try {
        proto.count = function (...args) {
          const request = abort.apply(this, args);
          if (this.name === 'messages')
            request.addEventListener('success', () => {
              fence = true;
              request.transaction.abort();
            });
          return request;
        };
        const status = await Promise.allSettled([t.bulkPut(again)]);
        equal(
          [fence, status[0].status],
          [true, 'rejected'],
          'reject on commit abort after request success',
        );
      } finally {
        proto.count = abort;
      }
      hook = (_, key) =>
        key === keys[3] ? { 'data.text': 'changed by hook' } : undefined;
      await t.bulkPut(again);
      equal(
        (await t.get(keys[3])).data.text,
        'changed by hook',
        'hook patch persisted',
      );
      hook = undefined;
      const original = await t.bulkGet(keys);
      const edited = structuredClone(original);
      hook = (_, key, old) => {
        if (key === keys[1]) old.data.text = edited[1].data.text = 'late edit';
      };
      await t.bulkPut(edited);
      equal(
        (await t.get(keys[1])).data.text,
        'late edit',
        'edits to old and new objects',
      );
      hook = undefined;
      const reordered = structuredClone(edited);
      const { id: firstId, ...rest } = reordered[0];
      reordered[0] = { ...rest, id: firstId };
      await t.bulkPut(reordered);
      equal(
        Object.keys(await t.get(firstId)),
        Object.keys(reordered[0]),
        'preserve property order',
      );
      const signed = structuredClone(reordered);
      signed[0].index = -0;
      await t.bulkPut(signed);
      equal(
        Object.is((await t.get(firstId)).index, -0),
        true,
        'persist signed zero',
      );
      const aliased = structuredClone(signed);
      aliased[0].one = { n: 3 };
      aliased[0].two = { n: 3 };
      await t.bulkPut(aliased);
      aliased[0].two = aliased[0].one;
      await t.bulkPut(aliased);
      const saved = await t.get(firstId);
      equal(saved.one === saved.two, true, 'persist shared references');
      const dupes = [...aliased, aliased[0]];
      writes = 0;
      await t.bulkPut(dupes);
      equal(writes, dupes.length, 'duplicates use native writes');
      await t.bulkPut(rows);
      writes = 0;
      await db.transaction('rw', t, () => t.bulkPut(rows));
      equal(writes, rows.length, 'explicit scope retains native puts');
      hook = (_, key) => {
        if (key === id(17)) throw Error('stop');
      };
      equal(
        await t.bulkPut(rows).catch((e) => e.message),
        'stop',
        'throwing hook rejects unchanged writes',
      );
    } finally {
      t.hook.updating.unsubscribe(updating);
      proto.put = originalPut;
      if (originalTable)
        Object.defineProperty(db.Transaction.prototype, 'table', originalTable);
      else delete db.Transaction.prototype.table;
    }
  }
  const large = new Fork('dropin-large');
  large.version(1).stores(schema);
  try {
    const many = Array.from({ length: 1057 }, (_, i) => ({
      ...rows[0],
      id: id(i),
      index: 1056 - i,
    }));
    await large.messages.bulkAdd(many);
    const byIndex = () =>
      large.messages.orderBy('[thread_id+index+order_key+id]').toArray();
    const ordered = [...many].reverse();
    equal(await byIndex(), ordered, 'larger index initial read');
    const original = proto.getAll;
    let pending = 0,
      peak = 0;
    try {
      proto.getAll = function (...args) {
        const req = original.apply(this, args);
        ++pending;
        peak = Math.max(peak, pending);
        req.addEventListener('success', () => --pending);
        return req;
      };
      equal(await byIndex(), ordered, 'large secondary pages keep index order');
      equal(
        await large.messages.bulkGet(ordered.map((r) => r.id)),
        ordered,
        'large bulkGet pages keep input order',
      );
      equal([peak, pending], [16, 0], 'bounded readonly requests');
    } finally {
      proto.getAll = original;
    }
    let intercepted = 0;
    large.close();
    large.use({
      stack: 'dbcore',
      name: 'test-observer',
      create(down) {
        return {
          ...down,
          table(name) {
            const table = down.table(name);
            return {
              ...table,
              mutate(req) {
                ++intercepted;
                return table.mutate(req);
              },
            };
          },
        };
      },
    });
    await large.open();
    large.messages.hook('updating', function () {});
    let writes = 0;
    const put = proto.put;
    try {
      proto.put = function (...args) {
        ++writes;
        return put.apply(this, args);
      };
      await large.messages.bulkPut(many);
      equal(
        [intercepted, writes],
        [1, many.length],
        'custom middleware retains physical writes',
      );
    } finally {
      proto.put = put;
    }
  } finally {
    await large.delete();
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
