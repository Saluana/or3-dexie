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
  const samples = await page.evaluate(async (name) => {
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
      const put = (rows) =>
        new Promise((ok, fail) => {
          const tx = native.transaction(store, 'readwrite');
          const t = tx.objectStore(store);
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
        const rows = input
          .slice(0, 1000)
          .map((r, j) => ({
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
      return times;
    } finally {
      db.close();
      await window.__workspaceScale.close();
    }
  }, database);
  const results = { chromium: context.browser().version(), samples };
  await writeFile('chat-native.json', JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify(results));
} finally {
  await context.close();
}
