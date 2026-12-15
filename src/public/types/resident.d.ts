export interface ResidentRecord {
  id: string | number;
}

export interface ResidentOptions {
  /** true groups consecutive puts. 'writes' also groups bulk puts and runs of deletes.
   *  Operations in a group commit or fail together. Defaults to 'writes'.
   *  Set false for independent commits. */
  groupCommit?: boolean | 'writes';
}

export interface ResidentTransaction<T extends ResidentRecord> {
  get(id: T['id']): Promise<T | undefined>;
  bulkGet(ids: readonly T['id'][]): Promise<(T | undefined)[]>;
  toArray(): Promise<T[]>;
  put(record: T): Promise<T['id']>;
  bulkPut(records: readonly T[]): Promise<T['id'] | undefined>;
  delete(id: T['id']): Promise<void>;
  bulkDelete(ids: readonly T['id'][]): Promise<void>;
  clear(): Promise<void>;
}

export type ResidentSnapshot<T> = T extends object
  ? { readonly [K in keyof T]: ResidentSnapshot<T[K]> }
  : T;

export interface ResidentTable<
  T extends ResidentRecord,
> extends ResidentTransaction<T> {
  /** Immutable, shared snapshots of plain records and arrays. Mutable built-ins reject. */
  getSnapshot(id: T['id']): Promise<ResidentSnapshot<T> | undefined>;
  snapshot(): Promise<readonly ResidentSnapshot<T>[]>;
  /** Visit independent copies in ascending key order. The callback is synchronous. */
  each(visitor: (row: T) => void): Promise<void>;
  /** Use the supplied handle exclusively inside this callback. Throw to roll back. */
  transaction<R>(
    fn: (tx: ResidentTransaction<T>) => R | PromiseLike<R>
  ): Promise<R>;
  checkpoint(): Promise<void>;
  stats(): Promise<{
    size: number;
    logged: number;
    pageCount: number;
    checkpoints: number;
  }>;
  close(): Promise<void>;
}

/** Experimental single-owner table backed by a separate IndexedDB journal. */
export function openResident<
  T extends ResidentRecord = ResidentRecord & Record<string, unknown>,
>(name: string, options?: ResidentOptions): Promise<ResidentTable<T>>;

/** Standalone table with automatic paging, grouped commits and a lazy memory mirror. */
export type AutomaticTable<T extends ResidentRecord> = Omit<
  ResidentTable<T>,
  'stats' | 'checkpoint'
>;
export function openTable<
  T extends ResidentRecord = ResidentRecord & Record<string, unknown>,
>(name: string, options?: ResidentOptions): Promise<AutomaticTable<T>>;
