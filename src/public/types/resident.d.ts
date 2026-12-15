export interface ResidentRecord {
  id: string | number;
}

export interface ResidentOptions {
  /** Pending consecutive puts can share a single atomic commit. Off by default. */
  groupCommit?: boolean;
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

export interface ResidentTable<
  T extends ResidentRecord,
> extends ResidentTransaction<T> {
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
