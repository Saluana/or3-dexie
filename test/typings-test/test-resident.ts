import {
  openResident,
  ResidentTable,
  openPaged,
  PagedTable,
} from '../../src/public/or3-lab';

interface Message {
  id: number;
  text: string;
}

async function testResident() {
  const table: ResidentTable<Message> = await openResident<Message>(
    'messages',
    {
      groupCommit: 'writes',
    }
  );
  const id: number = await table.put({ id: 1, text: 'hello' });
  const found: Message | undefined = await table.transaction(async (tx) => {
    const [row] = await tx.bulkGet([id]);
    return row;
  });
  // @ts-expect-error Message primary keys are numeric.
  await table.get('1');
  // @ts-expect-error Values must match Message.
  await table.bulkPut([{ id }]);
  await table.each((row) => {
    row.text = 'copy';
  });
  const snapshot = await table.snapshot();
  // @ts-expect-error Snapshot arrays are read-only.
  snapshot.pop();
  const saved = await table.getSnapshot(id);
  if (saved) {
    // @ts-expect-error Shared records are read-only.
    saved.text = 'changed';
  }
  await table.close();
}

async function testPaged() {
  const table: PagedTable<Message> = await openPaged<Message>('pages');
  const id: number = await table.put({ id: 1, text: 'hello' });
  const result: Message | undefined = await table.get(id);
  const last: number | undefined = await table.bulkPut([]);
  // @ts-expect-error Page keys are nonnegative safe integers.
  await table.get('1');
  // @ts-expect-error Must supply a complete record.
  await table.bulkPut([{ id }]);
  await table.clear();
  table.close();
}

import Dexie, { AutomaticTable, openTable } from '../../src/public/or3-lab';
async function testDefaults() {
  const auto: AutomaticTable<Message> =
    await Dexie.openTable<Message>('default');
  await auto.put({ id: 1, text: 'hello' });
  const item: Message | undefined = await auto.get(1);
  const rows = await auto.snapshot();
  // @ts-expect-error Automatic snapshots cannot be edited.
  rows[0].text = 'invalid';
  await auto.close();
  const named = await openTable<Message>('default', { groupCommit: false });
  await named.close();
  const db = new Dexie('normal', { groupCommit: false });
  db.close();
}
