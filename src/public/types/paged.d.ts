/** Experimental, separate IndexedDB layout for nonnegative safe integer IDs. */
export interface PagedTable<T extends { id: number }> {
  get(id: number): Promise<T | undefined>;
  put(row: T): Promise<number>;
  bulkPut(rows: readonly T[]): Promise<number | undefined>;
  toArray(): Promise<T[]>;
  clear(): Promise<void>;
  close(): void;
}
export function openPaged<
  T extends { id: number } = { id: number } & Record<string, unknown>,
>(name: string): Promise<PagedTable<T>>;
