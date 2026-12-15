// Separate, experimental IndexedDB layout. Full pages hold adjacent IDs.
// Point edits override pages until the next write covering those IDs.
// All ordering and concurrency are handled by native IDB transactions.
import type { ResidentRecord } from './public/types/resident';
import type { PagedTable } from './public/types/paged';

type Row = { id: number };
const PAGE = 2000;
const stores = ['pages', 'points'];
const baseOf = (id: number) => id - (id % PAGE);
type Column = null | Float64Array | { offsets: Uint32Array; text: string };
type Page<T> = { rows: T[] } | { keys: string[]; columns: Column[] };

function rowId(row: Row) {
  const descriptor = Object.getOwnPropertyDescriptor(row, 'id');
  if (
    !descriptor?.enumerable ||
    Array.isArray(row) ||
    (Object.getPrototypeOf(row) !== Object.prototype &&
      Object.getPrototypeOf(row) !== null)
  )
    throw new TypeError('Expected a plain record with an enumerable id');
  return check(descriptor.value);
}

function check(id: number) {
  if (!Number.isSafeInteger(id) || id < 0)
    throw new TypeError('Expected a nonnegative safe integer id');
  return id;
}

// Full homogeneous pages use a column for each field. Text offsets are
// UTF-16 code units, just like slice(). A point read touches only its own
// substring. Structured cloning handles irregular and nested records.
function pack<T extends ResidentRecord>(
  input: readonly T[],
  start: number
): Page<T> {
  const first = input[start];
  if (!first) return { rows: input.slice(start, start + PAGE) };
  const keys = Object.keys(first);
  const raw = () => ({ rows: input.slice(start, start + PAGE) });
  if (keys.indexOf('__proto__') !== -1) return raw();
  const columns: Column[] = keys.map((key) =>
    key === 'id'
      ? null
      : typeof first[key] === 'number'
        ? new Float64Array(PAGE)
        : { offsets: new Uint32Array(PAGE + 1), text: '' }
  );
  const strings = columns.map((column) =>
    column && !(column instanceof Float64Array) ? new Array<string>(PAGE) : null
  );
  for (let i = 0; i < PAGE; ++i) {
    const row = input[start + i];
    if (!row) return raw();
    const names = Object.keys(row);
    if (names.length !== keys.length) return raw();
    for (let j = 0; j < keys.length; ++j) {
      const key = keys[j];
      if (names[j] !== key) return raw();
      const col = columns[j];
      if (col === null) continue;
      const value = row[key];
      if (col instanceof Float64Array) {
        if (typeof value !== 'number') return raw();
        col[i] = value;
      } else {
        if (typeof value !== 'string') return raw();
        const end = col.offsets[i] + value.length;
        if (end > 8 * 1024 * 1024) return raw();
        col.offsets[i + 1] = end;
        strings[j][i] = value;
      }
    }
  }
  for (let j = 0; j < columns.length; j++) {
    const col = columns[j];
    if (col && !(col instanceof Float64Array)) col.text = strings[j].join('');
  }
  return { keys, columns };
}

function decode<T extends ResidentRecord>(
  page: Page<T>,
  base: number,
  offset?: number
): T[] {
  if (!page) return [];
  if ('rows' in page)
    return offset === undefined ? page.rows : [page.rows[offset]];
  const result: T[] = [];
  const end = offset === undefined ? PAGE : offset + 1;
  for (let i = offset || 0; i < end; i++) {
    const row = {};
    for (let j = 0; j < page.keys.length; j++) {
      const col = page.columns[j];
      row[page.keys[j]] =
        col === null
          ? base + i
          : col instanceof Float64Array
            ? col[i]
            : col.text.slice(col.offsets[i], col.offsets[i + 1]);
    }
    result.push(row as T);
  }
  return result;
}

export function openPaged<T extends Row>(name: string): Promise<PagedTable<T>> {
  if (!name || typeof name !== 'string')
    return Promise.reject(new TypeError('Expected a table name'));
  return openPageStore<T>('dexie-paged-v1:' + name).then(
    ({ get, put, bulkPut, toArray, clear, close }) =>
      Object.freeze({ get, put, bulkPut, toArray, clear, close })
  );
}

// The automatic table owns its database under a Web Lock. Its point
// store wraps edits so deletes can mask a row in an older packed page.
export interface PageStore<T extends ResidentRecord> {
  fresh: boolean;
  get(id: T['id']): Promise<T | undefined>;
  readKeys(ids: readonly T['id'][]): Promise<(T | undefined)[]>;
  put(row: T): Promise<T['id']>;
  bulkPut(rows: readonly T[]): Promise<T['id'] | undefined>;
  apply(
    rows: readonly T[],
    deletes: readonly T['id'][],
    clear: boolean
  ): Promise<unknown>;
  toArray(): Promise<T[]>;
  clear(): Promise<void>;
  close(): void;
}

export function openPageStore<T extends ResidentRecord>(
  name: string,
  invalidate?: () => void
): Promise<PageStore<T>> {
  const managed = !!invalidate;
  return new Promise((resolve, reject) => {
    if (!name || typeof name !== 'string')
      throw new TypeError('Expected a table name');
    let fresh = false;
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      fresh = true;
      req.result.createObjectStore('pages');
      req.result.createObjectStore('points', { keyPath: 'id' });
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        invalidate?.();
      };
      if (invalidate) db.onclose = invalidate;
      // Abort on synchronous exceptions, even after earlier requests were
      // queued. A successful request alone never acknowledges a write.
      function run<R>(
        scope: string | string[],
        write: boolean,
        fn: (tx: IDBTransaction, fail: (err: unknown) => void) => () => R
      ): Promise<R> {
        return new Promise((done, failPromise) => {
          const tx = write
            ? db.transaction(scope, 'readwrite', { durability: 'strict' })
            : db.transaction(scope, 'readonly');
          let failure: unknown, result: () => R;
          const fail = (err: unknown) => {
            failure = err;
            tx.abort();
          };
          tx.onabort = () =>
            failPromise(
              failure ||
                tx.error ||
                new DOMException('Transaction aborted', 'AbortError')
            );
          tx.oncomplete = () => {
            try {
              done(result());
            } catch (e) {
              failPromise(e);
            }
          };
          try {
            result = fn(tx, fail);
          } catch (e) {
            fail(e);
          }
        });
      }
      function commit(tx: IDBTransaction) {
        if (tx.commit) tx.commit();
      }
      function writePoints(
        rows: readonly T[],
        last: T['id'],
        deletes: readonly T['id'][] = [],
        clear = false
      ) {
        return run(clear ? stores : 'points', true, (tx) => {
          if (clear) for (const store of stores) tx.objectStore(store).clear();
          const points = tx.objectStore('points');
          for (const row of rows)
            points.put(managed ? { id: row.id, row } : row);
          for (const id of deletes) {
            if (
              !clear &&
              Number.isSafeInteger(id) &&
              typeof id === 'number' &&
              id >= 0
            )
              points.put({ id });
            else points.delete(id);
          }
          commit(tx);
          return () => last;
        });
      }
      function bulkPut(
        rows: readonly T[],
        clear = false
      ): Promise<T['id'] | undefined> {
        if (!Array.isArray(rows)) throw new TypeError('Expected an array');
        if (!rows.length) return Promise.resolve(undefined);
        if (
          managed &&
          !rows.every(
            (r) =>
              Number.isSafeInteger(r.id) &&
              typeof r.id === 'number' &&
              r.id >= 0
          )
        )
          return writePoints(rows, rows[rows.length - 1].id, [], clear);
        let first = rowId(rows[0] as Row),
          end = first,
          last = first;
        let ordered = true;
        let negativeZero = Object.is(first, -0);
        for (let i = 1; i < rows.length; ++i) {
          last = rowId(rows[i] as Row);
          if (last !== first + i) ordered = false;
          if (last < first) first = last;
          if (last > end) end = last;
          if (Object.is(last, -0)) negativeZero = true;
        }
        if (
          rows.length < 128 ||
          negativeZero ||
          end - first !== rows.length - 1
        )
          return writePoints(rows, last, [], clear);
        if (!ordered) {
          // Check every slot for collisions before discarding point
          // edits. A duplicate can hide a missing ID even when the
          // span looks dense. Preserve the caller's last return key.
          const byId = new Array<T>(rows.length);
          for (const row of rows) {
            const index = (row.id as number) - first;
            if (byId[index] !== undefined)
              return writePoints(rows, last, [], clear);
            byId[index] = row;
          }
          rows = byId;
        }
        return run(stores, true, (tx, fail) => {
          const pages = tx.objectStore('pages');
          const points = tx.objectStore('points');
          if (clear) {
            pages.clear();
            points.clear();
          } else points.delete(IDBKeyRange.bound(first, end));
          let edges = 0;
          for (let start = 0; start < rows.length; ) {
            const id = first + start,
              base = baseOf(id),
              offset = id - base;
            const length = Math.min(rows.length - start, PAGE - offset);
            if (length === PAGE) pages.put(pack(rows, start), base);
            else {
              // Capture before returning to user code. Merge existing rows
              // outside the input interval within this same transaction.
              const updates = structuredClone(
                rows.slice(start, start + length)
              );
              const read = pages.get(base);
              ++edges;
              read.onsuccess = () => {
                try {
                  const block = decode<T>(read.result, base);
                  for (let j = 0; j < updates.length; j++)
                    block[offset + j] = updates[j];
                  pages.put(
                    block.length === PAGE ? pack(block, 0) : { rows: block },
                    base
                  );
                  if (!--edges) commit(tx);
                } catch (e) {
                  fail(e);
                }
              };
            }
            start += length;
          }
          if (!edges) commit(tx);
          return () => last;
        });
      }
      // Read each relevant packed page at most once, even for duplicate
      // keys. Overlay point edits and deletion markers in the same snapshot.
      function readKeys(ids: readonly T['id'][]) {
        return run(stores, false, (tx) => {
          const points = tx.objectStore('points'),
            pages = tx.objectStore('pages');
          const byBase = new Map<number, IDBRequest>();
          const requests = ids.map((id) => {
            const point = points.get(id);
            const base =
              Number.isSafeInteger(id) && typeof id === 'number' && id >= 0
                ? baseOf(id as number)
                : undefined;

            if (base !== undefined && !byBase.has(base))
              byBase.set(base, pages.get(base));
            return { point, base };
          });
          return () =>
            requests.map(({ point, base }, i) => {
              if (point.result)
                return managed ? point.result.row : point.result;
              if (base === undefined) return undefined;
              return decode<T>(
                byBase.get(base).result,
                base,
                (ids[i] as number) - base
              )[0];
            });
        });
      }

      resolve(
        Object.freeze<PageStore<T>>({
          fresh,
          async put(row) {
            return writePoints([row], managed ? row.id : rowId(row as Row));
          },
          async bulkPut(rows) {
            return bulkPut(rows);
          },
          async apply(rows, deletes, clear) {
            if (!managed) throw new Error('Expected an automatic table');
            if (rows.length && !deletes.length) return bulkPut(rows, clear);
            return writePoints(rows, undefined, deletes, clear);
          },
          async get(id) {
            if (!managed) check(id as number);
            return (await readKeys([id]))[0];
          },
          readKeys,
          toArray() {
            return run(stores, false, (tx) => {
              const pages = tx.objectStore('pages');
              const bases = pages.getAllKeys(),
                blocks = pages.getAll(),
                edits = tx.objectStore('points').getAll();
              return () => {
                const result = new Map<T['id'], T>();
                for (let i = 0; i < blocks.result.length; i++) {
                  for (const row of decode<T>(
                    blocks.result[i],
                    bases.result[i] as number
                  ))
                    if (row) result.set(row.id, row);
                }
                for (const edit of edits.result) {
                  if (managed && !edit.row) result.delete(edit.id);
                  else result.set(edit.id, managed ? edit.row : edit);
                }
                const rows = Array.from(result.values());
                return managed
                  ? rows
                  : rows.sort((a, b) => (a.id as number) - (b.id as number));
              };
            });
          },
          clear() {
            return run(stores, true, (tx) => {
              for (const name of stores) tx.objectStore(name).clear();
              commit(tx);
              return () => undefined;
            });
          },
          close() {
            db.close();
          },
        })
      );
    };
  });
}
