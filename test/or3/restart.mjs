import { launch } from './durable-browser.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const rounds = Number(process.env.ROUNDS || 7);
if (!Number.isInteger(rounds) || rounds < 1 || !(rounds % 2))
  throw Error('Use an odd number of rounds');
const profile = await mkdtemp(join(tmpdir(), 'dexie-restart-'));
const labels = ['stock', 'resident', 'paged', 'native'];
const samples = labels.map(() => []),
  opens = labels.map(() => []);
let active;
try {
  active = await launch(profile);
  const chromium = active.context.browser().version();
  await active.page.evaluate(async () => {
    const data = Array.from({ length: 10000 }, (_, id) => ({
      id,
      channel: id % 10,
      body: 'Message ' + id + ' ' + 'x'.repeat(96),
    }));
    for (const open of openers) {
      const t = await open();
      await t.table.bulkPut(data);
      await t.close();
    }
  });
  await active.context.close();
  // Only one database is opened in each browser process so the first
  // storage access always belongs to the timed operation.
  for (let i = 0; i < rounds; i++) {
    for (let n = 0; n < labels.length; n++) {
      const k = (n + i) % labels.length;
      active = await launch(profile);
      const id = (i * 1217 + 27) % 10000;
      const res = await active.page.evaluate(
        async ({ id, k }) => {
          async function native() {
            const db = await new Promise((resolve, reject) => {
              const req = indexedDB.open('stock');
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            return {
              close: () => db.close(),
              table: {
                get: (key) =>
                  new Promise((resolve, reject) => {
                    const req = db
                      .transaction('rows')
                      .objectStore('rows')
                      .get(key);
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                  }),
              },
            };
          }
          const open = k === 3 ? native : openers[k];
          const start = performance.now();
          const t = await open();
          const opened = performance.now() - start;
          const row = await t.table.get(id);
          const elapsed = performance.now() - start;
          await t.close();
          if (
            row.id !== id ||
            row.channel !== id % 10 ||
            row.body !== 'Message ' + id + ' ' + 'x'.repeat(96)
          )
            throw Error('incorrect persisted row');
          return { opened, elapsed };
        },
        { id, k },
      );
      samples[k].push(res.elapsed);
      opens[k].push(res.opened);
      await active.context.close();
    }
  }
  const median = (a) => a.slice().sort((x, y) => x - y)[(rounds - 1) / 2];
  const result = {
    chromium,
    rounds,
    labels,
    samples,
    opens,
    medians: samples.map(median),
    openMedians: opens.map(median),
  };
  console.log('Fresh process medians', result.medians, result.openMedians);
  await writeFile('restart.json', JSON.stringify(result, null, 2) + '\n');
} finally {
  await active?.context.close();
  await rm(profile, { recursive: true, force: true });
}
