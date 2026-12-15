import { WhereClause as IWhereClause } from '../../public/types/where-clause';
import { Collection } from '../collection';
import { Table } from '../table';
import { IndexableType } from '../../public/types/indexable-type';
import {
  emptyCollection,
  fail,
  addIgnoreCaseAlgorithm,
  createRange,
  rangeEqual,
} from './where-clause-helpers';
import {
  INVALID_KEY_ARGUMENT,
  STRING_EXPECTED,
  maxString,
  minKey,
} from '../../globals/constants';
import { getArrayOf, NO_CHAR_ARRAY } from '../../functions/utils';
import { exceptions } from '../../errors';
import { Dexie } from '../dexie';
import { Collection as ICollection } from '../../public/types/collection';

/** class WhereClause
 *
 * https://dexie.org/docs/WhereClause/WhereClause
 */
export class WhereClause implements IWhereClause {
  db: Dexie;
  _IDBKeyRange: typeof IDBKeyRange;
  _ctx: {
    table: Table;
    index: string;
    or: Collection;
  };
  _cmp: (a: IndexableType, b: IndexableType) => number;
  _ascending: (a: IndexableType, b: IndexableType) => number;
  _descending: (a: IndexableType, b: IndexableType) => number;
  _min: (a: IndexableType, b: IndexableType) => IndexableType;
  _max: (a: IndexableType, b: IndexableType) => IndexableType;

  get Collection() {
    return this._ctx.table.db.Collection;
  }

  /** WhereClause.between()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.between()
   *
   **/
  between(
    lower: IndexableType,
    upper: IndexableType,
    includeLower?: boolean,
    includeUpper?: boolean
  ) {
    includeLower = includeLower !== false; // Default to true
    includeUpper = includeUpper === true; // Default to false
    try {
      if (
        this._cmp(lower, upper) > 0 ||
        (this._cmp(lower, upper) === 0 &&
          (includeLower || includeUpper) &&
          !(includeLower && includeUpper))
      )
        return emptyCollection(this); // Workaround for idiotic W3C Specification that DataError must be thrown if lower > upper. The natural result would be to return an empty collection.
      return new this.Collection(this, () =>
        createRange(lower, upper, !includeLower, !includeUpper)
      );
    } catch (e) {
      return fail(this, INVALID_KEY_ARGUMENT);
    }
  }

  /** WhereClause.equals()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.equals()
   *
   **/
  equals(value: IndexableType) {
    if (value == null) return fail(this, INVALID_KEY_ARGUMENT);
    return new this.Collection(this, () => rangeEqual(value)) as ICollection;
  }

  /** WhereClause.above()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.above()
   *
   **/
  above(value: IndexableType) {
    if (value == null) return fail(this, INVALID_KEY_ARGUMENT);
    return new this.Collection(this, () => createRange(value, undefined, true));
  }

  /** WhereClause.aboveOrEqual()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.aboveOrEqual()
   *
   **/
  aboveOrEqual(value: IndexableType) {
    if (value == null) return fail(this, INVALID_KEY_ARGUMENT);
    return new this.Collection(this, () =>
      createRange(value, undefined, false)
    );
  }

  /** WhereClause.below()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.below()
   *
   **/
  below(value: IndexableType) {
    if (value == null) return fail(this, INVALID_KEY_ARGUMENT);
    return new this.Collection(this, () =>
      createRange(undefined, value, false, true)
    );
  }

  /** WhereClause.belowOrEqual()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.belowOrEqual()
   *
   **/
  belowOrEqual(value: IndexableType) {
    if (value == null) return fail(this, INVALID_KEY_ARGUMENT);
    return new this.Collection(this, () => createRange(undefined, value));
  }

  /** WhereClause.startsWith()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.startsWith()
   *
   **/
  startsWith(str: string) {
    if (typeof str !== 'string') return fail(this, STRING_EXPECTED);
    return this.between(str, str + maxString, true, true);
  }

  /** WhereClause.startsWithIgnoreCase()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.startsWithIgnoreCase()
   *
   **/
  startsWithIgnoreCase(str: string) {
    if (str === '') return this.startsWith(str);
    return addIgnoreCaseAlgorithm(
      this,
      (x, a) => x.indexOf(a[0]) === 0,
      [str],
      maxString
    );
  }

  /** WhereClause.equalsIgnoreCase()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.equalsIgnoreCase()
   *
   **/
  equalsIgnoreCase(str: string) {
    return addIgnoreCaseAlgorithm(this, (x, a) => x === a[0], [str], '');
  }

  /** WhereClause.anyOfIgnoreCase()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.anyOfIgnoreCase()
   *
   **/
  anyOfIgnoreCase(...values: string[]): Collection;
  anyOfIgnoreCase(values: string[]): Collection;
  anyOfIgnoreCase() {
    var set = getArrayOf.apply(NO_CHAR_ARRAY, arguments);
    if (set.length === 0) return emptyCollection(this);
    return addIgnoreCaseAlgorithm(this, (x, a) => a.indexOf(x) !== -1, set, '');
  }

  /** WhereClause.startsWithAnyOfIgnoreCase()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.startsWithAnyOfIgnoreCase()
   *
   **/
  startsWithAnyOfIgnoreCase(...values: string[]): Collection;
  startsWithAnyOfIgnoreCase(values: string[]): Collection;
  startsWithAnyOfIgnoreCase() {
    var set = getArrayOf.apply(NO_CHAR_ARRAY, arguments);
    if (set.length === 0) return emptyCollection(this);
    return addIgnoreCaseAlgorithm(
      this,
      (x, a) => a.some((n) => x.indexOf(n) === 0),
      set,
      maxString
    );
  }

  /** WhereClause.anyOf()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.anyOf()
   *
   **/
  anyOf(...values: string[]): Collection;
  anyOf(values: string[]): Collection;
  anyOf() {
    const set = getArrayOf.apply(NO_CHAR_ARRAY, arguments);
    const compare = this._cmp;
    try {
      set.sort(compare);
    } catch (e) {
      return fail(this, INVALID_KEY_ARGUMENT);
    }
    if (set.length === 0) return emptyCollection(this);
    const c = new this.Collection(this, () =>
      createRange(set[0], set[set.length - 1])
    );

    c._ctx.algorithm = (direction) => {
      const forward = direction === 'next';
      const cmpKey = forward ? this._ascending : this._descending;
      let i = forward ? 0 : set.length - 1;
      return (cursor, advance, resolve) => {
        const key = cursor.key;
        while (cmpKey(key, set[i]) > 0) {
          i += forward ? 1 : -1;
          if (i < 0 || i === set.length) {
            advance(resolve);
            return false;
          }
        }
        if (cmpKey(key, set[i]) === 0) return true;
        advance(() => cursor.continue(set[i]));
        return false;
      };
    };
    // Cap fan-out on sparse lists. Index equality ranges must be unique.
    if (set.length <= 32 && set.every((key) => compare(key, key) === 0)) {
      c._ctx.batchRanges = set
        .filter((key, j) => !j || compare(key, set[j - 1]) !== 0)
        .map(rangeEqual);
      c._ctx.batchAlgorithm = c._ctx.algorithm;
    }
    return c;
  }

  /** WhereClause.notEqual()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.notEqual()
   *
   **/
  notEqual(value: IndexableType) {
    return this.inAnyRange(
      [
        [minKey, value],
        [value, this.db._maxKey],
      ],
      { includeLowers: false, includeUppers: false }
    );
  }

  /** WhereClause.noneOf()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.noneOf()
   *
   **/
  noneOf(...values: string[]): Collection;
  noneOf(values: string[]): Collection;
  noneOf() {
    const set = getArrayOf.apply(NO_CHAR_ARRAY, arguments);
    if (set.length === 0) return new this.Collection(this); // Return entire collection.
    try {
      set.sort(this._ascending);
    } catch (e) {
      return fail(this, INVALID_KEY_ARGUMENT);
    }
    // Transform ["a","b","c"] to a set of ranges for between/above/below: [[minKey,"a"], ["a","b"], ["b","c"], ["c",maxKey]]
    const ranges = set.map((val, i) => [i ? set[i - 1] : minKey, val]);
    ranges.push([set[set.length - 1], this.db._maxKey]);
    return this.inAnyRange(ranges, {
      includeLowers: false,
      includeUppers: false,
    });
  }

  /** WhereClause.inAnyRange()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.inAnyRange()
   *
   **/
  inAnyRange(
    ranges: ReadonlyArray<{ 0: IndexableType; 1: IndexableType }>,
    options?: { includeLowers?: boolean; includeUppers?: boolean }
  ) {
    const cmp = this._cmp,
      ascending = this._ascending,
      max = this._max;

    if (ranges.length === 0) return emptyCollection(this);
    if (
      !ranges.every(
        (range) =>
          range[0] !== undefined &&
          range[1] !== undefined &&
          ascending(range[0], range[1]) <= 0
      )
    ) {
      return fail(
        this,
        'First argument to inAnyRange() must be an Array of two-value Arrays [lower,upper] where upper must not be lower than lower',
        exceptions.InvalidArgument
      );
    }
    const includeLowers = !options || options.includeLowers !== false; // Default to true
    const includeUppers = options && options.includeUppers === true; // Default to false

    function rangeSorter(a, b) {
      return ascending(a[0], b[0]);
    }
    let set: IndexableType[][];
    try {
      // Sort once, then sweep. Copy endpoints so the caller's arrays stay intact.
      const sorted = ranges.map((r) => [r[0], r[1]]).sort(rangeSorter);
      set = [];
      for (const pair of sorted) {
        const previous = set[set.length - 1];
        if (
          previous &&
          (cmp(pair[0], previous[1]) < 0 ||
            (includeUppers && includeLowers && cmp(pair[0], previous[1]) === 0))
        ) {
          previous[1] = max(previous[1], pair[1]);
        } else {
          set.push(pair);
        }
      }
    } catch (ex) {
      return fail(this, INVALID_KEY_ARGUMENT);
    }
    const c = new this.Collection(this, () =>
      createRange(
        set[0][0],
        set[set.length - 1][1],
        !includeLowers,
        !includeUppers
      )
    );
    c._ctx.algorithm = (direction) => {
      const forward = direction === 'next';
      let i = forward ? 0 : set.length - 1;
      return (cursor, advance, resolve) => {
        const key = cursor.key;
        while (i >= 0 && i < set.length) {
          const [lo, hi] = set[i];
          const lower = cmp(key, lo);
          const upper = cmp(key, hi);
          const before = lower < 0 || (!includeLowers && lower === 0);
          const after = upper > 0 || (!includeUppers && upper === 0);
          if (forward ? after : before) {
            i += forward ? 1 : -1;
            continue;
          }
          if (!before && !after) return true;
          if (lower !== 0 && upper !== 0)
            advance(() => cursor.continue(forward ? lo : hi));
          return false;
        }
        advance(resolve);
        return false;
      };
    };
    if (set.length <= 32 && set.every(([lo, hi]) => cmp(lo, hi) < 0)) {
      c._ctx.batchRanges = set.map(([lo, hi]) =>
        createRange(lo, hi, !includeLowers, !includeUppers)
      );
      c._ctx.batchAlgorithm = c._ctx.algorithm;
    }
    return c;
  }

  /** WhereClause.startsWithAnyOf()
   *
   * https://dexie.org/docs/WhereClause/WhereClause.startsWithAnyOf()
   *
   **/
  startsWithAnyOf(...prefixes: string[]): Collection;
  startsWithAnyOf(prefixes: string[]): Collection;
  startsWithAnyOf() {
    const set = getArrayOf.apply(NO_CHAR_ARRAY, arguments);

    if (!set.every((s) => typeof s === 'string')) {
      return fail(this, 'startsWithAnyOf() only works with strings');
    }
    if (set.length === 0) return emptyCollection(this);

    return this.inAnyRange(set.map((str: string) => [str, str + maxString]));
  }
}
