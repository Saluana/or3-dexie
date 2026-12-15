import { launch } from './durable-browser.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const profile = await mkdtemp(join(tmpdir(), 'or3-defaults-'));
let active;
try {
  active = await launch(profile);
  const chromium = active.context.browser().version();
  const results = await active.page.evaluate(async () => {
    const { default: Stock } = await import('/stock.mjs');
    const { default: Dexie } = await import('/package.mjs');
    const { openTable } = await import('/fork.mjs');
    const dbs = [Stock, Dexie].map((D, k) => {
      // Match the standalone table's strict durability on the two schema tables.
      const db = new D('defaults-' + k, {
        chromeTransactionDurability: 'strict',
      });
      db.version(1).stores({ items: 'id' });
      return db;
    });
    const name = 'defaults';
    let owner = await openTable(name);
    const tables = [dbs[0].items, dbs[1].items, owner];
    const data = Array.from({ length: 4000 }, (_, id) => ({
      id,
      text: 'Message ' + id,
      revision: 0,
    }));
    const keys = data.map((_, i) => (i * 37 + 91) % data.length);
    for (const table of tables) await table.bulkPut(data);
    const results = [];
    async function measure(name, run, prepare) {
      const samples = tables.map(() => []);
      for (let i = 0; i <= 7; i++) {
        const input = prepare?.(i),
          out = [];
        for (let j = 0; j < 3; j++) {
          const k = (j + i) % 3;
          const start = performance.now();
          out[k] = await run(tables[k], input, k);
          const elapsed = performance.now() - start;
          if (i) samples[k].push(elapsed);
        }
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        if (!same(out[0], out[1]) || !same(out[1], out[2]))
          throw Error(name + ' results');
        if (input) {
          for (const row of input) data[row.id] = row;
          for (const t of tables)
            if (!same(await t.toArray(), data)) throw Error(name + ' state');
        }
      }
      const ms = samples.map((s) => s.slice().sort((a, b) => a - b)[3]);
      console.log(name, ...ms);
      results.push({ name, ms, samples });
    }
    await measure(
      '512 concurrent puts',
      (t, input) => Promise.all(input.map((row) => t.put(row))),
      (i) => data.slice(0, 512).map((row) => ({ ...row, revision: i + 1 })),
    );
    await measure(
      '4000-row bulkPut',
      (t, input) => t.bulkPut(input),
      (i) => data.map((row) => ({ ...row, revision: i + 9 })),
    );
    await measure('4000 shuffled keys, warm', (t) => t.bulkGet(keys));
    await measure('Reopen and get one key', async (t, _, k) => {
      if (k === 2) {
        await owner.close();
        owner = tables[k] = await openTable(name);
      } else {
        dbs[k].close();
        await dbs[k].open();
        tables[k] = dbs[k].items;
      }
      return tables[k].get(2457);
    });
    if (JSON.stringify(await owner.toArray()) !== JSON.stringify(data))
      throw Error('replay');
    await owner.close();
    for (const db of dbs) db.close();
    return results;
  });
  await writeFile(
    'defaultbench.json',
    JSON.stringify(
      {
        chromium,
        columns: ['Dexie 4.4.7', 'new Dexie', 'Lab only: openTable'],
        results,
      },
      null,
      2,
    ) + '\n',
  );
} finally {
  await active?.context.close();
  await rm(profile, { recursive: true, force: true });
}
