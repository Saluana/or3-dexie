import type { Dexie } from './types/dexie';
import type { DexieOptions } from './types/dexie-constructor';
import type { openTable, openResident } from './types/resident';
import type { openPaged } from './types/paged';

export * from './types/resident';
export * from './types/paged';

declare const LabDexie: {
  new (name: string, options?: DexieOptions & { groupCommit?: boolean }): Dexie;
  openTable: typeof openTable;
  openResident: typeof openResident;
  openPaged: typeof openPaged;
};
export default LabDexie;
