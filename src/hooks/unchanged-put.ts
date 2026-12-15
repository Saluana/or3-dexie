import type { Transaction } from '../classes/transaction';
import type {
  DBCorePutRequest,
  DBCoreTransaction,
} from '../public/types/dbcore';

// Only standalone Table.bulkPut calls with the built-in middleware stack
// can acquire this proof. Never use a preimage from an earlier transaction.
export const standalonePuts = new WeakMap<
  DBCorePutRequest,
  { count: number }
>();
export const unchangedPuts = new WeakSet<DBCorePutRequest>();

// Reading idbtrans gives a hook (or nested Dexie operation) the ability to
// queue a write that supersedes the preimages. Observe access on the private
// transaction from before input access until the hooks have returned.
const privateHandles = new WeakMap<Transaction, IDBTransaction>();
export function hasHandle(tx: Transaction, handle: DBCoreTransaction) {
  return (privateHandles.get(tx) || tx?.idbtrans) === handle;
}

export function watchHandle(tx: Transaction, request: DBCorePutRequest) {
  const original = Object.getOwnPropertyDescriptor(tx, 'idbtrans');
  if (
    !original?.configurable ||
    !original.writable ||
    original.value !== request.trans
  )
    return;
  let handle = original.value;
  const get = () => {
    privateHandles.delete(tx);
    return handle;
  };
  Object.defineProperty(tx, 'idbtrans', {
    configurable: true,
    enumerable: original.enumerable,
    get,
    set(value) {
      privateHandles.delete(tx);
      handle = value;
    },
  });
  privateHandles.set(tx, handle);
  const finish = () => {
    const untouched = privateHandles.delete(tx);
    const current = Object.getOwnPropertyDescriptor(tx, 'idbtrans');
    if (!current?.configurable || current.get !== get) return false;
    Object.defineProperty(tx, 'idbtrans', { ...original, value: handle });
    return untouched && tx.active;
  };
  // A key extractor, preflight, or hook may throw before the normal exit.
  tx._completion.then(finish, finish);
  return finish;
}

// Copy only ordinary trees from the database. Preserve the original key
// order and immutable primitives without serializing the message bodies.
// Refuse aliases, cycles, arrays, host objects and excessive nesting.
function copyRecord(value: any, seen: Set<object>, depth: number) {
  if (!value || typeof value !== 'object') return value;
  if (
    depth > 16 ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    seen.has(value)
  )
    throw new TypeError();
  seen.add(value);
  const copy = Object.create(null);
  for (const key of Object.keys(value))
    copy[key] = copyRecord(value[key], seen, depth + 1);
  return copy;
}

export function beforeUpdates(keys: any[], old: any[], keyPath: string) {
  if (
    typeof structuredClone !== 'function' ||
    keys.length < 128 ||
    keys.length > 4096 ||
    keys.some(
      (key, i) => typeof key !== 'string' || old[i]?.[keyPath] !== key
    ) ||
    new Set(keys).size !== keys.length
  )
    return;
  // Updating hooks can mutate both the old object and the proposed value.
  try {
    const seen = new Set<object>();
    return old.map((value) => copyRecord(value, seen, 0));
  } catch {
    return;
  }
}

// An empty hook diff misses key order, aliasing and -0. Inspect descriptors
// on caller objects to avoid invoking getters. Only the native clone can
// establish that the value is serializable and is not a Proxy or a host
// object with a replaced prototype.
function sameTree(
  a: any,
  b: any,
  seen: Set<object>,
  inspect: boolean
): boolean {
  if (!a || typeof a !== 'object') return Object.is(a, b);
  if (
    !b ||
    typeof b !== 'object' ||
    Object.getPrototypeOf(b) !== Object.prototype ||
    seen.has(b)
  )
    return false;
  seen.add(b);
  const names = Object.keys(a);
  const other = Object.keys(b);
  if (names.length !== other.length) return false;
  for (let i = 0; i < names.length; ++i) {
    const key = names[i];
    if (key !== other[i]) return false;
    if (inspect) {
      const property = Object.getOwnPropertyDescriptor(b, key);
      if (
        !property ||
        !('value' in property) ||
        !sameTree(a[key], property.value, seen, true)
      )
        return false;
    } else if (!sameTree(a[key], b[key], seen, false)) return false;
  }
  return true;
}

export function sameBatch(old: any[], values: readonly any[]) {
  try {
    const seen = new Set<object>();
    if (!old.every((row, i) => sameTree(row, values[i], seen, true)))
      return false;
    const cloned = structuredClone(values);
    seen.clear();
    return old.every((row, i) => sameTree(row, cloned[i], seen, false));
  } catch {
    return false;
  }
}
