import { labModule } from './modules.mjs';
import { chromium } from 'playwright-core';
export async function launch(profile) {
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
    headless: true,
  });
  const page = await context.newPage();
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/')
      return route.fulfill({
        contentType: 'text/html',
        headers: {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        },
        body: '<!doctype html>',
      });
    const files = {
      '/stock.mjs': 'node_modules/dexie/dist/modern/dexie.mjs',
      '/fork.mjs': labModule,
      '/package.mjs': process.env.OR3_MODULE || '../../dist/modern/dexie.mjs',
    };
    return files[path]
      ? route.fulfill({ path: files[path], contentType: 'text/javascript' })
      : route.abort();
  });
  page.on('console', (m) => console.log(m.text()));
  page.on('pageerror', (e) => {
    throw e;
  });
  await page.goto('http://localhost/');
  await page.evaluate(async () => {
    if (!crossOriginIsolated) throw Error('high resolution timers required');
    const { default: Stock } = await import('/stock.mjs');
    const { openResident, openPaged } = await import('/fork.mjs');
    window.openers = [
      async () => {
        const db = new Stock('stock', {
          chromeTransactionDurability: 'strict',
        });
        db.version(1).stores({ rows: 'id' });
        await db.open();
        return { table: db.rows, close: () => db.close() };
      },
      async () => {
        const table = await openResident('resident');
        return { table, close: () => table.close() };
      },
      async () => {
        const table = await openPaged('paged');
        return { table, close: () => table.close() };
      },
    ];
  });
  return { context, page };
}
