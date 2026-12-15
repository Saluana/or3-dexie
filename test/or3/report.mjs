import { readFileSync, writeFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
const read = (name) => JSON.parse(readFileSync(name + '.json', 'utf8'));
const io = read('io-10000'),
  scale = read('scale-10000');
const median = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const fmt = (n) => n.toFixed(n < 10 ? 3 : 1);
const rel = (x, y) => (x / y).toFixed(2) + '×';
function verify(samples, expected, rounds) {
  assert.equal(samples.length, expected.length);
  samples.forEach((values, i) => {
    assert.equal(values.length, rounds);
    assert.equal(median(values), expected[i]);
    assert(values.every((v) => Number.isFinite(v) && v > 0));
  });
}
const lines = [
  '# Measured results',
  '',
  'Chromium ' +
    io.chromium +
    ' on Linux, comparing the modern ES module from Dexie ' +
    io.dexie +
    ' with the experimental fork. All times are medians in milliseconds. Each speedup divides the stock median by the median for the specified alternative. Below 1× means slower. Small timings are sensitive to browser timer resolution. All samples are included in the JSON files.',
  '',
  '## General operations',
  '',
  'The standard fork uses the original object-store layout. The resident table keeps a private memory copy backed by a separate packed journal. All three use a primary key only, 10,000 synthetic messages and strict IndexedDB durability. The resident column uses groupCommit for concurrent puts. Ordinary sequential puts still commit individually. The table is already open except in the final row.',
  '',
  '| Workload | Stock ms | Standard fork ms | Standard gain | Resident ms | Resident gain |',
  '|---|---:|---:|---:|---:|---:|',
];
for (const { name, stock, fast, packed, samples } of io.times) {
  verify(samples, [stock, fast, packed], io.rounds);
  lines.push(
    '| ' +
      [
        name,
        fmt(stock),
        fmt(fast),
        rel(stock, fast),
        fmt(packed),
        rel(stock, packed),
      ].join(' | ') +
      ' |',
  );
}
lines.push(
  '',
  'Each scenario ran once per build to warm up, then ' +
    io.rounds +
    ' timed rounds in rotating order. The input payloads match across builds. The test checks returned data or written state after every run and compares all rows after reopening. Pseudorandom IDs follow a deterministic stride. The resident table performed ' +
    io.stats.checkpoints +
    ' automatic checkpoints during these workloads and had ' +
    io.stats.logged +
    ' logged entries across ' +
    io.stats.pageCount +
    ' pages before reopening.',
  '',
  '## Effect of write batch size',
  '',
  'Both transaction columns await one put at a time within a single committed transaction. Both bulk columns issue one bulkPut for the entire batch. Each pair receives the same freshly generated messages with shuffled keys, a new revision and new random text. Grouping of concurrent puts is disabled. The timing includes the final commit. The test verifies every affected row and the full resident table after replay.',
  '',
  '| Records | Stock transaction ms | Resident transaction ms | Gain | Stock bulk ms | Resident bulk ms | Gain |',
  '|---:|---:|---:|---:|---:|---:|---:|',
);
for (const {
  n,
  stockTx: a,
  residentTx: b,
  stockBulk: c,
  residentBulk: d,
  samples,
} of scale.results) {
  verify(samples, [a, b, c, d], scale.rounds);
  lines.push(
    '| ' +
      [n, fmt(a), fmt(b), rel(a, b), fmt(c), fmt(d), rel(c, d)].join(' | ') +
      ' |',
  );
}
lines.push(
  '',
  'The scale test uses ' +
    scale.rounds +
    ' timed rounds after one warm-up. It includes ' +
    scale.stats.checkpoints +
    ' automatic checkpoints. The two APIs expose the cost of awaiting each native request. Applications already using bulkPut should use the two bulk columns to estimate the potential gain.',
);
for (const [file, heading] of [
  ['readbench-5000', 'Standard reads'],
  ['writebench-3000', 'Standard writes'],
  ['bench', 'Original collection workloads'],
]) {
  const data = read(file);
  lines.push(
    '',
    '## ' + heading,
    '',
    data.rows +
      ' rows, ' +
      data.rounds +
      ' timed rounds after one warm-up, default browser durability.',
    '',
    '| Workload | Stock ms | Standard fork ms | Gain |',
    '|---|---:|---:|---:|',
  );
  for (const { name, stock, fast, samples } of data.results) {
    verify(samples, [stock, fast], data.rounds);
    lines.push(
      '| ' + [name, fmt(stock), fmt(fast), rel(stock, fast)].join(' | ') + ' |',
    );
  }
}
lines.push(
  '',
  'Each script runs in a fresh Playwright browser context. Setup, input construction and post-operation validation are outside the timers. In each JSON file the order of the sample arrays matches the timing columns. Warm reads use freshly copied values. The resident replay test closes and reopens handles within a browser session. It does not simulate a machine restart or power failure.',
  '',
);
writeFileSync('RESULTS.md', lines.join('\n'));
