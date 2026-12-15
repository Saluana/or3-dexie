// Optional single-owner table for datasets that fit in memory. Each commit
// persists packed changes in IndexedDB first. The Map is a rebuildable projection.
import { openPageStore, type PageStore } from './paged';
import { Dexie } from './classes/dexie';
import { cmp } from './functions/cmp';
import { hasOwn } from './functions/utils';
import type {
  ResidentTable,
  ResidentTransaction,
  ResidentRecord,
  ResidentSnapshot,
  ResidentOptions,
  AutomaticTable,
} from './public/types/resident';
import type { Table } from './public/types/table';

type JournalPage<T extends ResidentRecord> = {
  seq?: number;
  puts?: T[];
  deletes?: T['id'][];
};

const PAGE = 256;
function checkedList<A, B>(values: readonly A[], fn: (value: A) => B): B[] {
  if (!Array.isArray(values)) throw new TypeError('Expected an array');
  const list = new Array<B>(values.length);
  for (let i = 0; i < list.length; i++) list[i] = fn(values[i]);
  return list;
}
const validKey = (k: unknown) =>
  typeof k === 'string' || (typeof k === 'number' && !Number.isNaN(k));

function checkId<K extends ResidentRecord['id']>(id: K): K {
  if (!validKey(id)) throw new TypeError('Expected a string or numeric id');
  return id;
}

// Flat rows need only a shallow copy. Only the private mirror is known
// to contain data properties. Let structuredClone handle caller input.
function copy<T>(row: T, stored = false): T {
  if (row === undefined) return undefined;
  // Object.assign in the legacy build treats __proto__ as a setter.
  if (hasOwn(row, '__proto__')) return structuredClone(row);
  const out = { ...row };
  for (const field in out) {
    const value = out[field];
    if (value !== null && typeof value === 'object')
      return stored ? copyGraph(row, out) : structuredClone(row);
    if (typeof value === 'symbol' || typeof value === 'function')
      return structuredClone(row);
  }
  return out;
}

// Copy plain data graphs from the mirror, preserving cycles, shared
// children and sparse arrays. Fall back for the entire graph on a built-in
// or very deep value so references across that boundary stay intact.
function copyGraph<T>(row: T, out: T): T {
  const seen = new Map<object, object>();
  seen.set(row as object, out as object);
  function fill(source: any, target: any, depth: number): boolean {
    for (const key of Object.keys(source)) {
      const value = source[key];
      if (key === '__proto__') return false;
      if (value === null || typeof value !== 'object') {
        target[key] = value;
        continue;
      }
      let child = seen.get(value);
      if (!child) {
        if (depth >= 64) return false;
        if (Array.isArray(value)) child = new Array(value.length);
        else if (Object.getPrototypeOf(value) === Object.prototype) child = {};
        else return false;
        seen.set(value, child);
        if (!fill(value, child, depth + 1)) return false;
      }
      target[key] = child;
    }
    return true;
  }
  return fill(row, out, 0) ? out : structuredClone(row);
}
function capture<T extends ResidentRecord>(row: T): T {
  if (row === null || typeof row !== 'object' || Array.isArray(row))
    throw new TypeError('Expected a record with an id');
  // Object spread preserves symbol keys, whereas IndexedDB ignores them.
  // Strip them before a mutable value can escape via a shared snapshot.
  const value = Object.getOwnPropertySymbols(row).length
    ? structuredClone(row)
    : copy(row);
  if (!hasOwn(value, 'id')) throw new TypeError('Expected an own id');
  checkId(value.id);
  return value;
}
function pages<T extends ResidentRecord>(puts: T[], deletes: T['id'][]) {
  const result: JournalPage<T>[] = [];
  for (let i = 0; i < puts.length; i += PAGE)
    result.push({ puts: puts.slice(i, i + PAGE) });
  for (let i = 0; i < deletes.length; i += PAGE)
    result.push({ deletes: deletes.slice(i, i + PAGE) });
  return result;
}
function ordered<K extends ResidentRecord['id']>(rows: Map<K, unknown>) {
  return Array.from(rows.keys()).sort(cmp);
}

// Freeze only private, already cloned rows. Freezing a Date, Map or view
// leaves its contents mutable, so never share these through a snapshot.
// Iterative traversal handles cycles and shared references. Only a fully
// validated root goes into the cache, even if validation failed partway.
function immutable<T extends ResidentRecord>(
  row: T,
  validated: WeakSet<T>
): ResidentSnapshot<T> {
  if (row === undefined) return undefined;
  if (!validated.has(row)) {
    const pending: object[] = [row];
    const visited = new WeakSet<object>();
    while (pending.length) {
      const obj = pending.pop();
      if (visited.has(obj)) continue;
      visited.add(obj);
      const proto = Object.getPrototypeOf(obj);
      if (!Array.isArray(obj) && proto !== Object.prototype && proto !== null)
        throw new TypeError('Snapshots require plain objects and arrays');
      for (const key of Object.keys(obj)) {
        const child = obj[key];
        if (child !== null && typeof child === 'object') pending.push(child);
      }
      Object.freeze(obj);
    }
    validated.add(row);
  }
  return row as ResidentSnapshot<T>;
}

// A matching length alone is insufficient. A duplicate or an omitted key
// must never discard an older value. Compare in insertion order for the
// common case, then check exact membership for permuted inputs.
function replacesAll<T extends ResidentRecord>(
  rows: Map<T['id'], T>,
  puts: T[]
): boolean {
  if (puts.length !== rows.size || puts.length < PAGE) return false;
  const keys = rows.keys();
  for (const row of puts) {
    if (keys.next().value !== row.id) {
      const ids = new Set(puts.map((item) => item.id));
      if (ids.size !== rows.size) return false;
      for (const item of puts) if (!rows.has(item.id)) return false;
      return true;
    }
  }
  return true;
}

// The private journal has no hooks, observers, or joined transactions.
// Queue every page in one native transaction. Success is reported only
// after IDBTransaction.complete, even when the last add has succeeded.
function persist<T extends ResidentRecord>(
  db: IDBDatabase,
  reset: boolean,
  entries: JournalPage<T>[]
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('journal', 'readwrite', { durability: 'strict' });
    let error: unknown;
    tx.oncomplete = () => resolve();
    tx.onerror = (event) => {
      // Even if an external error listener cancels the default action, a
      // failed page must never leave the rest of the journal committed.
      if (error) return;
      error = (event.target as IDBRequest).error;
      if (error && (error as DOMException).name !== 'AbortError') tx.abort();
    };
    tx.onabort = () =>
      reject(
        error || tx.error || new DOMException('Journal aborted', 'AbortError')
      );
    try {
      const store = tx.objectStore('journal');
      if (reset) store.clear();
      for (const entry of entries) store.add(entry);
    } catch (e) {
      // A synchronous clone or quota failure can leave queued requests
      // alive. Abort them before the next operation may use the mirror.
      error = e;
      tx.abort();
    }
  });
}

// The callback receives only transaction-local methods. Staged entries shadow
// committed values. Nothing becomes visible outside until the commit resolves.
function stage<T extends ResidentRecord>(base: Map<T['id'], T>) {
  let active = true,
    cleared = false;
  const changes = new Map<T['id'], T | undefined>();
  function check() {
    if (!active) throw new Error('Transaction ended');
  }
  function lookup(id: T['id']) {
    check();
    checkId(id);
    return changes.has(id)
      ? changes.get(id)
      : cleared
        ? undefined
        : base.get(id);
  }
  const tx: ResidentTransaction<T> = {
    async get(id) {
      return copy(lookup(id), true);
    },
    async bulkGet(ids) {
      return checkedList(ids, (id) => copy(lookup(id), true));
    },
    async put(record) {
      check();
      const value = capture(record);
      check();
      changes.set(value.id, value);
      return value.id;
    },
    async bulkPut(records) {
      check();
      const values = checkedList(records, capture);
      check();
      for (const value of values) changes.set(value.id, value);
      return values[values.length - 1]?.id;
    },
    async delete(id) {
      check();
      changes.set(checkId(id), undefined);
    },
    async bulkDelete(ids) {
      check();
      const keys = checkedList(ids, checkId);
      check();
      for (const id of keys) changes.set(id, undefined);
    },
    async clear() {
      check();
      cleared = true;
      changes.clear();
    },
    async toArray() {
      check();
      const all = cleared ? new Map<T['id'], T>() : new Map(base);
      changes.forEach((row, id) => {
        if (row === undefined) all.delete(id);
        else all.set(id, row);
      });
      return ordered(all).map((id) => copy(all.get(id), true));
    },
  };
  return {
    tx,
    finish() {
      active = false;
      const puts: T[] = [],
        deletes: T['id'][] = [];
      changes.forEach((row, id) => {
        if (row === undefined) deletes.push(id);
        else puts.push(row);
      });
      return { puts, deletes, cleared };
    },
    abort() {
      active = false;
    },
  };
}

// A Web Lock covers replay, every transaction, and shutdown. Refuse another
// owner rather than allowing two divergent mirrors or serving stale data.
export async function openResident<
  T extends ResidentRecord = ResidentRecord & Record<string, unknown>,
>(name: string, options: ResidentOptions = {}): Promise<ResidentTable<T>> {
  return openManaged<T>(name, options, false);
}

export async function openTable<
  T extends ResidentRecord = ResidentRecord & Record<string, unknown>,
>(name: string, options: ResidentOptions = {}): Promise<AutomaticTable<T>> {
  // Journal diagnostics only apply to the legacy resident storage format.
  const { stats, checkpoint, ...table } = await openManaged<T>(
    name,
    options,
    true
  );
  return Object.freeze(table);
}

async function openManaged<T extends ResidentRecord>(
  name: string,
  { groupCommit = 'writes' }: ResidentOptions,
  automatic: boolean
): Promise<ResidentTable<T>> {
  if (typeof name !== 'string' || !name)
    throw new TypeError('Expected a table name');
  if (!globalThis.navigator?.locks) throw new Error('Web Locks required');
  // A Web Lock name is a USVString. Reject unpaired surrogates before coercion.
  if (
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      name
    )
  )
    throw new TypeError('Invalid Unicode in table name');
  const physical = (automatic ? 'dexie-auto-v1:' : 'dexie-resident-v1:') + name;
  let release: () => void, acquired: () => void;
  const ready = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lifetime = navigator.locks.request(
    physical,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) throw new Error('Table already open');
      acquired();
      await hold;
    }
  );
  await Promise.race([ready, lifetime]);

  let db: import('./public/types/dexie').Dexie;
  let journal: Table<JournalPage<T>, number>;
  try {
    if (!automatic)
      db = new Dexie(physical, {
        autoOpen: false,
        chromeTransactionDurability: 'strict',
        addons: [],
      });
  } catch (e) {
    release();
    await lifetime;
    throw e;
  }
  let storage: PageStore<T>;
  let loaded = !automatic;
  const rows = new Map<T['id'], T>();
  // Only point reads and writes touch the cold projection. A scan or
  // transaction fills it once, while the same Web Lock is still held.
  async function hydrate() {
    const records = await storage.toArray();
    if (failed) throw new Error('Table invalidated');
    // The Web Lock guarantees these cached objects are still current.
    // Retain their identities for callers already holding snapshots.
    for (const row of records) if (!rows.has(row.id)) rows.set(row.id, row);
    sorted = undefined;
    orderedRows = undefined;
    loaded = true;
  }
  function point<R>(id: T['id'], read: (row: T) => R): R | Promise<R> {
    checkId(id);
    if (loaded || rows.has(id)) return read(rows.get(id));
    return storage.get(id).then((row) => {
      if (failed) throw new Error('Table invalidated');
      if (row !== undefined) rows.set(id, row);
      return read(row);
    });
  }
  const validated = new WeakSet<T>();
  let snapshot: readonly ResidentSnapshot<T>[];
  let orderedRows: T[];
  function inKeyOrder() {
    if (!orderedRows) {
      sorted ??= ordered(rows);
      orderedRows = sorted.map((id) => rows.get(id));
    }
    return orderedRows;
  }
  let sorted: T['id'][],
    closing = false,
    failed = false,
    tail = Promise.resolve(),
    shutdown: Promise<void>;
  let logged = 0,
    pageCount = 0,
    checkpoints = 0;
  function invalidate() {
    if (failed) return;
    failed = true;
    db?.close();
    storage?.close();
    release();
  }
  try {
    if (automatic) {
      storage = await openPageStore<T>(physical, invalidate);
      loaded = storage.fresh;
    } else {
      db.version(1).stores({ journal: '++seq' });
      db.on('versionchange', invalidate);
      db.on('close', invalidate);
      await db.open();
      journal = db.table<JournalPage<T>, number>('journal');
      // Fetch at most 32 journal pages per request. The Web Lock excludes
      // writers through this API between the short read transactions.
      let last = 0;
      for (;;) {
        const pages = await journal
          .where('seq')
          .above(last)
          .limit(32)
          .toArray();
        for (const page of pages) {
          if (page.puts) {
            for (const row of page.puts) rows.set(checkId(row.id), row);
            logged += page.puts.length;
          } else {
            for (const key of page.deletes) rows.delete(checkId(key));
            logged += page.deletes.length;
          }
          last = page.seq;
          pageCount++;
        }
        if (pages.length < 32) break;
      }
    }
  } catch (e) {
    invalidate();
    await lifetime;
    throw e;
  }

  type Batch = { puts: T[]; deletes: T['id'][]; done?: Promise<void> };
  let pending: Batch;
  function schedule<R>(
    op: () => R | PromiseLike<R>,
    needsAll = false
  ): Promise<R> {
    // Any independently scheduled operation is a barrier for pending writes.
    pending = undefined;
    if (closing || failed) return Promise.reject(new Error('Table closed'));
    const run = tail.then(() => {
      if (failed) throw new Error('Table invalidated');
      if (needsAll && !loaded) return hydrate().then(op);
      return op();
    });
    tail = run.then(
      () => {},
      () => {}
    );
    return run;
  }
  async function commit(
    puts: T[],
    deletes: T['id'][] = [],
    clear = false,
    force = false
  ) {
    if (!clear && !force && !puts.length && !deletes.length) return;
    const count = puts.length + deletes.length;
    if (storage) {
      await storage.apply(puts, deletes, clear);
      if (clear) loaded = true;
    } else {
      const replacement = !clear && !deletes.length && replacesAll(rows, puts);
      const checkpoint =
        !clear &&
        (replacement ||
          force ||
          pageCount - Math.ceil(rows.size / PAGE) >= 1024 ||
          (logged + count > Math.max(8192, 4 * rows.size) && logged > 0));
      let entries: JournalPage<T>[];
      if (checkpoint && !replacement) {
        const next = new Map(rows);
        for (const row of puts) next.set(row.id, row);
        for (const id of deletes) next.delete(id);
        entries = pages(Array.from(next.values()), []);
      } else {
        entries = pages(puts, deletes);
      }
      await persist(db.backendDB(), clear || checkpoint, entries);
      if (checkpoint) ++checkpoints;
      logged = checkpoint
        ? entries.reduce((n, p) => n + (p.puts?.length || 0), 0)
        : clear
          ? count
          : logged + count;
      pageCount = (clear || checkpoint ? 0 : pageCount) + entries.length;
    }
    if (clear || count) {
      snapshot = undefined;
      orderedRows = undefined;
    }
    // Any unexpected projection failure after commit forces replay on reopen.
    try {
      if (clear) {
        rows.clear();
        sorted = undefined;
      }
      for (const row of puts) {
        if (sorted && !rows.has(row.id)) sorted = undefined;
        rows.set(row.id, row);
      }
      for (const id of deletes) rows.delete(id);
      if (deletes.length) sorted = undefined;
      // A complete strictly ordered batch is already the sorted view.
      // The batch array is private and detached from the caller.
      if (
        !deletes.length &&
        puts.length >= PAGE &&
        puts.length === rows.size &&
        puts.every((row, i) => !i || cmp(puts[i - 1].id, row.id) < 0)
      ) {
        orderedRows = puts;
      }
    } catch (e) {
      invalidate();
      throw e;
    }
  }
  // Keep an entire bulk call in one commit, including calls that exceed
  // the group cap. Never combine puts with deletes or cross a read barrier.
  function enqueue(puts: T[], deletes: T['id'][]): Promise<void> {
    if (closing || failed) return Promise.reject(new Error('Table closed'));
    const size = puts.length + deletes.length;
    if (!size || size >= 4096) return schedule(() => commit(puts, deletes));
    if (
      !pending ||
      !!pending.puts.length !== !!puts.length ||
      pending.puts.length + pending.deletes.length + size > 4096
    ) {
      const batch: Batch = { puts, deletes };
      batch.done = schedule(() => {
        if (pending === batch) pending = undefined;
        return commit(batch.puts, batch.deletes);
      });
      pending = batch;
    } else {
      for (const row of puts) pending.puts.push(row);
      for (const id of deletes) pending.deletes.push(id);
    }
    return pending.done;
  }
  return Object.freeze<ResidentTable<T>>({
    get(id) {
      return schedule(() => point(id, (row) => copy(row, true)));
    },
    bulkGet(ids) {
      const keys = checkedList(ids, checkId);
      return schedule(() => {
        // Small cold reads should not materialize an entire table. A
        // larger batch uses the scan path and warms the complete mirror.
        if (!loaded) {
          const missing = Array.from(
            new Set(keys.filter((id) => !rows.has(id)))
          );
          if (missing.length)
            return storage.readKeys(missing).then((records) => {
              if (failed) throw new Error('Table invalidated');
              for (const row of records)
                if (row !== undefined) rows.set(row.id, row);
              return keys.map((id) => copy(rows.get(id), true));
            });
        }
        const result = new Array<T>(keys.length);
        // Reuse a matching prefix without a Map lookup. Check every key
        // before using its slot, including duplicates and mixed key types.
        let i = 0;
        if (orderedRows) {
          const end = Math.min(keys.length, orderedRows.length);
          while (i < end && keys[i] === orderedRows[i].id) {
            result[i] = copy(orderedRows[i], true);
            ++i;
          }
        }
        for (; i < keys.length; ++i) result[i] = copy(rows.get(keys[i]), true);
        return result;
      }, keys.length >= 128);
    },
    toArray() {
      return schedule(() => {
        return inKeyOrder().map((row) => copy(row, true));
      }, true);
    },
    getSnapshot(id) {
      return schedule(() => point(id, (row) => immutable(row, validated)));
    },
    snapshot() {
      return schedule(() => {
        if (!snapshot) {
          const records = inKeyOrder();
          for (const row of records) immutable(row, validated);
          snapshot = Object.freeze(records) as readonly ResidentSnapshot<T>[];
        }
        return snapshot;
      }, true);
    },
    each(visitor) {
      return schedule(() => {
        for (const row of inKeyOrder()) visitor(copy(row, true));
      }, true);
    },
    async put(record) {
      const value = capture(record);
      if (groupCommit) await enqueue([value], []);
      else await schedule(() => commit([value]));
      return value.id;
    },
    async bulkPut(records) {
      const values = checkedList(records, capture);
      // The pending group may grow after this call returns its promise.
      const last = values[values.length - 1]?.id;
      if (groupCommit === 'writes') await enqueue(values, []);
      else await schedule(() => commit(values));
      return last;
    },
    async delete(id) {
      checkId(id);
      if (groupCommit === 'writes') await enqueue([], [id]);
      else await schedule(() => commit([], [id]));
    },
    async bulkDelete(ids) {
      const keys = checkedList(ids, checkId);
      if (groupCommit === 'writes') await enqueue([], keys);
      else await schedule(() => commit([], keys));
    },
    clear() {
      return schedule(() => commit([], [], true));
    },
    checkpoint() {
      return schedule(() => commit([], [], false, true));
    },
    stats() {
      return schedule(() => ({
        size: rows.size,
        logged,
        pageCount,
        checkpoints,
      }));
    },
    transaction<R>(
      callback: (tx: ResidentTransaction<T>) => R | PromiseLike<R>
    ) {
      return schedule(async () => {
        const session = stage(rows);
        try {
          const result = await callback(session.tx);
          const { puts, deletes, cleared } = session.finish();
          await commit(puts, deletes, cleared);
          return result;
        } finally {
          session.abort();
        }
      }, true);
    },
    close() {
      if (!shutdown) {
        closing = true;
        shutdown = tail.then(async () => {
          invalidate();
          rows.clear();
          sorted = undefined;
          snapshot = undefined;
          orderedRows = undefined;
          await lifetime;
        });
      }
      return shutdown;
    },
  });
}
