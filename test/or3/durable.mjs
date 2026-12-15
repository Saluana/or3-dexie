import { launch } from './durable-browser.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const profile = await mkdtemp(join(tmpdir(), 'dexie-durable-'));
const rounds = Number(process.env.ROUNDS || 7);
if (!Number.isInteger(rounds) || rounds < 1 || !(rounds % 2))
  throw Error('Use an odd number of rounds');
let active;
try {
  active = await launch(profile);
  const chromiumVersion = active.context.browser().version();
  const results = await active.page.evaluate(async (rounds) => {
    const tables = await Promise.all(openers.map((open) => open()));
    const results = [];
    const labels = ['stock', 'resident', 'paged'];
    const median = (xs) => xs.slice().sort((a, b) => a - b)[(rounds - 1) / 2];
    const equal = (a, b) => {
      if (JSON.stringify(a) !== JSON.stringify(b))
        throw Error('value mismatch');
    };
    const base = Array.from({ length: 10000 }, (_, id) => ({
      id,
      channel: id % 10,
      body: 'Message ' + id + ' ' + 'x'.repeat(96),
    }));
    const expected = base.slice();
    const verify = async () => {
      for (const t of tables) equal(await t.table.toArray(), expected);
    };
    for (const t of tables) await t.table.bulkPut(base);
    async function compare(name, prepare, run, write = false) {
      const samples = labels.map(() => []),
        queue = labels.map(() => []);
      for (let i = 0; i <= rounds; i++) {
        const values = prepare(i);
        const answers = [];
        for (let j = 0; j < 3; j++) {
          const k = (i + j) % 3;
          const start = performance.now();
          const pending = run(tables[k].table, values, k);
          if (i) queue[k].push(performance.now() - start);
          answers[k] = await pending;
          if (i) samples[k].push(performance.now() - start);
        }
        equal(answers[0], answers[1]);
        equal(answers[0], answers[2]);
        if (write) {
          for (const row of values) expected[row.id] = row;
          await verify();
        }
      }
      const medians = samples.map(median);
      console.log(
        name,
        ...medians.map((n) => n.toFixed(3)),
        (medians[0] / medians[2]).toFixed(2) + 'x',
      );
      results.push({
        name,
        medians,
        samples,
        ...(run === bulk ? { queue } : {}),
      });
    }
    const changes =
      (n, start = 0) =>
      (i) =>
        base.slice(start, start + n).map((row) => ({
          ...row,
          body: row.body + ' round ' + i + ' size ' + n,
        }));
    const bulk = (t, values) => t.bulkPut(values);
    await compare(
      '64 strict puts',
      changes(64),
      async (t, input) => {
        for (const row of input) await t.put(row);
      },
      true,
    );
    await compare('10000 aligned', changes(10000), bulk, true);
    await compare(
      '10000 shuffled',
      (i) => {
        const input = changes(10000)(i + rounds + 1);
        return input.map((_, j) => input[(j * 7919 + 173) % 10000]);
      },
      bulk,
      true,
    );
    await compare(
      '10000 numeric events',
      (i) =>
        base.map(({ id, channel }) => ({
          id,
          channel,
          sequence: i * 10000 + id,
          value: Math.sin(i + id),
        })),
      bulk,
      true,
    );
    await compare('9600 unaligned', changes(9600, 137), bulk, true);
    await compare(
      '1000 scattered',
      (i) =>
        Array.from({ length: 1000 }, (_, j) => {
          let id = (j * 7919 + 173) % 10000;
          return { ...base[id], body: 'scattered ' + i + ' ' + id };
        }),
      bulk,
      true,
    );
    await compare(
      '10000 varied text',
      (i) => {
        let seed = i + 871;
        return base.map((r) => {
          let codes = [];
          for (let n = 0; n < 132; n++) {
            seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
            codes.push(32 + ((seed >>> 24) % 95));
          }
          return { ...r, body: String.fromCharCode(...codes) };
        });
      },
      bulk,
      true,
    );
    await compare(
      'reopen + get',
      (i) => (i * 1217) % 10000,
      async (t, key, k) => {
        await tables[k].close();
        tables[k] = await openers[k]();
        return tables[k].table.get(key);
      },
    );
    await verify();
    for (const t of tables) await t.close();
    return { labels, results, expected: expected.map((row) => row.body) };
  }, rounds);
  results.controls = await active.page.evaluate(async (rounds) => {
    const open = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('native-control', 1);
        req.onupgradeneeded = () =>
          req.result.createObjectStore('rows', { keyPath: 'id' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const samples = {
      auto: [],
      explicit: [],
      explicitQueue: [],
      openOnly: [],
      openGet: [],
      fileFlush: [],
    };
    let db = await open();
    for (let i = 0; i <= rounds; i++) {
      for (const method of i % 2
        ? ['auto', 'explicit']
        : ['explicit', 'auto']) {
        const values = Array.from({ length: 64 }, (_, id) => ({
          id,
          channel: id % 10,
          body:
            'Message ' +
            id +
            ' ' +
            'x'.repeat(96) +
            ' round ' +
            i +
            ' ' +
            method,
        }));
        let queued = 0;
        const start = performance.now();
        for (const row of values) {
          const begin = performance.now();
          const tx = db.transaction('rows', 'readwrite', {
            durability: 'strict',
          });
          if (tx.durability !== 'strict') throw Error('strict unsupported');
          tx.objectStore('rows').put(row);
          if (method === 'explicit') tx.commit();
          const done = new Promise((res, rej) => {
            tx.oncomplete = res;
            tx.onabort = rej;
          });
          queued += performance.now() - begin;
          await done;
        }
        if (i) {
          samples[method].push(performance.now() - start);
          if (method === 'explicit') samples.explicitQueue.push(queued);
        }
      }
      db.close();
      const start = performance.now();
      db = await open();
      const elapsed = performance.now() - start;
      const item = await new Promise((resolve, reject) => {
        const read = db.transaction('rows').objectStore('rows').get(7);
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      if (item.id !== 7) throw Error('native read');
      if (i) {
        samples.openOnly.push(elapsed);
        samples.openGet.push(performance.now() - start);
      }
    }
    db.close();
    // Diagnostic only. File flushes carry no transactional recovery protocol.
    async function probe() {
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle('control.bin', { create: true });
      const handle = await file.createSyncAccessHandle();
      const payload = new Uint8Array(160);
      const times = [];
      try {
        for (let i = 0; i <= self.rounds; i++) {
          const start = performance.now();
          for (let id = 0; id < 64; id++) {
            payload[0] = id;
            payload[1] = i;
            if (handle.write(payload, { at: id * 160 }) !== 160)
              throw Error('short write');
            handle.flush();
          }
          if (i) times.push(performance.now() - start);
        }
      } finally {
        handle.close();
      }
      postMessage(times);
    }
    const url = URL.createObjectURL(
      new Blob(
        [
          'self.rounds=' +
            rounds +
            ';(' +
            probe.toString() +
            ')().catch(e=>postMessage(String(e)))',
        ],
        { type: 'text/javascript' },
      ),
    );
    const worker = new Worker(url);
    try {
      samples.fileFlush = await new Promise((resolve, reject) => {
        worker.onmessage = (e) =>
          Array.isArray(e.data) ? resolve(e.data) : reject(Error(e.data));
        worker.onerror = reject;
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
    return samples;
  }, rounds);
  await active.context.close();
  const samples = results.labels.map(() => []);
  for (let i = 0; i < rounds; i++) {
    active = await launch(profile);
    const reads = await active.page.evaluate(async (i) => {
      const reads = [];
      for (let j = 0; j < 3; j++) {
        const k = (i + j) % 3,
          id = (i * 1217 + 27) % 10000;
        const start = performance.now();
        const t = await openers[k]();
        const row = await t.table.get(id);
        reads[k] = { elapsed: performance.now() - start, row };
        await t.close();
      }
      return reads;
    }, i);
    for (const [k, { elapsed, row }] of reads.entries()) {
      if (
        row.id !== (i * 1217 + 27) % 10000 ||
        row.channel !== row.id % 10 ||
        row.body !== results.expected[row.id]
      )
        throw Error('restart mismatch');
      samples[k].push(elapsed);
    }
    await active.context.close();
  }
  delete results.expected;
  const medians = samples.map(
    (s) => s.slice().sort((a, b) => a - b)[(rounds - 1) / 2],
  );
  console.log('browser restart + get', ...medians);
  results.results.push({
    name: 'first open + get after browser restart',
    medians,
    samples,
  });
  await writeFile(
    'durable.json',
    JSON.stringify({ chromium: chromiumVersion, rounds, ...results }, null, 2) +
      '\n',
  );
} finally {
  await active?.context.close();
  await rm(profile, { recursive: true, force: true });
}
