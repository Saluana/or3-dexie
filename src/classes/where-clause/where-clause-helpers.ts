import { WhereClause } from './where-clause';
import { Collection } from '../collection';
import { STRING_EXPECTED } from '../../globals/constants';
import {
  simpleCompare,
  simpleCompareReverse,
} from '../../functions/compare-functions';
import { IndexableType } from '../../public';
import { DBCoreKeyRange, DBCoreRangeType } from '../../public/types/dbcore';

export function fail(
  collectionOrWhereClause: Collection | WhereClause,
  err,
  T?
) {
  var collection =
    collectionOrWhereClause instanceof WhereClause
      ? new collectionOrWhereClause.Collection(collectionOrWhereClause)
      : collectionOrWhereClause;

  collection._ctx.error = T ? new T(err) : new TypeError(err);
  return collection;
}

export function emptyCollection(whereClause: WhereClause) {
  // Use a filtering algorithm rather than .limit(0). A .limit() registers a
  // replayFilter on the resulting collection, and when an empty collection is
  // the outermost clause of an or()-chain, that replayFilter is applied to the
  // entire union (see iter() in collection-helpers) and silently empties the
  // whole result. An algorithm only filters this collection's own cursor and
  // therefore leaves the other or()-branches untouched. See issue #1607.
  const collection = new whereClause.Collection(whereClause, () =>
    rangeEqual('')
  );
  collection._addAlgorithm(() => false);
  return collection;
}

export function upperFactory(dir: 'next' | 'prev') {
  return dir === 'next'
    ? (s: string) => s.toUpperCase()
    : (s: string) => s.toLowerCase();
}

export function lowerFactory(dir: 'next' | 'prev') {
  return dir === 'next'
    ? (s: string) => s.toLowerCase()
    : (s: string) => s.toUpperCase();
}

export function nextCasing(key, lowerKey, upperNeedle, lowerNeedle, cmp, dir) {
  var length = Math.min(key.length, lowerNeedle.length);
  var llp = -1;
  for (var i = 0; i < length; ++i) {
    var lwrKeyChar = lowerKey[i];
    if (lwrKeyChar !== lowerNeedle[i]) {
      if (cmp(key[i], upperNeedle[i]) < 0)
        return key.substr(0, i) + upperNeedle[i] + upperNeedle.substr(i + 1);
      if (cmp(key[i], lowerNeedle[i]) < 0)
        return key.substr(0, i) + lowerNeedle[i] + upperNeedle.substr(i + 1);
      if (llp >= 0)
        return key.substr(0, llp) + lowerKey[llp] + upperNeedle.substr(llp + 1);
      return null;
    }
    if (cmp(key[i], lwrKeyChar) < 0) llp = i;
  }
  if (length < lowerNeedle.length && dir === 'next')
    return key + upperNeedle.substr(key.length);
  if (length < key.length && dir === 'prev')
    return key.substr(0, upperNeedle.length);
  return llp < 0
    ? null
    : key.substr(0, llp) + lowerNeedle[llp] + upperNeedle.substr(llp + 1);
}

export function addIgnoreCaseAlgorithm(
  whereClause: WhereClause,
  match,
  needles,
  suffix
) {
  if (!needles.every((s) => typeof s === 'string'))
    return fail(whereClause, STRING_EXPECTED);
  const needlesLen = needles.length;
  function prepare(dir: 'next' | 'prev') {
    const upper = upperFactory(dir);
    const lower = lowerFactory(dir);
    const compare = dir === 'next' ? simpleCompare : simpleCompareReverse;
    const bounds = needles
      .map((needle) => ({ lower: lower(needle), upper: upper(needle) }))
      .sort((a, b) => compare(a.lower, b.lower));
    return {
      upperNeedles: bounds.map((b) => b.upper),
      lowerNeedles: bounds.map((b) => b.lower),
      lower,
      compare,
    };
  }
  const forward = prepare('next');
  const c = new whereClause.Collection(whereClause, () =>
    createRange(
      forward.upperNeedles[0],
      forward.lowerNeedles[needlesLen - 1] + suffix
    )
  );
  c._ctx.algorithm = (direction) => {
    const { upperNeedles, lowerNeedles, lower, compare } =
      direction === 'next' ? forward : prepare(direction);
    const nextKeySuffix = direction === 'next' ? '' : suffix;
    let firstPossibleNeedle = 0;
    return (cursor, advance, resolve) => {
      var key = cursor.key;
      if (typeof key !== 'string') return false;
      var lowerKey = lower(key);
      if (match(lowerKey, lowerNeedles, firstPossibleNeedle)) {
        return true;
      } else {
        var lowestPossibleCasing = null;
        for (var i = firstPossibleNeedle; i < needlesLen; ++i) {
          var casing = nextCasing(
            key,
            lowerKey,
            upperNeedles[i],
            lowerNeedles[i],
            compare,
            direction
          );
          if (casing === null && lowestPossibleCasing === null)
            firstPossibleNeedle = i + 1;
          else if (
            lowestPossibleCasing === null ||
            compare(lowestPossibleCasing, casing) > 0
          ) {
            lowestPossibleCasing = casing;
          }
        }
        if (lowestPossibleCasing !== null) {
          advance(function () {
            cursor.continue(lowestPossibleCasing + nextKeySuffix);
          });
        } else {
          advance(resolve);
        }
        return false;
      }
    };
  };
  return c;
}

export function createRange(
  lower: IndexableType,
  upper: IndexableType,
  lowerOpen?: boolean,
  upperOpen?: boolean
): DBCoreKeyRange {
  return {
    type: DBCoreRangeType.Range,
    lower,
    upper,
    lowerOpen,
    upperOpen,
  };
}

export function rangeEqual(value: IndexableType): DBCoreKeyRange {
  return {
    type: DBCoreRangeType.Equal,
    lower: value,
    upper: value,
  };
}
