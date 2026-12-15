import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const operations = [
  'recent',
  'filter',
  'sidebar',
  'family',
  'short',
  'long',
  'bulkGet',
  'searchSource',
  'searchIndex',
  'refresh',
  'refreshAgain',
  'attachmentScan',
  'turn',
  'changedBulkPut',
  'bulkPut',
  'seed',
];

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
}

// Validate the full paired workload. Refuse to score partial reports, runs
// with different outputs, or tables that omit the slowest operations.
export function score(report) {
  const { disk, chromium, threads, rounds, runs } = report;
  assert.equal(disk, true, 'Disk profiles required');
  assert.match(chromium, /^\d+\./);
  assert.equal(threads, 1000);
  assert.ok(
    Number.isSafeInteger(rounds) && rounds >= 6 && rounds % 2 === 0,
    'Need six or more balanced rounds',
  );
  assert.equal(runs.length, (rounds + 1) * 2);
  assert.ok(Number.isInteger(runs[0].digest));
  for (const [i, run] of runs.entries()) {
    const round = Math.floor(i / 2);
    assert.equal(run.round, round);
    assert.equal(run.variant, (i + round) % 2 ? 'fork' : 'stock');
    assert.deepEqual(
      [run.digest, run.messages, run.sidebar, run.family],
      [runs[0].digest, 14990, 50, 2],
    );
    assert.deepEqual(Object.keys(run.timing).sort(), [...operations].sort());
    for (const key of operations)
      assert.ok(
        Number.isFinite(run.timing[key]) && run.timing[key] > 0,
        'Invalid duration for ' + key,
      );
    if (round)
      assert.deepEqual(
        run.requests,
        {},
        'Tracing must be disabled in measured runs',
      );
  }
  const times = (variant, key) =>
    runs
      .filter((r) => r.round && r.variant === variant)
      .map((r) => r.timing[key]);
  const metrics = operations.map((key) => {
    const a = times('stock', key),
      b = times('fork', key);
    const stockMs = median(a),
      forkMs = median(b);
    return {
      key,
      stockMs,
      forkMs,
      ratio: stockMs / forkMs,
      fasterPairs: a.filter((v, i) => v > b[i]).length,
      doubleSpeedPairs: a.filter((v, i) => v >= 2 * b[i]).length,
      pass: stockMs >= 2 * forkMs,
    };
  });
  return {
    pass: metrics.every((m) => m.pass),
    passed: metrics.filter((m) => m.pass).length,
    total: metrics.length,
    target: 2,
    rounds,
    chromium,
    metrics,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = score(
    JSON.parse(readFileSync(process.argv[2] || 'chatbench-disk.json', 'utf8')),
  );
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) process.exitCode = 1;
}
