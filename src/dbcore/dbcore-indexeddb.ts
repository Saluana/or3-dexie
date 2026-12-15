import { hasHandle, unchangedPuts } from '../hooks/unchanged-put';
import {
  DBCore,
  DBCoreCursor,
  DBCoreOpenCursorRequest,
  DBCoreQueryRequest,
  DBCoreIndex,
  DBCoreKeyRange,
  DBCoreQueryResponse,
  DBCoreRangeType,
  DBCoreSchema,
  DBCoreTableSchema,
  DBCoreTable,
  DBCoreMutateResponse,
} from '../public/types/dbcore';
import { isArray } from '../functions/utils';
import {
  eventRejectHandler,
  preventDefault,
} from '../functions/event-wrappers';
import { PSD, wrap } from '../helpers/promise';
import { getMaxKey } from '../functions/quirks';
import { standardCores } from '../classes/dexie/generate-middleware-stacks';
import { getKeyExtractor } from './get-key-extractor';

export function arrayify<T>(arrayLike: {
  length: number;
  [index: number]: T;
}): T[] {
  return [].slice.call(arrayLike);
}
export function pick<T, Prop extends keyof T>(
  obj: T,
  props: Prop[]
): Pick<T, Prop> {
  const result = {} as Pick<T, Prop>;
  props.forEach((prop) => (result[prop] = obj[prop]));
  return result;
}

let _id_counter = 0;

export function getKeyPathAlias(keyPath: null | string | string[]) {
  return keyPath == null
    ? ':id'
    : typeof keyPath === 'string'
      ? keyPath
      : `[${keyPath.join('+')}]`;
}

export function createDBCore(
  db: IDBDatabase,
  IdbKeyRange: typeof IDBKeyRange,
  tmpTrans: IDBTransaction
): DBCore {
  function extractSchema(
    db: IDBDatabase,
    trans: IDBTransaction
  ): { schema: DBCoreSchema; hasGetAll: boolean; hasIdb3Features: boolean } {
    const tables = arrayify(db.objectStoreNames);
    const tempStore: Partial<{ getAll: any; getAllRecords: any }> =
      tables.length > 0 ? trans.objectStore(tables[0]) : {};
    return {
      schema: {
        name: db.name,
        tables: tables
          .map((table) => trans.objectStore(table))
          .map((store) => {
            const { keyPath, autoIncrement } = store;
            const compound = isArray(keyPath);
            const outbound = keyPath == null;
            const indexByKeyPath: { [keyPathAlias: string]: DBCoreIndex } = {};
            const result = {
              name: store.name,
              primaryKey: {
                name: null,
                isPrimaryKey: true,
                outbound,
                compound,
                keyPath,
                autoIncrement,
                unique: true,
                extractKey: getKeyExtractor(keyPath),
              } as DBCoreIndex,
              indexes: arrayify(store.indexNames)
                .map((indexName) => store.index(indexName))
                .map((index) => {
                  const { name, unique, multiEntry, keyPath } = index;
                  const compound = isArray(keyPath);
                  const result: DBCoreIndex = {
                    name,
                    compound,
                    keyPath,
                    unique,
                    multiEntry,
                    extractKey: getKeyExtractor(keyPath),
                  };
                  indexByKeyPath[getKeyPathAlias(keyPath)] = result;
                  return result;
                }),
              getIndexByKeyPath: (keyPath: null | string | string[]) =>
                indexByKeyPath[getKeyPathAlias(keyPath)],
            };
            indexByKeyPath[':id'] = result.primaryKey;
            if (keyPath != null) {
              indexByKeyPath[getKeyPathAlias(keyPath)] = result.primaryKey;
            }
            return result;
          }),
      },
      hasGetAll:
        tables.length > 0 &&
        'getAll' in tempStore &&
        !(
          typeof navigator !== 'undefined' &&
          /Safari/.test(navigator.userAgent) &&
          !/(Chrome\/|Edge\/)/.test(navigator.userAgent) &&
          [].concat(navigator.userAgent.match(/Safari\/(\d*)/))[1] < 604
        ), // Bug with getAll() on Safari ver<604. See discussion following PR #579
      hasIdb3Features: 'getAllRecords' in tempStore,
    };
  }

  function makeIDBKeyRange(range: DBCoreKeyRange): IDBKeyRange | null {
    if (range.type === DBCoreRangeType.Any) return null;
    if (range.type === DBCoreRangeType.Never)
      throw new Error('Cannot convert never type to IDBKeyRange');
    const { lower, upper, lowerOpen, upperOpen } = range;
    const idbRange =
      lower === undefined
        ? upper === undefined
          ? null //IDBKeyRange.lowerBound(-Infinity, false) : // Any range (TODO: Should we return null instead?)
          : IdbKeyRange.upperBound(upper, !!upperOpen) // below
        : upper === undefined
          ? IdbKeyRange.lowerBound(lower, !!lowerOpen) // above
          : IdbKeyRange.bound(lower, upper, !!lowerOpen, !!upperOpen);
    return idbRange;
  }

  // Split a verified list of consecutive store entries at real key boundaries.
  // Keep up to 16 requests in flight for large readonly scans to bound
  // outstanding browser work. Write transactions queue the full batch at
  // once to maintain request order. Only shuffled or missing keys need a map.
  function readVerifiedPages(
    store: IDBObjectStore,
    found: IDBValidKey[],
    result: any[],
    resolve: (rows: any[]) => void,
    reject: (error: any) => void,
    position?: (key: IDBValidKey) => number,
    size = 32
  ) {
    if (!found.length) return resolve(result);
    let pending = Math.ceil(found.length / size);
    const fail = eventRejectHandler(reject);
    let next = 0;
    const windowSize =
      store.transaction.mode === 'readonly' ? Math.min(16, pending) : pending;
    function queuePage() {
      const start = next;
      next += size;
      const end = Math.min(start + size, found.length);
      const page = IdbKeyRange.bound(found[start], found[end - 1]);
      const read = store.getAll(page, end - start);
      read.onerror = fail;
      read.onsuccess = () => {
        const values = read.result;
        for (let i = 0; i < values.length; ++i) {
          const offset = start + i;
          result[position ? position(found[offset]) : offset] = values[i];
        }
        if (!--pending) resolve(result);
        else if (next < found.length) {
          try {
            queuePage();
          } catch (error) {
            next = found.length;
            reject(error);
          }
        }
      };
    }
    for (let i = 0; i < windowSize; ++i) queuePage();
  }

  // Probe and fetch under the same snapshot. In write transactions this
  // requires an isolated operation with no intervening requests.
  function getDenseKeys(
    store: IDBObjectStore,
    keys: any[],
    result: any[],
    resolve: (result: any[]) => void,
    reject: (error: any) => void,
    sparse?: () => void
  ): boolean {
    const n = keys.length;
    if (n < 32 || n >= 0xffffffff) return false;
    let lo = keys[0],
      hi = lo;
    let position: (key: IDBValidKey) => number | undefined;
    let strings: Map<string, number>;
    if (typeof lo === 'string') {
      // IDs such as UUIDs are unordered and may have gaps. Bound the
      // probe so a handful of sparse lookups cannot scan the entire store.
      strings = new Map();
      for (let i = 0; i < n; i++) {
        const key = keys[i];
        if (typeof key !== 'string' || strings.has(key)) return false;
        strings.set(key, i);
        if (key < lo) lo = key;
        if (key > hi) hi = key;
      }
      position = (key) => strings.get(key as string);
    } else {
      if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(keys[1]))
        return false;
      let ordered = true;
      const step = keys[1] - lo;
      for (let i = 1; i < n; i++) {
        const key = keys[i];
        if (!Number.isSafeInteger(key)) return false;
        if (key !== keys[0] + i * step) ordered = false;
        if (key < lo) lo = key;
        if (key > hi) hi = key;
        if (hi - lo >= n) return false;
      }
      if (hi - lo !== n - 1) return false;
      // Duplicates need independently cloned values.
      let positions: number[];
      if (!ordered) {
        positions = new Array(n);
        for (let i = 0; i < n; i++) {
          const offset = keys[i] - lo;
          if (positions[offset] !== undefined) return false;
          positions[offset] = i;
        }
      }
      position = (key: number) =>
        !Number.isSafeInteger(key)
          ? undefined
          : positions
            ? positions[key - lo]
            : step > 0
              ? key - lo
              : hi - key;
    }
    const range = IdbKeyRange.bound(lo, hi);
    const probe = store.getAllKeys(range, n + 1);
    probe.onerror = eventRejectHandler(reject);
    probe.onsuccess = () => {
      try {
        const found = probe.result;
        if (
          found.length > n ||
          found.some((key) => position(key) === undefined)
        ) {
          if (sparse) return sparse();
          // Use our captured keys even if the caller mutated the input.
          let pending = n;
          const point = (key: string | number, index: number) => {
            const req = store.get(key);
            req.onerror = eventRejectHandler(reject);
            req.onsuccess = () => {
              result[index] = req.result;
              if (!--pending) resolve(result);
            };
          };
          if (strings) strings.forEach((index, key) => point(key, index));
          else for (let i = 0; i < n; ++i) point(lo + i, position(lo + i));
          return;
        }
        result.fill(undefined);
        readVerifiedPages(
          store,
          found,
          result,
          resolve,
          reject,
          position,
          strings ? (sparse && found.length <= 512 ? 64 : 32) : found.length
        );
      } catch (err) {
        reject(err);
      }
    };
    return true;
  }

  function createDbCoreTable(tableSchema: DBCoreTableSchema): DBCoreTable {
    const tableName = tableSchema.name;

    function mutate(request) {
      const { trans, type, keys, values, range } = request;
      return new Promise<DBCoreMutateResponse>((resolve, reject) => {
        resolve = wrap(resolve);
        const store = (trans as IDBTransaction).objectStore(tableName);
        const outbound = store.keyPath == null;
        const isAddOrPut = type === 'put' || type === 'add';
        if (!isAddOrPut && type !== 'delete' && type !== 'deleteRange')
          throw new Error('Invalid operation type: ' + type);

        const { length } = keys || values || { length: 1 }; // keys.length if keys. values.length if values. 1 if range.
        if (keys && values && keys.length !== values.length) {
          throw new Error(
            'Given keys array must have same length as given values array.'
          );
        }
        if (length === 0)
          // No items to write. Don't even bother!
          return resolve({
            numFailures: 0,
            failures: {},
            results: [],
            lastResult: undefined,
          });

        if (type === 'put' && unchangedPuts.delete(request)) {
          // Preserve request ordering, error handling, and the transaction
          // boundary. The rest of the mutation stack runs as usual.
          const fence = store.count(keys[0]);
          fence.onerror = eventRejectHandler(reject);
          fence.onsuccess = () =>
            resolve({
              numFailures: 0,
              failures: [],
              results: keys,
              lastResult: keys[length - 1],
            });
          return;
        }

        let req: IDBRequest;
        const reqs: IDBRequest[] = [];

        const failures: { [operationNumber: number]: Error } = [];
        let numFailures = 0;
        const errorHandler = (event) => {
          ++numFailures;
          preventDefault(event);
        };

        if (type === 'deleteRange') {
          // Here the argument is the range
          if (range.type === DBCoreRangeType.Never)
            return resolve({
              numFailures,
              failures,
              results: [],
              lastResult: undefined,
            }); // Deleting the Never range shoulnt do anything.
          if (range.type === DBCoreRangeType.Any)
            reqs.push((req = store.clear())); // Deleting the Any range is equivalent to store.clear()
          else reqs.push((req = store.delete(makeIDBKeyRange(range))));
        } else {
          // No matter add, put or delete - find out arrays of first and second arguments to it.
          const [args1, args2] = isAddOrPut
            ? outbound
              ? [values, keys]
              : [values, null]
            : [keys, null];

          if (isAddOrPut) {
            for (let i = 0; i < length; ++i) {
              reqs.push(
                (req = (
                  args2 && args2[i] !== undefined
                    ? store[type](args1[i], args2[i])
                    : store[type](args1[i])
                ) as IDBRequest)
              );
              req.onerror = errorHandler;
            }
          } else {
            for (let i = 0; i < length; ++i) {
              reqs.push((req = store[type](args1[i]) as IDBRequest));
              req.onerror = errorHandler;
            }
          }
        }
        const done = (event) => {
          const lastResult = event.target.result;
          if (numFailures)
            reqs.forEach(
              (req, i) => req.error != null && (failures[i] = req.error)
            );
          resolve({
            numFailures,
            failures,
            results: type === 'delete' ? keys : reqs.map((req) => req.result),
            lastResult,
          });
        };

        req.onerror = (event) => {
          // wrap() not needed. All paths calling outside will wrap!
          errorHandler(event);
          done(event);
        };

        req.onsuccess = done;
      });
    }

    function openCursor({
      trans,
      values,
      query,
      reverse,
      unique,
    }: DBCoreOpenCursorRequest): Promise<DBCoreCursor> {
      return new Promise((resolve, reject) => {
        resolve = wrap(resolve);
        const { index, range } = query;
        const store = (trans as IDBTransaction).objectStore(tableName);
        // source
        const source = index.isPrimaryKey ? store : store.index(index.name);
        // direction
        const direction = reverse
          ? unique
            ? 'prevunique'
            : 'prev'
          : unique
            ? 'nextunique'
            : 'next';
        // request
        const req =
          values || !('openKeyCursor' in source)
            ? source.openCursor(makeIDBKeyRange(range), direction)
            : source.openKeyCursor(makeIDBKeyRange(range), direction);

        // iteration
        req.onerror = eventRejectHandler(reject);
        req.onsuccess = wrap((ev) => {
          const cursor = req.result as unknown as DBCoreCursor;
          if (!cursor) {
            resolve(null);
            return;
          }
          (cursor as any).___id = ++_id_counter;
          (cursor as any).done = false;
          const _cursorContinue = cursor.continue.bind(cursor);
          let _cursorContinuePrimaryKey = cursor.continuePrimaryKey;
          if (_cursorContinuePrimaryKey)
            _cursorContinuePrimaryKey = _cursorContinuePrimaryKey.bind(cursor);
          const _cursorAdvance = cursor.advance.bind(cursor);
          const doThrowCursorIsNotStarted = () => {
            throw new Error('Cursor not started');
          };
          const doThrowCursorIsStopped = () => {
            throw new Error('Cursor not stopped');
          };
          (cursor as any).trans = trans;
          cursor.stop =
            cursor.continue =
            cursor.continuePrimaryKey =
            cursor.advance =
              doThrowCursorIsNotStarted;
          cursor.fail = wrap(reject);
          cursor.next = function (this: DBCoreCursor) {
            // next() must work with "this" pointer in order to function correctly for ProxyCursors (derived objects)
            // without having to re-define next() on each child.
            let gotOne = 1;
            return this.start(() =>
              gotOne-- ? this.continue() : this.stop()
            ).then(() => this);
          };
          cursor.start = (callback) => {
            //console.log("Starting cursor", (cursor as any).___id);
            const iterationPromise = new Promise<void>(
              (resolveIteration, rejectIteration) => {
                resolveIteration = wrap(resolveIteration);
                req.onerror = eventRejectHandler(rejectIteration);
                cursor.fail = rejectIteration;
                cursor.stop = (value) => {
                  //console.log("Cursor stop", cursor);
                  cursor.stop =
                    cursor.continue =
                    cursor.continuePrimaryKey =
                    cursor.advance =
                      doThrowCursorIsStopped;
                  resolveIteration(value);
                };
              }
            );
            // Now change req.onsuccess to a callback that doesn't call initCursor but just observer.next()
            const guardedCallback = () => {
              if (req.result) {
                //console.log("Next result", cursor);
                try {
                  callback();
                } catch (err) {
                  cursor.fail(err);
                }
              } else {
                (cursor as any).done = true;
                cursor.start = () => {
                  throw new Error('Cursor behind last entry');
                };
                cursor.stop();
              }
            };
            req.onsuccess = wrap((ev) => {
              //cursor.continue = _cursorContinue;
              //cursor.continuePrimaryKey = _cursorContinuePrimaryKey;
              //cursor.advance = _cursorAdvance;
              req.onsuccess = guardedCallback;
              guardedCallback();
            });
            cursor.continue = _cursorContinue;
            cursor.continuePrimaryKey = _cursorContinuePrimaryKey;
            cursor.advance = _cursorAdvance;
            guardedCallback();
            return iterationPromise;
          };
          resolve(cursor);
        }, reject);
      });
    }

    // A hint about the last result size, never a cache of keys or values.
    // Small lookups stay on the direct path. Recheck every key on every read.
    const largeIndexes = new Set<string>();
    function query(hasGetAll: boolean, hasIdb3Features: boolean) {
      return (request: DBCoreQueryRequest) => {
        return new Promise<DBCoreQueryResponse>((resolve, reject) => {
          resolve = wrap(resolve);
          const { trans, values, limit, query } = request;
          // Normalize direction once - undefined means 'next'
          const direction = request.direction ?? 'next';
          const nonInfinitLimit = limit === Infinity ? undefined : limit;
          const { index, range } = query;
          const store = (trans as IDBTransaction).objectStore(tableName);
          const source = index.isPrimaryKey ? store : store.index(index.name);
          const idbKeyRange = makeIDBKeyRange(range);
          if (limit === 0) return resolve({ result: [] });

          if (
            hasGetAll &&
            values &&
            direction === 'next' &&
            store.transaction.mode === 'readonly' &&
            !PSD.subscr &&
            !PSD.trans?.explicit &&
            typeof source.getAllKeys === 'function'
          ) {
            const primaryPage =
              index.isPrimaryKey &&
              limit >= 256 &&
              limit <= 4096 &&
              Number.isInteger(limit);
            const indexed =
              !index.isPrimaryKey &&
              !index.multiEntry &&
              (limit === Infinity ||
                (Number.isInteger(limit) && limit >= 256 && limit <= 16384)) &&
              typeof store.keyPath === 'string' &&
              !store.autoIncrement;
            if (primaryPage || indexed) {
              const finish = (rows: any[]) => resolve({ result: rows });
              const direct = () => {
                const read = source.getAll(idbKeyRange, nonInfinitLimit);
                read.onerror = eventRejectHandler(reject);
                read.onsuccess = () => {
                  const rows = read.result;
                  if (indexed) {
                    if (rows.length >= 256 && rows.length <= 16384)
                      largeIndexes.add(index.name);
                    else largeIndexes.delete(index.name);
                  }
                  finish(rows);
                };
              };
              // A wide, bounded equality scan can benefit from verified
              // pages even on its first call. Leave unbounded and small
              // lookups on the direct path until a large result is observed.
              const wideEquality =
                limit >= 4096 &&
                limit !== Infinity &&
                range.type === DBCoreRangeType.Equal;
              if (indexed && !wideEquality && !largeIndexes.has(index.name))
                return direct();
              // An index may have unrelated store rows between the matches.
              // Bound the probe, then verify the store interval or read the
              // original index. Never substitute primary-key order for index order.
              const probe = source.getAllKeys(
                idbKeyRange,
                Math.min(limit, 16385)
              );
              probe.onerror = eventRejectHandler(reject);
              probe.onsuccess = () => {
                try {
                  const keys = probe.result;
                  const result = new Array(keys.length);
                  if (!keys.length) {
                    finish([]);
                  } else if (primaryPage) {
                    readVerifiedPages(store, keys, result, finish, reject);
                  } else if (
                    keys.length < 256 ||
                    keys.length > 16384 ||
                    typeof keys[0] !== 'string' ||
                    !getDenseKeys(store, keys, result, finish, reject, direct)
                  ) {
                    direct();
                  }
                } catch (error) {
                  reject(error);
                }
              };
              return;
            }
          }
          // Use getAll/getAllKeys with direction option (IDB 3.0)
          // This is 2-5x faster than cursor iteration for reverse queries
          if (hasIdb3Features) {
            const options = {
              query: idbKeyRange,
              count: nonInfinitLimit,
              direction,
            };
            const req = values
              ? (source as any).getAll(options)
              : (source as any).getAllKeys(options);
            req.onsuccess = (event) => resolve({ result: event.target.result });
            req.onerror = eventRejectHandler(reject);
          } else if (hasGetAll && direction === 'next') {
            const req = values
              ? (source as any).getAll(idbKeyRange, nonInfinitLimit)
              : (source as any).getAllKeys(idbKeyRange, nonInfinitLimit);
            req.onsuccess = (event: any) =>
              resolve({ result: event.target.result });
            req.onerror = eventRejectHandler(reject);
          } else {
            // Fallback: use cursor for non-default direction when IDB 3.0 features not available
            let count = 0;
            const req =
              values || !('openKeyCursor' in source)
                ? source.openCursor(idbKeyRange, direction)
                : source.openKeyCursor(idbKeyRange, direction);
            const result = [];
            req.onsuccess = () => {
              const cursor = req.result as IDBCursorWithValue;
              if (!cursor) return resolve({ result });
              result.push(values ? cursor.value : cursor.primaryKey);
              if (++count === limit) return resolve({ result });
              cursor.continue();
            };
            req.onerror = eventRejectHandler(reject);
          }
        });
      };
    }

    return {
      name: tableName,
      schema: tableSchema,

      mutate,

      getMany({ trans, keys, cache }) {
        return new Promise<any[]>((resolve, reject) => {
          resolve = wrap(resolve);
          const store = (trans as IDBTransaction).objectStore(tableName);
          const length = keys.length;
          const result = new Array(length);
          if (
            hasGetAll &&
            // Preload old values for hooks only in private, temporary
            // transactions. Explicit scopes may queue a write between a
            // key probe and the reads and must issue point reads immediately.
            ((trans as IDBTransaction).mode === 'readonly' ||
              (cache === 'immutable' &&
                hasHandle(PSD.trans, trans) &&
                !PSD.trans.explicit &&
                standardCores.has(PSD.trans.db.core))) &&
            !PSD.subscr &&
            typeof store.getAllKeys === 'function' &&
            getDenseKeys(store, keys, result, resolve, reject)
          )
            return;
          let keyCount = 0;
          let callbackCount = 0;
          let valueCount = 0;
          let req: IDBRequest & { _pos?: number };

          const successHandler = (event) => {
            const req = event.target;
            if ((result[req._pos] = req.result) != null) ++valueCount;
            if (++callbackCount === keyCount) resolve(result);
          };
          const errorHandler = eventRejectHandler(reject);

          for (let i = 0; i < length; ++i) {
            const key = keys[i];
            if (key != null) {
              req = store.get(keys[i]);
              req._pos = i;
              req.onsuccess = successHandler;
              req.onerror = errorHandler;
              ++keyCount;
            }
          }
          if (keyCount === 0) resolve(result);
        });
      },

      get({ trans, key }) {
        return new Promise<any>((resolve, reject) => {
          resolve = wrap(resolve);
          const store = (trans as IDBTransaction).objectStore(tableName);
          const req = store.get(key);
          req.onsuccess = (event) => resolve((event.target as any).result);
          req.onerror = eventRejectHandler(reject);
        });
      },

      query: query(hasGetAll, hasIdb3Features),

      openCursor,

      count({ query, trans }) {
        const { index, range } = query;
        return new Promise<number>((resolve, reject) => {
          const store = (trans as IDBTransaction).objectStore(tableName);
          const source = index.isPrimaryKey ? store : store.index(index.name);
          const idbKeyRange = makeIDBKeyRange(range);
          const req = idbKeyRange ? source.count(idbKeyRange) : source.count();
          req.onsuccess = wrap((ev) =>
            resolve((ev.target as IDBRequest).result)
          );
          req.onerror = eventRejectHandler(reject);
        });
      },
    };
  }

  const { schema, hasGetAll, hasIdb3Features } = extractSchema(db, tmpTrans);
  const tables = schema.tables.map((tableSchema) =>
    createDbCoreTable(tableSchema)
  );
  const tableMap: { [name: string]: DBCoreTable } = {};
  tables.forEach((table) => (tableMap[table.name] = table));
  return {
    stack: 'dbcore',

    transaction: db.transaction.bind(db),

    table(name: string) {
      const result = tableMap[name];
      if (!result) throw new Error(`Table '${name}' not found`);
      return tableMap[name];
    },

    MIN_KEY: -Infinity,

    MAX_KEY: getMaxKey(IdbKeyRange),

    schema,
  };
}
