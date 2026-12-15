// Separate durability controls. Reuse OR3's physical indexes on synthetic
// messages without any app hooks. Restart Chromium before each trial.
import { chromium } from 'playwright-core';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const { indexes } = JSON.parse(
  await readFile(new URL('history/v9/native.json', import.meta.url)),
);
assert.equal(indexes.length, 13);
assert.ok(indexes.every((i) => !i.unique && !i.multiEntry));
const schema = ['id', ...indexes.map((i) => i.name)].join(',');
const variants = ['stock', 'fork'];
const root = await mkdtemp(join(tmpdir(), 'or3-strict-'));
const report = { chromium: null, schema, runs: [] };
async function run(variant, round) {
  const context = await chromium.launchPersistentContext(join(root, variant), {
    executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
    headless: true,
    serviceWorkers: 'block',
  });
  try {
    report.chromium = context.browser().version();
    const page = await context.newPage();
    const path =
      variant === 'stock'
        ? 'node_modules/dexie/dist/modern/dexie.mjs'
        : '../../dist/modern/dexie.mjs';
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url === 'http://localhost/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html>',
        });
      if (url === 'http://localhost/dexie.mjs')
        return route.fulfill({ contentType: 'text/javascript', path });
      return route.abort();
    });
    await page.goto('http://localhost/');
    return await page.evaluate(
      async ({ round, schema }) => {
        const { default: Dexie } = await import('/dexie.mjs');
        const db = new Dexie('messages', {
          chromeTransactionDurability: 'strict',
        });
        db.version(1).stores({ messages: schema });
        const rows = Array.from({ length: 1000 }, (_, i) => ({
          id: 'row-' + String(i).padStart(4, '0'),
          thread_id: 'thread',
          index: i,
          created_at: 1,
          updated_at: 1,
          deleted: false,
          clock: round + 1,
          order_key: String(i),
          role: i % 2 ? 'assistant' : 'user',
          data: {
            content: 'round ' + round + ' row ' + i + ' ' + 'text '.repeat(110),
            ...(i % 5 < 2 ? { result: 'payload '.repeat(1050) } : {}),
          },
        }));
        const timing = {},
          requests = [];
        // Dexie binds this method while opening the connection.
        const native = IDBDatabase.prototype;
        const begin = native.transaction;
        if (round === 0) {
          native.transaction = function (...args) {
            const tx = begin.apply(this, args);
            if (tx.mode === 'readwrite') {
              if (tx.durability !== 'strict')
                throw Error('Unexpected durability');
              const index = requests.length;
              requests.push(false);
              tx.addEventListener('complete', () => (requests[index] = true));
            }
            return tx;
          };
        }
        try {
          await db.open();
        } finally {
          if (round === 0) native.transaction = begin;
        }
        async function measure(name, fn) {
          const start = performance.now();
          const value = await fn();
          timing[name] = performance.now() - start;
          return value;
        }
        try {
          if (round < 0) {
            await db.messages.bulkPut(rows);
            return;
          }
          const first = await measure('restartRead', () =>
            db.messages.toArray(),
          );
          if (
            first.length !== rows.length ||
            first.some((row, i) => row.id !== rows[i].id || row.clock !== round)
          )
            throw Error('Restart mismatch');
          await measure('serial32', async () => {
            for (let i = 0; i < 32; i++) await db.messages.put(rows[i]);
          });
          await measure('concurrent128', () =>
            Promise.all(rows.slice(32, 160).map((row) => db.messages.put(row))),
          );
          const back = await db.messages.toArray();
          if (back.some((r, i) => r.clock !== (i < 160 ? round + 1 : round)))
            throw Error('Point write mismatch');
          const edits = rows.map((r) => ({
            ...r,
            data: { ...r.data, content: 'committed ' + r.data.content },
          }));
          await measure('changed1000', () => db.messages.bulkPut(edits));
          const saved = await db.messages.toArray();
          if (
            saved.length !== edits.length ||
            saved.some(
              (r, i) =>
                r.clock !== round + 1 ||
                r.data.content !== edits[i].data.content,
            )
          )
            throw Error('Bulk mismatch');
          if (
            round === 0 &&
            (requests.length !== 161 || requests.some((x) => !x))
          )
            throw Error(
              'Missing independent completion, observed ' +
                requests.filter(Boolean).length +
                ' of ' +
                requests.length,
            );
          return { timing, strictCommits: requests.length };
        } finally {
          db.close();
        }
      },
      { round, schema },
    );
  } finally {
    await context.close();
  }
}
try {
  for (let round = -1; round <= 6; round++) {
    for (const variant of round % 2 ? [...variants].reverse() : variants) {
      const sample = await run(variant, round);
      if (round >= 0) report.runs.push({ variant, round, ...sample });
    }
  }
  await writeFile('chat-strict.json', JSON.stringify(report, null, 2) + '\n');
  console.log('Strict comparison completed', report.runs.length);
} finally {
  await rm(root, { recursive: true, force: true });
}
