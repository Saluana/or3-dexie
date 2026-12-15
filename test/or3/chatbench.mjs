// Start OR3 Chat's local, offline dev server first. This test uses only the
// app's disposable workspace fixture and fresh Chromium contexts.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const app = resolve(process.env.OR3_CHAT);
const base = 'http://127.0.0.1:3151';
const { build } = createRequire(resolve(app, 'package.json'))('esbuild');
const probe = await readFile(
  resolve(app, 'tests/e2e/fixtures/workspace-search-probe.js'),
  'utf8',
);
const launchOptions = {
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: true,
};
const disk = process.env.DISK === '1';
const browser = disk ? null : await chromium.launch(launchOptions);
const contexts = [];
const threads = Number(process.env.THREADS || 1000);
const rounds = Number(process.env.ROUNDS || 6);
const report = { disk, chromium: null, threads, rounds, runs: [] };
const pages = [];
try {
  for (const [variant, entry] of [
    ['stock', 'node_modules/dexie/import-wrapper.mjs'],
    ['fork', '../../import-wrapper.mjs'],
  ]) {
    const { outputFiles } = await build({
      entryPoints: [resolve(entry)],
      format: 'esm',
      bundle: true,
      write: false,
      platform: 'browser',
    });
    const options = { baseURL: base, serviceWorkers: 'block' };
    // An empty user-data-dir creates a fresh disk profile for this context.
    const context = disk
      ? await chromium.launchPersistentContext('', {
          ...launchOptions,
          ...options,
        })
      : await browser.newContext(options);
    contexts.push(context);
    report.chromium = context.browser().version();
    const page = await context.newPage();
    let loaded = 0;
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort('blockedbyclient');
      if (url.pathname.endsWith('/deps/dexie.js')) {
        ++loaded;
        return route.fulfill({
          contentType: 'text/javascript',
          body:
            outputFiles[0].text +
            '\nglobalThis.__selectedDexie = globalThis[Symbol.for("Dexie")];',
        });
      }
      return route.continue();
    });
    await page.goto('/chat', { timeout: 90000, waitUntil: 'domcontentloaded' });
    await page
      .getByRole('textbox', { name: 'Message input' })
      .waitFor({ timeout: 90000 });
    assert.ok(loaded, 'missing Dexie dependency');
    await page.evaluate(async () => {
      const { Or3DB } = await import('/_nuxt/db/client.ts');
      if (Object.getPrototypeOf(Or3DB) !== globalThis.__selectedDexie)
        throw Error('Unexpected Dexie constructor');
      await import('/_nuxt/db/messages.ts');
    });
    pages.push({ variant, page });
    console.log('Ready', variant);
  }
  if (process.env.TRANSCRIPTS === '1') {
    const { compareTranscripts } = await import('./chat-transcript.mjs');
    await compareTranscripts(pages, probe, report);
  }
  for (
    let round = 0;
    process.env.TRANSCRIPTS !== '1' && round <= rounds;
    round++
  ) {
    for (const { variant, page } of round % 2 ? [...pages].reverse() : pages) {
      await page.bringToFront();
      const { database } = await page.evaluate(probe);
      const result = await page.evaluate(
        async ({ database, threads, trace }) => {
          const fixture = window.__workspaceScale;
          const { Or3DB } = await import('/_nuxt/db/client.ts');
          const { messagesByThread, appendTurnMessagesToDb } =
            await import('/_nuxt/db/messages.ts');
          const { createChatPaletteSource } =
            await import('/_nuxt/core/search/command-palette/sources/chat-source.ts');
          const db = new Or3DB(database);
          const timing = {};
          // Count actual browser calls in the excluded warm-up only.
          const requests = {};
          const restore = [];
          let phase = 'seed';
          let builds = 0;
          if (trace) {
            const { PaletteSourceIndex } =
              await import('/_nuxt/core/search/command-palette/source-index.ts');
            const proto = PaletteSourceIndex.prototype;
            const original = proto.replaceAll;
            proto.replaceAll = async function (...args) {
              ++builds;
              const oldPhase = phase;
              phase = 'searchIndex';
              requests.searchIndex ??= {};
              try {
                return await original.apply(this, args);
              } finally {
                phase = oldPhase;
              }
            };
            restore.push(() => (proto.replaceAll = original));
            for (const [proto, names] of [
              [IDBDatabase.prototype, ['transaction']],
              [
                IDBObjectStore.prototype,
                [
                  'put',
                  'add',
                  'get',
                  'getAll',
                  'getAllKeys',
                  'getAllRecords',
                  'openCursor',
                  'count',
                ],
              ],
              [
                IDBIndex.prototype,
                [
                  'get',
                  'getAll',
                  'getAllKeys',
                  'getAllRecords',
                  'openCursor',
                  'count',
                ],
              ],
              [IDBCursor.prototype, ['continue', 'advance']],
            ]) {
              for (const name of names) {
                const original = proto[name];
                if (!original) continue;
                proto[name] = function (...args) {
                  const calls = (requests[phase] ??= {});
                  calls[name] = (calls[name] || 0) + 1;
                  return original.apply(this, args);
                };
                restore.push(() => (proto[name] = original));
              }
            }
          }
          async function measure(key, fn, n = 1) {
            phase = key;
            let value;
            const start = performance.now();
            for (let i = 0; i < n; i++) value = await fn(i);
            timing[key] = (performance.now() - start) / n;
            return value;
          }
          try {
            const seed = await fixture.seed(threads);
            timing.seed = seed.seedMs;
            phase = 'searchAndSidebar';
            const check = await fixture.run();
            if (
              (trace && builds !== 1) ||
              check.resources !== threads ||
              check.source.readRows !== threads + seed.messages ||
              check.source.maxRowsPerRead > 1000 ||
              check.queries.some(
                (q, i) =>
                  q.fallback ||
                  !q.ids.includes(
                    'thread-' +
                      String(i % 2 ? 0 : threads - 1).padStart(6, '0'),
                  ),
              )
            )
              throw Error('Search mismatch');
            timing.searchSource = check.source.durationMs;
            timing.searchIndex = check.index.durationMs;
            timing.sidebar = check.sidebar.durationMs;
            timing.family = check.expandedFamily.durationMs;
            phase = 'open';
            await db.open();
            const recent = await measure(
              'recent',
              () =>
                db.threads
                  .orderBy('updated_at')
                  .reverse()
                  .filter((t) => !t.deleted)
                  .limit(51)
                  .toArray(),
              5,
            );
            const matches = await measure(
              'filter',
              () =>
                db.threads
                  .filter(
                    (t) =>
                      !t.deleted &&
                      t.title.toLowerCase().includes('conversation'),
                  )
                  .toArray(),
              3,
            );
            const short = await measure(
              'short',
              () => messagesByThread('thread-000001', db),
              10,
            );
            const long = await measure(
              'long',
              () => messagesByThread('thread-000000', db),
              2,
            );
            const ids = Array.from(
              { length: 1000 },
              (_, i) =>
                'thread-000000-m-' + String((i * 37) % 1000).padStart(6, '0'),
            );
            const bulk = await measure(
              'bulkGet',
              () => db.messages.bulkGet(ids),
              3,
            );
            if (
              bulk.some((row, i) => row?.id !== ids[i]) ||
              short.length !== 10 ||
              long.length !== 5000 ||
              long.some(
                (row, i) =>
                  row.thread_id !== 'thread-000000' || row.index !== i,
              ) ||
              short.some(
                (row, i) =>
                  row.thread_id !== 'thread-000001' || row.index !== i,
              ) ||
              matches.length !== threads ||
              recent.length !== 51
            )
              throw Error('Read mismatch');
            await measure('bulkPut', () => db.messages.bulkPut(bulk), 2);
            phase = 'verify';
            const unchanged = await db.messages.bulkGet(ids);
            if (
              unchanged.some(
                (row, i) =>
                  row?.id !== ids[i] ||
                  row.clock !== bulk[i].clock ||
                  row.data.content !== bulk[i].data.content ||
                  row.data.result !== bulk[i].data.result,
              )
            )
              throw Error('Invalid rewrite');
            await measure(
              'turn',
              async (i) => {
                const send = (role) => ({
                  role,
                  thread_id: 'thread-000001',
                  data: { content: role + ' ' + i },
                  pending: role === 'assistant',
                });
                const rows = await appendTurnMessagesToDb(
                  db,
                  send('user'),
                  send('assistant'),
                );
                if (rows.length !== 2) throw Error('Turn missing');
              },
              8,
            );
            phase = 'verify';
            if ((await messagesByThread('thread-000001', db)).length !== 26)
              throw Error('Missing messages');
            // Keep the previous workloads intact. Also exercise changed
            // writes and the actual incremental search path on an edited chat.
            const context = {
              workspaceId: database,
              workspaceGeneration: 1,
              getDb: async () => db,
              canOpenNewPane: () => true,
            };
            const source = createChatPaletteSource();
            const edits = bulk.map((row, i) => ({
              ...row,
              clock: row.clock + 1,
              data: {
                ...row.data,
                content: 'revision-' + i + ' ' + row.data.content,
              },
            }));
            await measure('changedBulkPut', () => db.messages.bulkPut(edits));
            phase = 'verify';
            const back = await db.messages.bulkGet(ids);
            if (
              back.some(
                (row, i) =>
                  row?.data.content !== edits[i].data.content ||
                  row.clock !== edits[i].clock,
              )
            )
              throw Error('Changed rows not committed');
            const refresh = async () =>
              source.loadRecords(context, ['thread-000000']);
            const updated = await measure('refresh', refresh);
            const resource = updated.resources.find(
              (r) => r.recordId === 'thread-000000',
            );
            if (
              !resource?.content.includes('revision-0 ') ||
              resource.metadata.messageCount !== 4000 // The projection excludes the 1,000 tool messages.
            )
              throw Error('Incorrect search content after edit');
            phase = 'edit';
            await db.messages.update(ids[0], {
              'data.content': 'correction-after-refresh',
            });
            const reread = await measure('refreshAgain', refresh);
            const body = reread.resources.find(
              (r) => r.recordId === 'thread-000000',
            )?.content;
            if (
              !body?.includes('correction-after-refresh') ||
              body.includes('revision-0 ')
            )
              throw Error('Stale search after equal-count edit');
            // Use the app's no-match attachment scan without invoking deletion.
            const retained = await measure('attachmentScan', () =>
              db.messages
                .filter(
                  (row) =>
                    !row.deleted &&
                    !!row.file_hashes &&
                    row.file_hashes.includes('absent-test-hash'),
                )
                .first(),
            );
            if (retained) throw Error('Unexpected attachment');
            return {
              timing,
              requests,
              digest: check.digest,
              messages: seed.messages,
              sidebar: check.sidebar.rows,
              family: check.expandedFamily.rows,
            };
          } finally {
            for (const reset of restore) reset();
            db.close();
            await fixture.close();
          }
        },
        { database, threads, trace: round === 0 },
      );
      const row = { variant, round, ...result };
      console.log(JSON.stringify(row));
      if (round === 0) {
        const { bulkPut, changedBulkPut } = row.requests;
        assert.equal(bulkPut.transaction, 2);
        assert.equal(
          bulkPut.put ?? 0,
          variant === 'stock' ? 2000 : 0,
          'Unexpected native rewrites',
        );
        assert.equal(
          changedBulkPut.put,
          1000,
          'Changed writes must reach IndexedDB',
        );
      }
      if (report.runs.length) assert.equal(row.digest, report.runs[0].digest);
      report.runs.push(row);
      await writeFile(
        disk ? 'chatbench-disk.json' : 'chatbench.json',
        JSON.stringify(report, null, 2) + '\n',
      );
    }
  }
} finally {
  for (const context of contexts) await context.close();
  await browser?.close();
}
