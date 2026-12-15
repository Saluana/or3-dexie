import { combine } from '../../functions/combine';
import { exceptions } from '../../errors';
import { toStringTag } from '../../functions/utils';
import { cmp } from '../../functions/cmp';
import { AnyRange } from '../../dbcore/keyrange';
import { standardCores } from '../dexie/generate-middleware-stacks';
import { createRange } from '../where-clause/where-clause-helpers';
import { PSD, wrap } from '../../helpers/promise';
import { Collection } from './';
import {
  DBCoreCursor,
  DBCoreKeyRange,
  DBCoreTable,
  DBCoreTransaction,
  DBCoreTableSchema,
  DBCoreRangeType,
} from '../../public/types/dbcore';
import { nop } from '../../functions/chaining-functions';

type CollectionContext = Collection['_ctx'];

type BatchKind = 'rows' | 'keys' | 'indexKeys' | 'count';

// Keep arbitrary cursor logic, unions, reading hooks and live queries on their original paths.
export function canBatch(ctx: CollectionContext, kind: BatchKind): boolean {
  if (
    ctx.filter ||
    ctx.error ||
    ctx.or ||
    ctx.unique ||
    ctx.valueMapper ||
    PSD.subscr ||
    !(ctx.limit > 0) ||
    (ctx.limit !== Infinity &&
      (!Number.isSafeInteger(ctx.limit) || ctx.limit > 0xffffffff))
  )
    return false;
  if (kind === 'indexKeys') {
    // For scalar equality ranges the index keys are already known. Only
    // their multiplicities are missing. Keep object keys on the cursor
    // path so each result is independently cloned by IndexedDB.
    const ranges = ctx.algorithm ? ctx.batchRanges : [ctx.range];
    return (
      !!ranges &&
      ctx.limit === Infinity &&
      !ctx.replayFilter &&
      (!ctx.algorithm || ctx.algorithm === ctx.batchAlgorithm) &&
      ranges.every(
        (r) =>
          r.type === DBCoreRangeType.Equal &&
          (typeof r.lower === 'string' || typeof r.lower === 'number')
      )
    );
  }
  if (ctx.algorithm) {
    if (ctx.algorithm !== ctx.batchAlgorithm || !ctx.justLimit) return false;
    if (kind === 'count' && ctx.limit < 1024) return false;
    return true;
  }
  if (!ctx.simpleOffset) return false;
  // Retain early cursor termination on short pages. For large pages
  // count the indexed range once, then apply the offset and cap.
  if (kind === 'count') return ctx.limit >= 1024;
  // Avoid materializing large skipped prefixes. Offset counts do not read rows.
  return (
    ctx.offset <= Math.min(1024, ctx.limit) &&
    (ctx.limit === Infinity || ctx.offset + ctx.limit <= 0xffffffff)
  );
}

export function batchRead(
  ctx: CollectionContext,
  trans: DBCoreTransaction,
  kind: 'count'
): Promise<number>;
export function batchRead(
  ctx: CollectionContext,
  trans: DBCoreTransaction,
  kind: Exclude<BatchKind, 'count'>
): Promise<any[]>;
export function batchRead(
  ctx: CollectionContext,
  trans: DBCoreTransaction,
  kind: BatchKind
): Promise<number | any[]> {
  const core = ctx.table.core;
  const index = getIndexOrStore(ctx, core.schema);
  const reverse = ctx.dir === 'prev';
  const ranges = ctx.algorithm ? ctx.batchRanges : [ctx.range];
  const ordered = reverse ? ranges.slice().reverse() : ranges;
  if (kind === 'count' || kind === 'indexKeys') {
    const counts = ordered.map((range) =>
      core.count({ trans, query: { index, range } })
    );
    return Promise.all(counts).then((ns) => {
      const total = ns.reduce((a, b) => a + b, 0);
      if (kind === 'count')
        return Math.min(ctx.limit, Math.max(0, total - ctx.offset));
      const keys = new Array(total);
      let start = 0;
      for (let i = 0; i < ns.length; ++i) {
        const key = ordered[i].lower;
        keys.fill(key === 0 ? 0 : key, start, start + ns[i]);
        start += ns[i];
      }
      return keys;
    });
  }
  const read = (range: DBCoreKeyRange, limit: number) =>
    core
      .query({
        trans,
        query: { index, range },
        values: kind === 'rows',
        direction: reverse ? 'prev' : undefined,
        limit,
      })
      .then((response) => response.result);
  if (ranges.length === 1) {
    const page = read(ranges[0], ctx.offset + ctx.limit);
    return ctx.offset ? page.then((rows) => rows.slice(ctx.offset)) : page;
  }
  if (ctx.limit === Infinity) {
    return Promise.all(ordered.map((range) => read(range, Infinity))).then(
      (groups) => [].concat(...groups)
    );
  }
  // Fetch only the remaining page, and stop issuing requests once full.
  const result = [];
  function next(i: number): Promise<any[]> {
    return read(ordered[i], ctx.limit - result.length).then((rows) => {
      for (const row of rows) result.push(row);
      return result.length < ctx.limit && i + 1 < ordered.length
        ? next(i + 1)
        : result;
    });
  }
  return next(0);
}

// A pure filter chain on an inline primary index can scan pages instead of
// waiting for a cursor event per record. Capture the continuation key before
// invoking the predicate, which may mutate its input.
export function canPageFilter(
  ctx: CollectionContext,
  trans: IDBTransaction
): boolean {
  if (
    !standardCores.has(ctx.table.db.core) ||
    !ctx.filter ||
    ctx.filter !== ctx.pageFilter ||
    (ctx.algorithm && ctx.algorithm !== ctx.batchAlgorithm) ||
    ctx.or ||
    ctx.unique ||
    ctx.valueMapper ||
    !ctx.justLimit ||
    trans.mode !== 'readonly' ||
    PSD.subscr ||
    PSD.trans?.explicit ||
    (ctx.limit !== Infinity &&
      !(Number.isSafeInteger(ctx.limit) && ctx.limit > 0))
  )
    return false;
  // Only equality unions that can be split into distinct ranges. Leave
  // more general cursor algorithms and stateful filters on their own path.
  if (ctx.algorithm)
    return (
      ctx.limit === Infinity &&
      !ctx.replayFilter &&
      ctx.batchRanges?.length > 0 &&
      ctx.batchRanges.every((range) => range.type === DBCoreRangeType.Equal)
    );
  if (!ctx.isPrimKey)
    return (
      ctx.range.type === DBCoreRangeType.Equal ||
      (ctx.limit >= 16 && ctx.limit <= 8192)
    );
  const path = ctx.table.core.schema.primaryKey.keyPath;
  return typeof path === 'string' && path.length > 0 && !path.includes('.');
}

// Read the requested prefix in one operation. If some rows fail the
// predicate, advance over exactly that prefix, even across duplicate
// index keys. Never invoke a user predicate a second time on the same row.
function filterIndexRanges(
  ctx: CollectionContext,
  trans: DBCoreTransaction,
  filter: Function
) {
  const core = ctx.table.core;
  const index = getIndexOrStore(ctx, core.schema);
  const reverse = ctx.dir === 'prev';
  const ranges = ctx.algorithm ? ctx.batchRanges : [ctx.range];
  const ordered = reverse ? ranges.slice().reverse() : ranges;
  const matches = [];
  const limit = ctx.limit;
  function scan(i: number): Promise<any[]> {
    const query = { index, range: ordered[i] };
    const take = Math.min(8192, limit - matches.length);
    return core
      .query({
        trans,
        values: true,
        limit: take,
        direction: reverse ? 'prev' : undefined,
        query,
      })
      .then(({ result }) => {
        for (const value of result) if (filter({ value })) matches.push(value);
        if (result.length === take && matches.length < limit) {
          // Bound materialization for selective filters on very large ranges.
          return core
            .openCursor({ trans, values: true, reverse, unique: false, query })
            .then((cursor) => {
              if (!cursor) return;
              let skip = true;
              return cursor.start(() => {
                if (skip) {
                  skip = false;
                  cursor.advance(take);
                  return;
                }
                if (filter(cursor)) matches.push(cursor.value);
                if (matches.length === limit) cursor.stop();
                else cursor.continue();
              });
            });
        }
      })
      .then(() =>
        matches.length < limit && i + 1 < ordered.length ? scan(i + 1) : matches
      );
  }
  return scan(0);
}

// Sampling a raw row before the predicate lets compact scans continue
// directly from the last primary key. Large or nested records benefit
// from splitting the next page into smaller concurrent value requests.
function compactRow(row: any) {
  if (!row || Object.getPrototypeOf(row) !== Object.prototype) return false;
  let remaining = 512;
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (value && typeof value === 'object') return false;
    remaining -= key.length + (typeof value === 'string' ? value.length : 8);
    if (remaining < 0) return false;
  }
  return true;
}

export function pageFilter(
  ctx: CollectionContext,
  trans: DBCoreTransaction,
  countOnly: true
): Promise<number>;
export function pageFilter(
  ctx: CollectionContext,
  trans: DBCoreTransaction,
  countOnly: false
): Promise<any[]>;
export function pageFilter(
  ctx: CollectionContext,
  trans: DBCoreTransaction,
  countOnly: boolean
): Promise<number | any[]> {
  const core = ctx.table.core;
  const index = core.schema.primaryKey;
  const reverse = ctx.dir === 'prev';
  const filter = ctx.filter(),
    limit = ctx.limit;
  if (!ctx.isPrimKey || ctx.algorithm) {
    return filterIndexRanges(ctx, trans, filter);
  }
  const { lower, upper, lowerOpen, upperOpen }: Partial<DBCoreKeyRange> =
    ctx.range === AnyRange ? {} : ctx.range;
  const copyKey = (key) =>
    key != null && typeof key === 'object'
      ? ctx.table.db._deps.IDBKeyRange.only(key).lower
      : key;
  const stop = copyKey(reverse ? lower : upper);
  const output = [];
  let count = 0;
  let compact = limit === Infinity && !reverse;
  let size = compact ? 192 : Math.min(512, limit);
  function page(range: DBCoreKeyRange): Promise<number | any[]> {
    return core
      .query({
        trans,
        values: true,
        limit: size,
        direction: reverse ? 'prev' : undefined,
        query: { index, range },
      })
      .then(({ result }) => {
        let more = result.length === size;
        let key;
        if (more) {
          if (compact && !compactRow(result[0])) compact = false;
          key = copyKey(index.extractKey(result[size - 1]));
          if (stop !== undefined && cmp(key, stop) === 0) more = false;
        }
        for (const value of result) {
          if (filter({ value })) {
            ++count;
            if (!countOnly) output.push(value);
            if (count === limit) break;
          }
        }
        if (!more || count === limit) return countOnly ? count : output;
        if (!compact) size = Math.min(Math.max(size * 2, 16), 512);
        return page(
          reverse
            ? createRange(stop, key, lowerOpen, true)
            : createRange(key, stop, true, upperOpen)
        );
      });
  }
  return page(ctx.range);
}

export function isPlainKeyRange(
  ctx: CollectionContext,
  ignoreLimitFilter?: boolean
) {
  return (
    !(ctx.filter || ctx.algorithm || ctx.or) &&
    (ignoreLimitFilter ? ctx.justLimit : !ctx.replayFilter)
  );
}

export function addFilter(ctx: CollectionContext, fn: Function) {
  addFilterFactory(ctx, () => fn);
}

// Cursor filters may have state. Create a fresh instance for each execution.
export function addFilterFactory(
  ctx: CollectionContext,
  create: () => Function
) {
  const previous = ctx.filter;
  ctx.filter = previous ? () => combine(previous(), create()) : create;
}

export function addReplayFilter(
  ctx: CollectionContext,
  factory,
  isLimitFilter?
) {
  var curr = ctx.replayFilter;
  ctx.replayFilter = curr ? () => combine(curr(), factory()) : factory;
  ctx.justLimit = isLimitFilter && !curr;
}

export function addMatchFilter(ctx: CollectionContext, fn) {
  ctx.isMatch = combine(ctx.isMatch, fn);
}

export function getIndexOrStore(
  ctx: CollectionContext,
  coreSchema: DBCoreTableSchema
) {
  // TODO: Rewrite this. No need to know ctx.isPrimKey. ctx.index should hold the keypath.
  // Still, throw if not found!
  if (ctx.isPrimKey) return coreSchema.primaryKey;
  const index = coreSchema.getIndexByKeyPath(ctx.index);
  if (!index)
    throw new exceptions.Schema(
      'KeyPath ' +
        ctx.index +
        ' on object store ' +
        coreSchema.name +
        ' is not indexed'
    );
  return index;
}

export function openCursor(
  ctx: CollectionContext,
  coreTable: DBCoreTable,
  trans: DBCoreTransaction
) {
  const index = getIndexOrStore(ctx, coreTable.schema);
  return coreTable.openCursor({
    trans,
    values: !ctx.keysOnly,
    reverse: ctx.dir === 'prev',
    unique: !!ctx.unique,
    query: {
      index,
      range: ctx.range,
    },
  });
}

// IndexedDB keys compare by type and value. Preserve array boundaries and
// use byte contents for binary keys, including typed array subviews.
export function keyIdentity(key: any): string | number {
  if (typeof key === 'number') return key;
  if (typeof key === 'string') return 's' + key;
  if (Array.isArray(key)) {
    return (
      'a' +
      key
        .map((k) => {
          const part = typeof k === 'number' ? 'n' + k : String(keyIdentity(k));
          return part.length + ':' + part;
        })
        .join('')
    );
  }
  if (toStringTag(key) === 'Date') return 'd' + key.getTime();
  const bytes = ArrayBuffer.isView(key)
    ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
    : new Uint8Array(key);
  return 'b' + bytes.join(',');
}

export function iter(
  ctx: CollectionContext,
  fn: (item, cursor: DBCoreCursor, advance: Function) => void,
  coreTrans: DBCoreTransaction,
  coreTable: DBCoreTable
): Promise<any> {
  const filter = combine(ctx.filter?.(), ctx.replayFilter?.());
  const algorithm = ctx.algorithm?.(ctx.dir);
  if (!ctx.or) {
    return iterate(
      openCursor(ctx, coreTable, coreTrans),
      combine(algorithm, filter),
      fn,
      !ctx.keysOnly && ctx.valueMapper
    );
  } else {
    const set = new Set<string | number>();

    const union = (item: any, cursor: DBCoreCursor, advance) => {
      if (
        !filter ||
        filter(
          cursor,
          advance,
          (result) => cursor.stop(result),
          (err) => cursor.fail(err)
        )
      ) {
        const key = keyIdentity(cursor.primaryKey);
        if (!set.has(key)) {
          set.add(key);
          fn(item, cursor, advance);
        }
      }
    };

    return Promise.all([
      ctx.or._iterate(union, coreTrans),
      iterate(
        openCursor(ctx, coreTable, coreTrans),
        algorithm,
        union,
        !ctx.keysOnly && ctx.valueMapper
      ),
    ]);
  }
}

function iterate(
  cursorPromise: Promise<DBCoreCursor>,
  filter,
  fn,
  valueMapper
): Promise<any> {
  // Apply valueMapper (hook('reading') or mappped class)
  var mappedFn = valueMapper ? (x, c, a) => fn(valueMapper(x), c, a) : fn;
  // Wrap fn with PSD and microtick stuff from Promise.
  var wrappedFn = wrap(mappedFn);

  return cursorPromise.then((cursor) => {
    if (cursor) {
      return cursor.start(() => {
        var c = () => cursor.continue();
        if (
          !filter ||
          filter(
            cursor,
            (advancer) => (c = advancer),
            (val) => {
              cursor.stop(val);
              c = nop;
            },
            (e) => {
              cursor.fail(e);
              c = nop;
            }
          )
        )
          wrappedFn(cursor.value, cursor, (advancer) => (c = advancer));
        c();
      });
    }
  });
}
