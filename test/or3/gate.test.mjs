import test from 'node:test';
import assert from 'node:assert/strict';
import { score, operations } from './gate.mjs';

function fixture() {
  return {
    disk: true,
    chromium: '156.0',
    threads: 1000,
    rounds: 6,
    runs: Array.from({ length: 14 }, (_, i) => {
      const round = Math.floor(i / 2);
      const variant = (i + round) % 2 ? 'fork' : 'stock';
      return {
        round,
        variant,
        digest: 1,
        messages: 14990,
        sidebar: 50,
        family: 2,
        requests: {},
        timing: Object.fromEntries(
          operations.map((key) => [
            key,
            !round ? 123 : variant === 'stock' ? 2 : 1,
          ]),
        ),
      };
    }),
  };
}

test('exact threshold passes, warm-ups excluded', () => {
  const result = score(fixture());
  assert.ok(result.pass);
  assert.equal(result.passed, 16);
  assert.ok(
    result.metrics.every((m) => m.doubleSpeedPairs === 6 && m.ratio === 2),
  );
});

test('one miss fails even when the displayed ratio rounds to 2.00', () => {
  const data = fixture();
  for (const row of data.runs)
    if (row.variant === 'fork') row.timing.turn = 1.00001;
  const result = score(data);
  assert.equal(result.passed, 15);
  assert.equal(result.pass, false);
});

test('missing, corrupted or unbalanced data cannot pass', () => {
  for (const change of [
    (d) => d.runs.pop(),
    (d) => d.runs[1].digest++,
    (d) => d.runs[3].messages--,
    (d) => (d.runs[4].variant = 'fork'),
    (d) => d.runs[4].round++,
    (d) => (d.disk = false),
    (d) => delete d.runs[2].timing.searchIndex,
    (d) => (d.runs[4].timing.long = NaN),
    (d) => (d.runs[8].timing.seed = 0),
    (d) => (d.runs[9].requests = { get: 1 }),
  ]) {
    const data = fixture();
    change(data);
    assert.throws(() => score(data));
  }
});
