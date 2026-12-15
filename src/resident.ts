// Optional single-owner table for datasets that fit in memory. Each commit
// persists packed changes in Dexie first. The Map is a rebuildable projection.
import { Dexie } from './classes/dexie';
import { cmp } from './functions/cmp';
import { hasOwn } from './functions/utils';
import type {
  ResidentTable,
  ResidentTransaction,
  ResidentRecord,
  ResidentOptions,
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

// Internal records are plain data, never exposed to the caller. Copy the
// common flat records directly. Clone a nested value graph as a whole.
function copy<T>(row: T): T {
  if (row === undefined) return undefined;
  const out = { ...row };
  for (const field in out) {
    const value = out[field];
    if (
      (value !== null && typeof value === 'object') ||
      typeof value === 'symbol' ||
      typeof value === 'function'
    ) {
      return structuredClone(row);
    }
  }
  return out;
}
function capture<T extends ResidentRecord>(row: T): T {
  if (row === null || typeof row !== 'object' || Array.isArray(row))
    throw new TypeError('Expected a record with an id');
  const value = copy(row);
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
      return copy(lookup(id));
    },
    async bulkGet(ids) {
      return checkedList(ids, (id) => copy(lookup(id)));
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
      return ordered(all).map((id) => copy(all.get(id)));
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
>(
  name: string,
  { groupCommit = false }: ResidentOptions = {}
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
  const physical = 'dexie-resident-v1:' + name;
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
  const rows = new Map<T['id'], T>();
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
    db.close();
    release();
  }
  try {
    db.version(1).stores({ journal: '++seq' });
    db.on('versionchange', invalidate);
    db.on('close', invalidate);
    await db.open();
    journal = db.table<JournalPage<T>, number>('journal');
    // Fetch at most 32 journal pages per request. The Web Lock excludes
    // writers through this API between the short read transactions.
    let last = 0;
    for (;;) {
      const pages = await journal.where('seq').above(last).limit(32).toArray();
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
  } catch (e) {
    invalidate();
    await lifetime;
    throw e;
  }

  type Batch = { rows: T[]; done?: Promise<void> };
  let pending: Batch;
  function schedule<R>(op: () => R | PromiseLike<R>): Promise<R> {
    // Reads and different operations are ordering barriers for grouped puts.
    pending = undefined;
    if (closing || failed) return Promise.reject(new Error('Table closed'));
    const run = tail.then(() => {
      if (failed) throw new Error('Table invalidated');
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
    const checkpoint =
      !clear &&
      (force ||
        pageCount - Math.ceil(rows.size / PAGE) >= 1024 ||
        (logged + count > Math.max(8192, 4 * rows.size) && logged > 0));
    let entries: JournalPage<T>[];
    if (checkpoint) {
      const next = new Map(rows);
      for (const row of puts) next.set(row.id, row);
      for (const id of deletes) next.delete(id);
      entries = pages(Array.from(next.values()), []);
    } else {
      entries = pages(puts, deletes);
    }
    // Let bulk errors escape an explicit transaction so even a failure
    // on a later page rolls back all earlier requests. Never join a caller's
    // transaction: the projection advances only after a full commit.
    await db.transaction('rw!', journal, async () => {
      if (clear || checkpoint) await journal.clear();
      if (entries.length) await journal.bulkAdd(entries);
    });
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
      if (checkpoint) ++checkpoints;
      logged = checkpoint ? rows.size : clear ? count : logged + count;
      pageCount = (clear || checkpoint ? 0 : pageCount) + entries.length;
    } catch (e) {
      invalidate();
      throw e;
    }
  }
  return Object.freeze<ResidentTable<T>>({
    get(id) {
      return schedule(() => copy(rows.get(checkId(id))));
    },
    bulkGet(ids) {
      const keys = checkedList(ids, checkId);
      return schedule(() => keys.map((id) => copy(rows.get(checkId(id)))));
    },
    toArray() {
      return schedule(() => {
        sorted ??= ordered(rows);
        return sorted.map((id) => copy(rows.get(id)));
      });
    },
    async put(record) {
      const value = capture(record);
      if (!groupCommit) {
        await schedule(() => commit([value]));
      } else {
        if (closing || failed) throw new Error('Table closed');
        // Group only consecutive puts that have not started. The group
        // shares one atomic failure boundary. No early acknowledgements.
        if (!pending || pending.rows.length >= 4096) {
          const batch: Batch = { rows: [] };
          batch.done = schedule(() => {
            if (pending === batch) pending = undefined;
            return commit(batch.rows);
          });
          pending = batch;
        }
        pending.rows.push(value);
        await pending.done;
      }
      return value.id;
    },
    async bulkPut(records) {
      const values = checkedList(records, capture);
      await schedule(() => commit(values));
      return values[values.length - 1]?.id;
    },
    async delete(id) {
      checkId(id);
      await schedule(() => commit([], [id]));
    },
    async bulkDelete(ids) {
      const keys = checkedList(ids, checkId);
      await schedule(() => commit([], keys));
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
      });
    },
    close() {
      if (!shutdown) {
        closing = true;
        shutdown = tail.then(async () => {
          invalidate();
          rows.clear();
          sorted = undefined;
          await lifetime;
        });
      }
      return shutdown;
    },
  });
}
