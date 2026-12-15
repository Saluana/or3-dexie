// Real same-origin tabs. Simulate an owner going away without an explicit
// library close, both after a commit and inside an unfinished transaction.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: true,
});
try {
  const context = await browser.newContext();
  await context.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!path)
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Resident persistence</title>',
      });
    if (path === 'fork.mjs')
      return route.fulfill({
        path: process.env.OR3_MODULE || '../../dist/modern/dexie.mjs',
        contentType: 'text/javascript',
      });
    return route.abort();
  });
  for (const method of ['openResident', 'openTable']) {
    async function tab() {
      const page = await context.newPage();
      await page.goto('http://localhost/');
      await page.evaluate(async (method) => {
        window.openTable = (await import('/fork.mjs')).default[method];
      }, method);
      return page;
    }
    const a = await tab(),
      b = await tab();
    await a.evaluate(async () => {
      window.db = await openTable('ownership');
      await db.bulkPut(
        Array.from({ length: 8500 }, (_, id) => ({ id, text: 'row ' + id })),
      );
    });
    const locked = await b.evaluate(async () => {
      try {
        await openTable('ownership');
        return false;
      } catch (e) {
        return e.message === 'Table already open';
      }
    });
    assert(locked);
    async function recover(page) {
      return page.evaluate(async () => {
        for (let i = 0; i < 100; i++) {
          try {
            window.db = await openTable('ownership');
            break;
          } catch (e) {
            if (e.message !== 'Table already open') throw e;
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        const records = await db.toArray();
        return (
          records.length === 8500 &&
          records.every((r, i) => r.id === i && r.text === 'row ' + i)
        );
      });
    }
    await a.close();
    assert(await recover(b));
    await b.evaluate(async () => {
      let started;
      const ready = new Promise((r) => {
        started = r;
      });
      window.unfinished = db.transaction(async (tx) => {
        await tx.clear();
        await tx.put({ id: 12, text: 'uncommitted' });
        started();
        await new Promise(() => {});
      });
      await ready;
    });
    await b.close();
    const c = await tab();
    assert(await recover(c));
    await c.evaluate(() => db.close());
    await c.close();
  }
  const status = {
    chromium: browser.version(),
    passed: 6,
    secondOwnerBlocked: true,
    committedRowsRecovered: 8500,
    unfinishedChangesDiscarded: true,
  };
  await writeFile('lifecycle.json', JSON.stringify(status, null, 2) + '\n');
  console.log(status);
} finally {
  await browser.close();
}
