// Separate, experimental IndexedDB layout. Full pages hold adjacent IDs.
// Point edits override pages until the next write covering those IDs.
// All ordering and concurrency are handled by native IDB transactions.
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
function pack<T extends Row>(input: readonly T[], start: number): Page<T> {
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

function decode<T extends Row>(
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
  return new Promise((resolve, reject) => {
    if (!name || typeof name !== 'string')
      throw new TypeError('Expected a table name');
    const req = indexedDB.open('dexie-paged-v1:' + name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('pages');
      req.result.createObjectStore('points', { keyPath: 'id' });
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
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
      function writePoints(rows: readonly T[], last: number) {
        return run('points', true, (tx) => {
          const points = tx.objectStore('points');
          for (const row of rows) points.put(row);
          commit(tx);
          return () => last;
        });
      }
      resolve(
        Object.freeze<PagedTable<T>>({
          async put(row) {
            return writePoints([row], rowId(row));
          },
          async bulkPut(rows) {
            if (!Array.isArray(rows)) throw new TypeError('Expected an array');
            if (!rows.length) return undefined;
            let first = rowId(rows[0]),
              end = first,
              last = first;
            let ordered = true;
            let negativeZero = Object.is(first, -0);
            for (let i = 1; i < rows.length; ++i) {
              last = rowId(rows[i]);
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
              return writePoints(rows, last);
            if (!ordered) {
              // Check every slot for collisions before discarding point
              // edits. A duplicate can hide a missing ID even when the
              // span looks dense. Preserve the caller's last return key.
              const byId = new Array<T>(rows.length);
              for (const row of rows) {
                const index = row.id - first;
                if (byId[index] !== undefined) return writePoints(rows, last);
                byId[index] = row;
              }
              rows = byId;
            }
            return run(stores, true, (tx, fail) => {
              const pages = tx.objectStore('pages');
              const points = tx.objectStore('points');
              points.delete(IDBKeyRange.bound(first, end));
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
                        block.length === PAGE
                          ? pack(block, 0)
                          : { rows: block },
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
          },
          async get(id) {
            check(id);
            const base = baseOf(id);
            return run(stores, false, (tx) => {
              const point = tx.objectStore('points').get(id);
              const page = tx.objectStore('pages').get(base);
              return () =>
                point.result || decode<T>(page.result, base, id - base)[0];
            });
          },
          toArray() {
            return run(stores, false, (tx) => {
              const pages = tx.objectStore('pages');
              const bases = pages.getAllKeys(),
                blocks = pages.getAll(),
                edits = tx.objectStore('points').getAll();
              return () => {
                const result = new Map<number, T>();
                for (let i = 0; i < blocks.result.length; i++) {
                  for (const row of decode<T>(
                    blocks.result[i],
                    bases.result[i] as number
                  ))
                    if (row) result.set(row.id, row);
                }
                for (const row of edits.result) result.set(row.id, row);
                return Array.from(result.values()).sort((a, b) => a.id - b.id);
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
