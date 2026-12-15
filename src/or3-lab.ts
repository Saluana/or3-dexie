// Test-only entry point. Never install experimental defaults on the package
// constructor or add storage-specific helpers to the public Dexie API.
import Dexie from './index';
import { openTable, openResident } from './resident';
import { openPaged } from './paged';
import { enableLabGrouping } from './functions/temp-transaction';

enableLabGrouping();
Object.assign(Dexie, { openTable, openResident, openPaged });

export * from './index';
export { openTable, openResident, openPaged };
export default Dexie;
