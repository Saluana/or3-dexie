import { openResident as oldOpen } from './stock.mjs';
import { openResident as newOpen } from './fork.mjs';
export default async function run(Old, New) {
  const dbs = [new Old('old'), new New('new')];
  const ts = [
    await oldOpen('before', { groupCommit: true }),
    await newOpen('after', { groupCommit: 'writes' }),
  ];
  const data = Array.from({ length: 10000 }, (_, id) => ({
    id,
    channel: id % 10,
    body: 'Message ' + id + ' ' + 'x'.repeat(96),
  }));
  for (const db of dbs) {
    db.version(1).stores({ items: 'id' });
    await db.items.bulkPut(data);
  }
  for (const t of ts) await t.bulkPut(data);
  const results = [];
  for (const type of ['group', 'count']) {
    const timings = [[], []];
    for (let i = 0; i <= 7; i++) {
      const input = data
        .slice(0, 4096)
        .map((r) => ({ ...r, body: r.body + ' round ' + i + ' size 4096' }));
      for (const k of i % 2 ? [1, 0] : [0, 1]) {
        const start = performance.now();
        if (type === 'group') {
          const jobs = [];
          for (let j = 0; j < input.length; j += 2)
            jobs.push(ts[k].bulkPut([input[j], input[j + 1]]));
          await Promise.all(jobs);
        } else if (
          (await dbs[k].items.offset(250).limit(8000).count()) !== 8000
        )
          throw Error('wrong count');
        if (i) timings[k].push(performance.now() - start);
        if (
          type === 'group' &&
          JSON.stringify(await ts[k].bulkGet(input.map((x) => x.id))) !==
            JSON.stringify(input)
        )
          throw Error('wrong rows');
      }
    }
    const [a, b] = timings.map((v) => v.slice().sort((x, y) => x - y)[3]);
    console.log(type, a, b, a / b);
    results.push({ type, timings, before: a, after: b, speedup: a / b });
  }
  for (const t of ts) await t.close();
  for (const db of dbs) db.close();
  return { baseline: '34824b77', results };
}
