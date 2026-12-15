// Reuse the main harness's browser, package resolution and workspace probe.
// No database reseed or unrelated workspace work between measured calls.
import { writeFile } from 'node:fs/promises';

export async function compareTranscripts(pages, probe, report) {
  for (const { page } of pages) {
    const { database } = await page.evaluate(probe);
    await page.evaluate(
      async ({ database, threads }) => {
        const { Or3DB } = await import('/_nuxt/db/client.ts');
        const { messagesByThread } = await import('/_nuxt/db/messages.ts');
        const fixture = window.__workspaceScale;
        await fixture.seed(threads);
        const db = new Or3DB(database);
        await db.open();
        window.runTranscript = async () => {
          const start = performance.now();
          const messages = await messagesByThread('thread-000000', db);
          const ms = performance.now() - start;
          if (
            messages.length !== 5000 ||
            messages.some(
              (r, i) => r.index !== i || r.thread_id !== 'thread-000000',
            )
          )
            throw Error('Transcript mismatch');
          return ms;
        };
        window.closeTranscript = async () => {
          db.close();
          await fixture.close();
        };
      },
      { database, threads: report.threads },
    );
  }
  for (let round = 0; round <= report.rounds; round++) {
    for (const { page, variant } of round % 2 ? [...pages].reverse() : pages) {
      await page.bringToFront();
      const ms = await page.evaluate(() => window.runTranscript());
      report.runs.push({ variant, round, ms });
    }
  }
  for (const { page } of pages)
    await page.evaluate(() => window.closeTranscript());
  await writeFile(
    'chat-transcript.json',
    JSON.stringify(report, null, 2) + '\n',
  );
  console.log(JSON.stringify(report));
}
