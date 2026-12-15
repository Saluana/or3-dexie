import { openResident as before } from './stock.mjs';
import { openResident as after } from './fork.mjs';

export default async function benchmark(Old, New, rows, rounds) {
  if (
    rows !== 10000 ||
    !Number.isInteger(rounds) ||
    rounds < 1 ||
    rounds % 2 === 0
  )
    throw Error('Use 10000 rows and an odd number of rounds');
  const open = (k) =>
    [before, after][k]('journal-' + k, { groupCommit: 'writes' });
  const tables = await Promise.all([open(0), open(1)]);
  const data = Array.from({ length: rows }, (_, id) => ({
    id,
    channel: id % 10,
    body: 'Message ' + id + ' ' + 'x'.repeat(96),
  }));
  const ids = data.map((r) => r.id);
  const results = [];
  const equal = (a, b, label) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) throw Error(label);
  };
  for (const t of tables) await t.bulkPut(data);
  async function measure(name, fn, prepare, verify) {
    const samples = [[], []];
    for (let i = 0; i <= rounds; i++) {
      const input = prepare ? await prepare(i) : undefined;
      const outputs = [];
      for (const k of i % 2 ? [1, 0] : [0, 1]) {
        const start = performance.now();
        outputs[k] = await fn(tables[k], input, k);
        if (i) samples[k].push(performance.now() - start);
      }
      equal(...outputs, name);
      if (verify) for (const t of tables) await verify(t, input);
    }
    const [a, b] = samples.map(
      (t) => t.slice().sort((x, y) => x - y)[(rounds - 1) / 2],
    );
    console.log(name, a.toFixed(3), b.toFixed(3), (a / b).toFixed(2) + 'x');
    results.push({ name, before: a, after: b, speedup: a / b, samples });
  }
  const change = (n) => (i) =>
    data
      .slice(0, n)
      .map((r) => ({ ...r, body: r.body + ' revision ' + i + ' n ' + n }));
  const check = async (t, input) =>
    equal(await t.bulkGet(ids.slice(0, input.length)), input, 'write mismatch');
  await measure(
    '64 independent strict commits',
    async (t, input) => {
      for (const row of input) await t.put(row);
    },
    change(64),
    check,
  );
  await measure(
    '2048 concurrent puts',
    (t, input) => Promise.all(input.map((r) => t.put(r))),
    change(2048),
    check,
  );
  await measure(
    '10000-row bulkPut',
    (t, input) => t.bulkPut(input),
    change(rows),
    check,
  );
  await measure('10000-row bulkGet', (t) => t.bulkGet(ids));
  const scattered = Array.from(
    { length: 1000 },
    (_, i) => (i * 7919 + 123) % rows,
  );
  await measure('1000 scattered keys', (t) => t.bulkGet(scattered));
  await measure('10000-row each', async (t) => {
    const result = [];
    await t.each((row) => {
      result.push(row);
    });
    return result;
  });
  await measure(
    '100-row partial bulkPut',
    (t, input) => t.bulkPut(input),
    change(100),
    check,
  );
  // Start both implementations with the same compact journal. The third
  // replacement leaves the old table at its compaction threshold.
  for (const t of tables) await t.checkpoint();
  const reopen = async (t, _, k) => {
    await t.close();
    tables[k] = await open(k);
    return tables[k].get(5);
  };
  await measure('Reopen after checkpoint', reopen);
  let latest;
  for (let i = 0; i < 3; i++) {
    latest = change(rows)(i + rounds + 1);
    for (const t of tables) await t.bulkPut(latest);
  }
  const logs = await Promise.all(tables.map((t) => t.stats()));
  await measure('Reopen after three full replacements', reopen);
  for (const t of tables) equal(await t.toArray(), latest, 'replay mismatch');
  const nested = data.slice(0, 2000).map((row) => ({
    ...row,
    meta: {
      seen: [1, 3, 7],
      language: 'en',
      edits: Array.from({ length: 4 }, (_, n) => ({
        n,
        previous: 'Revision ' + n,
        flags: [true, false],
      })),
    },
  }));
  for (const t of tables) {
    await t.clear();
    await t.bulkPut(nested);
  }
  await measure('Mutable nested toArray', (t) => t.toArray());
  for (const t of tables) await t.snapshot();
  await measure('Mutable nested toArray after snapshot', (t) => t.toArray());
  await measure('12 warm snapshot scans', async (t) => {
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      for (const row of await t.snapshot())
        sum += row.id + row.meta.edits[3].n + row.meta.seen[1];
    }
    return sum;
  });
  for (const t of tables) await t.close();
  // Verify both directions on a single database independently of timing.
  const original = await before('journal-format');
  await original.bulkPut(data);
  await original.put({ id: 0, body: 'old' });
  await original.close();
  const current = await after('journal-format');
  equal(
    await current.toArray(),
    [{ id: 0, body: 'old' }, ...data.slice(1)],
    'read old journal',
  );
  await current.bulkPut(latest);
  await current.delete(5);
  await current.close();
  const previous = await before('journal-format');
  equal(
    await previous.toArray(),
    latest.filter((row) => row.id !== 5),
    'read new journal',
  );
  await previous.close();
  return {
    baseline: 'a98ec260',
    rounds,
    rows,
    logs,
    compatible: true,
    results,
  };
}
