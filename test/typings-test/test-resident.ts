import { openResident, ResidentTable } from '../../dist/dexie';

interface Message {
  id: number;
  text: string;
}

async function testResident() {
  const table: ResidentTable<Message> = await openResident<Message>('messages', {
    groupCommit: true,
  });
  const id: number = await table.put({ id: 1, text: 'hello' });
  const found: Message | undefined = await table.transaction(async tx => {
    const [row] = await tx.bulkGet([id]);
    return row;
  });
  // @ts-expect-error Message primary keys are numeric.
  await table.get('1');
  // @ts-expect-error Values must match Message.
  await table.bulkPut([{ id }]);
  await table.close();
}
