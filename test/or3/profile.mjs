export default async function (Stock, Fast) {
  const counts = {};
  let current = null;
  for (const method of [
    'get',
    'getAllKeys',
    'count',
    'put',
    'delete',
    'getAll',
    'clear',
  ]) {
    const old = IDBObjectStore.prototype[method];
    IDBObjectStore.prototype[method] = function (...args) {
      const name =
        method === 'delete' && args[0] instanceof IDBKeyRange
          ? 'deleteRange'
          : method;
      if (current) current[name] = (current[name] || 0) + 1;
      return old.apply(this, args);
    };
  }
  const transaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args) {
    const tx = transaction.apply(this, args);
    if (current && tx.mode === 'readwrite') {
      const c = current;
      c.transactions = (c.transactions || 0) + 1;
      tx.addEventListener('complete', () => {
        c.complete = (c.complete || 0) + 1;
      });
    }
    return tx;
  };
  for (const D of [Stock, Fast]) {
    const version = D === Stock ? 'stock' : 'fast';
    const db = new D('profile-' + version);
    db.version(1).stores({ t: 'id,g,[g+id]' });
    const rows = Array.from({ length: 1000 }, (_, id) => ({
      id,
      g: id % 10,
      body: 'body',
    }));
    const keys = rows.map((r) => r.id);
    await db.t.bulkAdd(rows);
    for (const [label, fn] of Object.entries({
      pointUpdate: () => db.t.update(1, { g: 9 }),
      put: () => db.t.put({ id: 1, g: 10 }),
      bulkPut: () => db.t.bulkPut(rows),
      bulkDelete: () => db.t.bulkDelete(keys),
    })) {
      current = counts[version + '.' + label] = {};
      await fn();
      if (current.transactions !== 1 || current.complete !== 1)
        throw Error('commit completion ' + version + label);
      current = null;
    }
    await db.delete();
  }
  console.log(JSON.stringify(counts));
  return { counts };
}
