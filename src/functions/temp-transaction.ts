import { PSD, rejection, newScope } from '../helpers/promise';
import { standardCores } from '../classes/dexie/generate-middleware-stacks';
import { errnames, exceptions } from '../errors';
import { mirror, nop } from './chaining-functions';
import { Transaction } from '../classes/transaction';
import { Dexie } from '../classes/dexie';

// Reuse only adjacent, synchronously queued native requests. There is
// no delayed flush: each call still runs its own middleware and issues
// its IDB requests before returning. All writes await the same completion.
interface Group {
  trans: Transaction;
  rows: number;
  shared: boolean;
}
let pending: Group | undefined;

// Only the isolated lab bundle enables grouping. Even adjacent calls may
// have an intervening raw IDB transaction or fail at commit independently.
let labGrouping = false;
export function enableLabGrouping() {
  labGrouping = true;
}

function canGroup(db: Dexie, name: string, rows: number) {
  if (
    !rows ||
    rows > 4096 ||
    (db._options as { groupCommit?: boolean }).groupCommit === false ||
    PSD.trans ||
    PSD.subscr ||
    db._vip ||
    !db._state.openComplete ||
    !standardCores.has(db.core) ||
    typeof queueMicrotask !== 'function'
  )
    return false;
  const table = db._allTables[name];
  return (
    table &&
    !table.schema.yProps &&
    table.hook.reading.fire === mirror &&
    table.hook.creating.fire === nop &&
    table.hook.updating.fire === nop &&
    table.hook.deleting.fire === nop
  );
}

/* Generate a temporary transaction when db operations are done outside a transaction scope.
 */
export function tempTransaction(
  db: Dexie,
  mode: IDBTransactionMode,
  storeNames: string[],
  fn: (resolve, reject, trans: Transaction) => any,
  rows = 0
) {
  // Only synchronous point operations pass a nonzero row count.
  if (!db.idbdb || (!db._state.openComplete && !PSD.letThrough && !db._vip)) {
    pending = undefined;
    if (db._state.openComplete) {
      // db.idbdb is falsy but openComplete is true. Must have been an exception durin open.
      // Don't wait for openComplete as it would lead to infinite loop.
      return rejection(new exceptions.DatabaseClosed(db._state.dbOpenError));
    }
    if (!db._state.isBeingOpened) {
      if (!db._state.autoOpen)
        return rejection(new exceptions.DatabaseClosed());
      db.open().catch(nop); // Open in background. If if fails, it will be catched by the final promise anyway.
    }
    return db._state.dbReadyPromise.then(() =>
      tempTransaction(db, mode, storeNames, fn, rows)
    );
  } else {
    const eligible = labGrouping && canGroup(db, storeNames[0], rows);
    let group =
      eligible &&
      pending &&
      pending.trans.db === db &&
      pending.trans.idbtrans.db === db.idbdb &&
      pending.trans.active &&
      pending.trans.mode === mode &&
      pending.trans.storeNames[0] === storeNames[0] &&
      pending.rows + rows <= 4096
        ? pending
        : undefined;
    pending = undefined;
    const trans =
      group?.trans || db._createTransaction(mode, storeNames, db._dbSchema);
    try {
      if (group) {
        group.rows += rows;
        group.shared = true;
      } else {
        trans.create();
        if (eligible) {
          group = { trans, rows, shared: false };
          queueMicrotask(() => {
            if (pending === group) pending = undefined;
          });
        }
      }
      db._state.PR1398_maxLoop = 3;
    } catch (ex) {
      if (
        ex.name === errnames.InvalidState &&
        db.isOpen() &&
        --db._state.PR1398_maxLoop > 0
      ) {
        console.warn('Dexie: Need to reopen db');
        db.close({ disableAutoOpen: false });
        return db
          .open()
          .then(() => tempTransaction(db, mode, storeNames, fn, rows));
      }
      return rejection(ex);
    }
    const operation = trans
      ._promise(mode, (resolve, reject) => {
        return newScope(() => {
          // OPTIMIZATION POSSIBLE? newScope() not needed because it's already done in _promise.
          PSD.trans = trans;
          return fn(resolve, reject, trans);
        });
      })
      .then((result) => {
        // Instead of resolving value directly, wait with resolving it until transaction has completed.
        // Otherwise the data would not be in the DB if requesting it in the then() operation.
        // Specifically, to ensure that the following expression will work:
        //
        //   db.friends.put({name: "Arne"}).then(function () {
        //       db.friends.where("name").equals("Arne").count(function(count) {
        //           assert (count === 1);
        //       });
        //   });
        //
        // Let shared transactions auto-commit so a later request's
        // preventDefault can still handle an individual constraint error.
        if (mode === 'readwrite' && !group?.shared)
          try {
            trans.idbtrans.commit();
          } catch {}
        return mode === 'readonly'
          ? result
          : trans._completion.then(() => result);
      });
    if (group) pending = group;
    return operation;
  }
}
