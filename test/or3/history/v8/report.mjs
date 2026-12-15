// Run with Node to create an offline viewer. Each operation uses paired
// trials, never an aggregate speedup across unrelated tasks.
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const load = (file) =>
  JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const data = ['final.json', 'first-pass.json'].map((file) => {
  const { runs, disk, rounds } = load(file);
  assert.ok(disk && rounds === 6 && runs.length === 14);
  assert.equal(
    new Set(runs.map((r) => [r.digest, r.messages, r.sidebar, r.family].join()))
      .size,
    1,
  );
  return runs
    .filter((r) => r.round !== 0)
    .map(({ variant, round, timing }) => ({ variant, round, timing }));
});
const ops = {
  recent: 'Read 51 recent threads',
  filter: 'Filter 1,000 thread titles',
  sidebar: 'Read sidebar page',
  family: 'Expand thread family',
  short: 'Load 10 messages',
  long: 'Load 5,000 messages',
  bulkGet: 'Read 1,000 messages by ID',
  searchSource: 'Load search data',
  searchIndex: 'Build search index',
  refresh: 'Refresh search after 1,000 edits',
  refreshAgain: 'Refresh search after one more edit',
  attachmentScan: 'Scan for an absent attachment',
  turn: 'Save a user and assistant turn',
  changedBulkPut: 'Change 1,000 messages',
  bulkPut: 'Rewrite 1,000 unchanged messages',
  seed: 'Populate workspace',
};
function render(data, ops) {
  const el = (id) => document.getElementById(id);
  const median = (list) => {
    const a = [...list].sort((x, y) => x - y);
    return (a[2] + a[3]) / 2;
  };
  const fmt = (value) => value.toFixed(2);
  let selected = 'recent';
  function update() {
    const sample = data[el('version').selectedIndex];
    const pairs = Object.fromEntries(
      Object.keys(ops).map((key) => [
        key,
        ['stock', 'fork'].map((name) =>
          sample.filter((r) => r.variant === name).map((r) => r.timing[key]),
        ),
      ]),
    );
    el('rows').innerHTML = Object.entries(ops)
      .map(([key, title]) => {
        const [a, b] = pairs[key],
          stock = median(a),
          fork = median(b);
        const wins = a.filter((v, i) => v > b[i]).length;
        return (
          '<tr><td><button data-id="' +
          key +
          '" aria-pressed="' +
          (selected === key) +
          '">' +
          title +
          '</button></td><td>' +
          fmt(stock) +
          '</td><td>' +
          fmt(fork) +
          '</td><td class="' +
          (stock > fork ? 'pos' : 'neg') +
          '">' +
          fmt(stock / fork) +
          '×</td><td>' +
          wins +
          '/6</td></tr>'
        );
      })
      .join('');
    const [a, b] = pairs[selected],
      x = median(a),
      y = median(b);
    const max = Math.max(...a, ...b);
    el('heading').textContent = ops[selected];
    const bar = (value, cls) =>
      '<div class="bar"><div><i class="' +
      cls +
      '" style="width:' +
      (value / max) * 100 +
      '%"></i></div>' +
      fmt(value) +
      '</div>';
    el('plot').innerHTML = a
      .map(
        (v, i) =>
          '<div class="pair"><span>' +
          (i + 1) +
          '</span><div>' +
          bar(v, 'stock') +
          bar(b[i], 'fork') +
          '</div></div>',
      )
      .join('');
    el('delta').textContent =
      'The fork took ' +
      Math.abs((y / x - 1) * 100).toFixed(1) +
      '% ' +
      (x > y ? 'less' : 'more') +
      ' time at the median.';
    el('target').textContent =
      'An 80× speedup would require ' +
      (x / 80).toFixed(3) +
      ' ms. The measured median was ' +
      fmt(y) +
      ' ms.';
  }
  el('version').onchange = update;
  el('rows').onclick = (e) => {
    const id = e.target.dataset.id;
    if (!id) return;
    selected = id;
    update();
    el('rows')
      .querySelector('[data-id="' + selected + '"]')
      .focus({ preventScroll: true });
    if (matchMedia('(max-width:900px)').matches) el('heading').scrollIntoView();
  };
  update();
}
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OR3 Chat • Dexie profile</title>
<style>
*{box-sizing:border-box}body{font:15px/1.52 system-ui,sans-serif;background:#f6f6f2;color:#172d39;font-variant-numeric:tabular-nums;margin:0}
main{max-width:1270px;margin:auto;padding:42px 24px}h1,h2,p{margin:0 0 12px}h1{letter-spacing:-.04em;font-size:clamp(28px,4vw,44px);line-height:1.06}
h2{font-size:20px;line-height:1.32;letter-spacing:-.02em;scroll-margin-top:25px}p{max-width:850px;color:#465d66}
.tag{font-size:12px;color:#116653;font-weight:700;letter-spacing:.13em;text-transform:uppercase}label{font-weight:650;margin-right:10px}select{max-width:100%;font:inherit;color:inherit;background:white;padding:7px;border:1px solid #b8c5c5;border-radius:7px}
article{display:grid;grid-template-columns:1.8fr 1fr;gap:18px;margin:20px 0;align-items:start}section,aside{min-width:0;border:1px solid #dde3e1;background:white;padding:20px;border-radius:16px}
table{width:100%;text-align:right;font-size:14px;border-collapse:collapse}td,th{border-bottom:1px solid #e5eceb;padding:8px 6px}th{font-size:12px;color:#677a83}td:first-child,th:first-child{text-align:left}
button{color:#204779;background:none;border:0;padding:0;font:inherit;text-align:left;cursor:pointer}button:hover{text-decoration:underline}
tr:has([aria-pressed=true]){background:#e2f5ed}button[aria-pressed=true]{font-weight:700;color:#17473c}.pos{color:#076950}.neg{color:#a2381c}
.bar{display:grid;grid-template-columns:1fr 78px;align-items:center;text-align:right}i{display:block;height:10px;border-radius:1px 3px 3px 1px}.fork{background:#078368}.stock{background:#586fac}
.pair{display:grid;grid-template-columns:24px 1fr;align-items:center;padding:9px 0;border-bottom:1px solid #e4ebeb;font-size:13px}.key i{width:11px;display:inline-block;margin-right:5px}
.key{font-size:13px;margin-right:15px}#plot{margin:10px 0 16px}#delta{font-weight:650;color:#153c47}
small{font-size:13px;color:#576b72}.scroll{overflow:auto}
@media(max-width:900px){article{grid-template-columns:1fr}main{padding:26px 12px}section,aside{padding:12px}table{min-width:530px}}
</style>
<main><p class="tag">OR3 Chat 0.1.148 · Chromium 156 · IndexedDB</p>
<h1>Stock Dexie vs. OR3 Dexie</h1>
<p>Both builds used the same OR3 Chat code and disposable workspaces with 1,000 threads and 14,990 messages. The fork kept the standard Dexie API. Each pair ran in separate disk profiles with alternating order.</p>
<label for="version">Comparison</label><select id="version"><option>Final build vs. Dexie 4.4.7</option><option>First pass vs. Dexie 4.4.7</option></select>
<article><section><h2>Median time in milliseconds</h2>
<small>Choose a row to inspect all six pairs. A ratio over 1× means the fork was faster.</small>
<div class="scroll"><table><thead><tr><th>Operation</th><th>Stock</th><th>Fork</th><th>Stock / fork</th><th>Fork wins</th></tr></thead><tbody id="rows"></tbody></table></div></section>
<aside aria-live="polite"><h2 id="heading"></h2><span class="key"><i class="stock"></i>Stock</span><span class="key"><i class="fork"></i>Fork</span><div id="plot"></div><p id="delta"></p><p id="target"></p><small>All bars use the same scale within the selected operation. Lower times are faster.</small></aside></article>
<h2>What the timings cover</h2><p>Long conversations varied. In the final mixed workload the fork took 205.30 ms to load 5,000 messages compared with 161.90 ms for stock. A separate 16-pair test of just this operation measured 160.65 ms for the fork and 179.40 ms for stock. The fork won 12 of those pairs.</p><p>The first pass used cursor iteration for the recent-thread query. The final version reads a bounded prefix and resumes with a cursor if the filter needs more rows. Both include the same checks for row order, committed edits and search content.</p>
<p>These are local operations on synthetic data in the development app. One warm-up per package was excluded. The attachment scan reproduces the no-match query without deleting any files. Search refresh measures resource preparation. It excludes rebuilding the search index. The tests exclude model calls, network sync and full UI rendering.</p>
</main><script>(${render.toString()})(${JSON.stringify(data)},${JSON.stringify(ops)})</script></html>`;
writeFileSync(process.argv[2] || 'or3-chat-profile.html', html);
