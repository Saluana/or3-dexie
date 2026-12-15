import { openResident } from './fork.mjs';
// Keep the key distribution and total table size fixed as the number of
// writes per transaction grows. Each round replaces the full text payload.
export default async function scale(Stock, Fast, rows, rounds) {
  if (rows !== 10000 || rounds % 2 !== 1)
    throw Error('Run with ROWS=10000 and odd rounds');
  const db = new Stock('write-size', { chromeTransactionDurability: 'strict' });
  db.version(1).stores({ items: 'id' });
  const resident = await openResident('write-size');
  let seed = 423;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const keys = Array.from({ length: rows }, (_, id) => id);
  for (let i = rows - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }
  function make(n, round) {
    return keys.slice(0, n).map((id) => ({
      id,
      channel: Math.floor(random() * 100),
      revision: round,
      body: Array.from({ length: 10 }, () =>
        random().toString(36).slice(2),
      ).join(''),
    }));
  }
  const init = make(rows, -1);
  await db.items.bulkPut(init);
  await resident.bulkPut(init);
  const results = [];
  const operations = [
    (data) =>
      db.transaction('rw', db.items, async () => {
        for (const item of data) await db.items.put(item);
      }),
    (data) =>
      resident.transaction(async (tx) => {
        for (const item of data) await tx.put(item);
      }),
    (data) => db.items.bulkPut(data),
    (data) => resident.bulkPut(data),
  ];
  for (const n of [10, 100, 1000, 3000, 6000]) {
    const samples = operations.map(() => []);
    for (let i = 0; i <= rounds; i++) {
      const perRow = make(n, 2 * i),
        bulk = make(n, 2 * i + 1);
      const inputs = [perRow, perRow, bulk, bulk];
      for (let j = 0; j < operations.length; j++) {
        const k = (i + j) % operations.length;
        const data = inputs[k];
        const start = performance.now();
        await operations[k](data);
        const ms = performance.now() - start;
        if (i) samples[k].push(ms);
        const table = k % 2 ? resident : db.items;
        if (
          JSON.stringify(await table.bulkGet(keys.slice(0, n))) !==
          JSON.stringify(data)
        )
          throw Error('incorrect write ' + n + '/' + k);
      }
    }
    const [stockTx, residentTx, stockBulk, residentBulk] = samples.map(
      (v) => v.slice().sort((a, b) => a - b)[Math.floor(v.length / 2)],
    );
    console.log(
      n,
      ...[
        stockTx,
        residentTx,
        stockTx / residentTx,
        stockBulk,
        residentBulk,
        stockBulk / residentBulk,
      ].map((v) => v.toFixed(2)),
    );
    results.push({
      n,
      stockTx,
      residentTx,
      stockBulk,
      residentBulk,
      txGain: stockTx / residentTx,
      bulkGain: stockBulk / residentBulk,
      samples,
    });
  }
  const stats = await resident.stats();
  const snapshot = JSON.stringify(await resident.toArray());
  await resident.close();
  const reopened = await openResident('write-size');
  if (snapshot !== JSON.stringify(await reopened.toArray()))
    throw Error('failed replay');
  await reopened.close();
  db.close();
  return { rows, rounds, stats, results };
}
