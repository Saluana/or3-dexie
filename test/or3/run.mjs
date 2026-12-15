import { labModule } from './modules.mjs';
import { chromium } from 'playwright-core';
import { readFile, writeFile } from 'node:fs/promises';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: true,
});
try {
  const page = await browser.newPage();
  const mode = process.argv[2] || 'checks';
  const previous = { incremental: '34824b77', journal: 'a98ec260' }[mode];
  if (previous && !process.env.OR3_PREVIOUS)
    throw Error('Set OR3_PREVIOUS to the modern bundle from ' + previous);
  const lab = [
    'defaultchecks',
    'residentchecks',
    'pagedchecks',
    'fastchecks',
    'incremental',
    'journal',
    'bottlenecks',
    'scale',
    'io',
  ].includes(mode);
  const files = {
    '/dropin.mjs': 'dropin.mjs',
    '/stock.mjs': previous
      ? process.env.OR3_PREVIOUS
      : 'node_modules/dexie/dist/modern/dexie.mjs',
    '/journal.mjs': 'journal.mjs',
    '/incremental.mjs': 'incremental.mjs',
    '/fork.mjs': lab
      ? labModule
      : process.env.OR3_MODULE || '../../dist/modern/dexie.mjs',
    '/bench.mjs': 'bench.mjs',
    '/checks.mjs': 'checks.mjs',
    '/io.mjs': 'io.mjs',
    '/bottlenecks.mjs': 'bottlenecks.mjs',
    '/defaultchecks.mjs': 'defaultchecks.mjs',
    '/pagedchecks.mjs': 'pagedchecks.mjs',
    '/fastchecks.mjs': 'fastchecks.mjs',
    '/scale.mjs': 'scale.mjs',
    '/profile.mjs': 'profile.mjs',
    '/readbench.mjs': 'readbench.mjs',
    '/writebench.mjs': 'writebench.mjs',
    '/readchecks.mjs': 'readchecks.mjs',
    '/writechecks.mjs': 'writechecks.mjs',
    '/bugs.mjs': 'bugs.mjs',
    '/residentchecks.mjs': 'residentchecks.mjs',
  };
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/')
      return route.fulfill({
        contentType: 'text/html',
        headers: ['io', 'bottlenecks', 'incremental', 'journal'].includes(mode)
          ? {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
            }
          : {},
        body: '<!doctype html><title>Dexie lab</title>',
      });
    return files[path]
      ? route.fulfill({ path: files[path], contentType: 'text/javascript' })
      : route.abort();
  });
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'trace') console.log(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err));
  await page.goto('http://localhost/');
  const [defaultRows, defaultRounds] = {
    io: [10000, 7],
    bottlenecks: [10000, 7],
    journal: [10000, 7],
    scale: [10000, 7],
    readbench: [5000, 5],
    writebench: [3000, 5],
  }[mode] || [30000, 5];
  const results = await page.evaluate(
    async ({ mode, rows, rounds }) => {
      if (
        ['io', 'bottlenecks', 'incremental', 'journal'].includes(mode) &&
        !crossOriginIsolated
      )
        throw Error('IO benchmark needs high resolution timers');
      const { default: Stock } = await import('/stock.mjs');
      const { default: Fast } = await import('/fork.mjs');
      const { default: run } = await import('/' + mode + '.mjs');
      try {
        return await run(Stock, Fast, rows, rounds);
      } catch (err) {
        throw Error(err.name + ' ' + err.message + ' ' + err.stack);
      }
    },
    {
      mode,
      rows: Number(process.env.ROWS || defaultRows),
      rounds: Number(process.env.ROUNDS || defaultRounds),
    },
  );
  if (errors.length) throw new AggregateError(errors, 'Uncaught page error');
  console.log('Chromium', browser.version());
  await writeFile(
    mode +
      (results.rows && results.rows !== 30000 ? '-' + results.rows : '') +
      '.json',
    JSON.stringify(
      {
        chromium: browser.version(),
        dexie: JSON.parse(await readFile('node_modules/dexie/package.json'))
          .version,
        ...results,
      },
      null,
      2,
    ) + '\n',
  );
} finally {
  await browser.close();
}
