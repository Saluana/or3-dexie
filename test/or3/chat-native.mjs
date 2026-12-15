// Diagnostic controls, never substitutes for the full application timings.
// Use exactly the same synthetic workspace as chatbench.mjs.
import { chromium } from 'playwright-core';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const origin = 'http://127.0.0.1:3151';
const fixture = await readFile(
  resolve(process.env.OR3_CHAT, 'tests/e2e/fixtures/workspace-search-probe.js'),
  'utf8',
);
const context = await chromium.launchPersistentContext('', {
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: true,
  serviceWorkers: 'block',
});
try {
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort('blockedbyclient'),
  );
  await page.goto(origin + '/chat', {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  });
  await page
    .getByRole('textbox', { name: 'Message input' })
    .waitFor({ timeout: 90000 });
  const { database } = await page.evaluate(fixture);
  const controls = await page.evaluate(async (name) => {
    const { Or3DB } = await import('/_nuxt/db/client.ts');
    const db = new Or3DB(name);
    try {
      await window.__workspaceScale.seed(1000);
      await db.open();
      const store = db.messages.name;
      const native = db.backendDB();
      const range = IDBKeyRange.bound(
        ['thread-000000', -Infinity],
        ['thread-000000', Infinity],
      );
      const read = () =>
        new Promise((ok, fail) => {
          const tx = native.transaction(store);
          const req = tx
            .objectStore(store)
            .index('[thread_id+index]')
            .getAll(range);
          req.onsuccess = () => ok(req.result);
          req.onerror = () => fail(req.error);
        });
      const input = await read();
      if (input.length !== 5000) throw Error('Wrong indexed scope');
      const put = (rows, connection = native, name = store) =>
        new Promise((ok, fail) => {
          const tx = connection.transaction(name, 'readwrite');
          const t = tx.objectStore(name);
          tx.oncomplete = () => ok();
          tx.onabort = () => fail(tx.error);
          for (const row of rows) t.put(row);
        });
      const only = async (fn) => {
        const before = performance.now();
        const result = await fn();
        return { result, ms: performance.now() - before };
      };
      const times = [];
      for (let i = 0; i < 9; i++) {
        const rows = input.slice(0, 1000).map((r, j) => ({
          ...r,
          clock: r.clock + i + 1,
          data: {
            ...r.data,
            content: 'control ' + i + '/' + j + ' ' + r.data.content,
          },
        }));
        const values = await only(read);
        if (values.result.some((r, j) => r.id !== input[j].id))
          throw Error('Unexpected order');
        const copy = await only(() => structuredClone(values.result));
        if (copy.result[0] === values.result[0] || copy.result.length !== 5000)
          throw Error('Copy failed');
        const write = await only(() => put(rows));
        const check = await read();
        if (
          rows.some(
            (r, j) =>
              check[j].clock !== r.clock ||
              check[j].data.content !== r.data.content,
          )
        )
          throw Error('Commit failed');
        times.push({
          round: i,
          nativeRead: values.ms,
          copy: copy.ms,
          nativeWrite: write.ms,
        });
      }
      // Isolate index maintenance in a separate, throwaway database.
      // Both stores start with the same 1,000 existing records. Only
      // secondary index definitions differ. Neither is used by the app.
      const source = native.transaction(store).objectStore(store);
      const indexes = Array.from(source.indexNames, (name) => {
        const { keyPath, multiEntry, unique } = source.index(name);
        return { name, keyPath, multiEntry, unique };
      });
      const scratchName = 'dexie-native-control-' + crypto.randomUUID();
      const scratch = await new Promise((ok, fail) => {
        const req = indexedDB.open(scratchName, 1);
        req.onerror = () => fail(req.error);
        req.onupgradeneeded = () => {
          for (const name of ['primary', 'indexed']) {
            const table = req.result.createObjectStore(name, {
              keyPath: source.keyPath,
              autoIncrement: source.autoIncrement,
            });
            if (name === 'indexed')
              for (const { name, keyPath, multiEntry, unique } of indexes)
                table.createIndex(name, keyPath, { multiEntry, unique });
          }
        };
        req.onsuccess = () => ok(req.result);
      });
      const comparisons = [];
      try {
        const sample = input.slice(0, 1000);
        for (const name of ['primary', 'indexed'])
          await put(sample, scratch, name);
        for (let round = 0; round <= 8; round++) {
          const pair = { round };
          const rows = sample.map((row, i) => ({
            ...row,
            clock: row.clock + round + 1,
            data: {
              ...row.data,
              content: 'revision-' + round + '-' + i + ' ' + row.data.content,
            },
          }));
          for (const name of round % 2
            ? ['primary', 'indexed']
            : ['indexed', 'primary']) {
            const result = await only(() => put(rows, scratch, name));
            pair[name] = result.ms;
            const back = await new Promise((ok, fail) => {
              const req = scratch.transaction(name).objectStore(name).getAll();
              req.onsuccess = () => ok(req.result);
              req.onerror = () => fail(req.error);
            });
            const byId = new Map(back.map((r) => [r.id, r]));
            if (
              byId.size !== rows.length ||
              rows.some((r) => {
                const found = byId.get(r.id);
                return (
                  found?.clock !== r.clock ||
                  found.data.content !== r.data.content
                );
              })
            )
              throw Error('Control write mismatch');
          }
          comparisons.push(pair);
        }
      } finally {
        scratch.close();
        await new Promise((ok, fail) => {
          const req = indexedDB.deleteDatabase(scratchName);
          req.onerror = () => fail(req.error);
          req.onsuccess = ok;
        });
      }
      return { samples: times, indexes, comparisons };
    } finally {
      db.close();
      await window.__workspaceScale.close();
    }
  }, database);
  const results = { chromium: context.browser().version(), ...controls };
  await writeFile('chat-native.json', JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify(results));
} finally {
  await context.close();
}
