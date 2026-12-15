// Generate an offline, self-contained report from the recorded measurements.
import { readFileSync, writeFileSync } from 'node:fs';

const datasets = ['after-disk', 'before-disk', 'before-memory'].map((file) =>
  JSON.parse(
    readFileSync(new URL('./' + file + '.json', import.meta.url), 'utf8'),
  )
    .runs.filter((r) => r.round > 0)
    .map(({ variant, round, timing }) => ({ variant, round, timing })),
);

function render(datasets) {
  const labels = {
    filter: 'Filter 1,000 thread titles',
    bulkGet: 'Read 1,000 messages by ID',
    short: 'Load 10 messages',
    long: 'Load 5,000 messages',
    turn: 'Save a user and assistant turn',
    bulkPut: 'Rewrite 1,000 messages',
    sidebar: 'Read sidebar page',
    family: 'Expand thread family',
    recent: 'Read 51 recent threads',
    searchSource: 'Load search data',
    searchIndex: 'Build search index',
    seed: 'Seed workspace',
  };
  const el = (id) => document.getElementById(id);
  const median = (list) => {
    const s = [...list].sort((a, b) => a - b);
    return (s[2] + s[3]) / 2;
  };
  let metric = 'filter';
  const ms = (n) =>
    n.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  function update() {
    const data = datasets[el('dataset').selectedIndex];
    const pairs = (key) =>
      ['stock', 'fork'].map((v) =>
        data.filter((r) => r.variant === v).map((r) => r.timing[key]),
      );
    const row = (key) => {
      const [a, b] = pairs(key),
        x = median(a),
        y = median(b);
      const delta = 100 * (y / x - 1);
      const wins = b.filter((v, i) => v < a[i]).length;
      return (
        '<tr><td><button data-key="' +
        key +
        '" aria-pressed="' +
        (key === metric) +
        '">' +
        labels[key] +
        '</button></td><td>' +
        ms(x) +
        '</td><td>' +
        ms(y) +
        '</td><td class="' +
        (delta < 0 ? 'win' : 'loss') +
        '">' +
        (delta > 0 ? '+' : '') +
        delta.toFixed(1) +
        '%</td><td>' +
        wins +
        '/6</td></tr>'
      );
    };
    el('results').innerHTML = Object.keys(labels).map(row).join('');
    const [a, b] = pairs(metric),
      max = Math.max(...a, ...b);
    el('metric').textContent = labels[metric];
    const bar = (v, css) =>
      '<div class="bar ' +
      css +
      '"><i style="width:' +
      (100 * v) / max +
      '%"></i><span>' +
      ms(v) +
      '</span></div>';
    el('chart').innerHTML = a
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
    el('detail').textContent =
      'Median time changed from ' +
      ms(median(a)) +
      ' to ' +
      ms(median(b)) +
      ' ms. The fork was faster in ' +
      b.filter((v, i) => v < a[i]).length +
      ' of 6 pairs.';
  }
  el('dataset').onchange = update;
  el('results').onclick = (e) => {
    if (!e.target.dataset.key) return;
    metric = e.target.dataset.key;
    update();
    el('results')
      .querySelector('[data-key="' + metric + '"]')
      .focus({ preventScroll: true });
    if (matchMedia('(max-width: 880px)').matches)
      el('metric').scrollIntoView({ block: 'start' });
  };
  update();
}

const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OR3 Chat · IndexedDB profile</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f7f9;color:#172338;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}main{max-width:1220px;margin:auto;padding:40px 24px}
h1,h2,p{margin:0 0 12px}h1{font-size:clamp(26px,4vw,43px);letter-spacing:-.04em;line-height:1.2}h2{font-size:19px;line-height:1.3}p{max-width:860px;color:#465368}.eyebrow{font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#11645d;font-size:12px}
section,aside{background:white;border-radius:14px;border:1px solid #dce2e9;padding:20px;min-width:0}article{display:grid;grid-template-columns:1.82fr 1fr;gap:16px;margin:17px 0}
label{display:block;font-weight:600;margin-top:20px}select{font:inherit;padding:7px 12px;max-width:100%;border:1px solid #abb5c3;color:#172338;background:white;border-radius:7px;margin:5px 0}
table{font-size:14px;width:100%;border-collapse:collapse}th,td{text-align:right;border-bottom:1px solid #e8edf3;padding:9px 6px}th{font-size:12px;color:#536074}td:first-child,th:first-child{text-align:left}button{font:inherit;color:#253e75;font-weight:530;border:0;background:none;cursor:pointer;text-align:left;padding:0}button:hover{text-decoration:underline}button[aria-pressed=true]{font-weight:740}tr:has([aria-pressed=true]){background:#ebf7f6}.win{color:#086b55}.loss{color:#a04220}
#chart{margin:16px 0}.pair{display:grid;grid-template-columns:24px 1fr;align-items:center;padding:8px 0;border-bottom:1px solid #edf0f3;font-size:13px}.bar{display:grid;grid-template-columns:1fr 70px;align-items:center;text-align:right}.bar i{height:10px;border-radius:0 3px 3px 0}.stock i,.key:first-child:before{background:#6478b7}.fork i,.key:last-child:before{background:#118575}.key{margin-right:16px;font-size:13px}.key:before{content:"";height:10px;width:10px;display:inline-block;margin-right:6px;border-radius:2px}
small{display:block;color:#586477;font-size:13px}.scroll{overflow:auto}footer{margin-top:24px}#metric{scroll-margin-top:16px}
@media(max-width:880px){article{grid-template-columns:1fr}main{padding:20px 10px}section,aside{padding:14px}table{min-width:525px}}
</style><main>
<p class="eyebrow">OR3 Chat 0.1.148 · Chromium 156 · Local IndexedDB</p>
<h1>Dexie 4.4.7 vs. OR3 Dexie</h1>
<p>The clearest gain was filtering thread titles. The tuned fork also improved bulk lookups at the median. Loading conversations and saving a turn showed no consistent speedup.</p>
<label for="dataset">Comparison</label>
<select id="dataset"><option>After tuning · Disk profiles</option><option>Before tuning · Disk profiles</option><option>Before tuning · Private contexts</option></select>
<article><section><h2>Median duration in milliseconds</h2><small>Select an operation to inspect each pair. Lower is faster.</small>
<div class="scroll"><table><thead><tr><th>Operation</th><th>Stock</th><th>Fork</th><th>Time change</th><th>Fork wins</th></tr></thead><tbody id="results"></tbody></table></div></section>
<aside aria-live="polite"><h2 id="metric"></h2><div><span class="key">Stock</span><span class="key">Fork</span></div><div id="chart"></div><p id="detail"></p><small>Each pair uses the same synthetic data. Package order alternated between pairs. Bars share a scale within the selected operation.</small></aside></article>
<footer><h2>How to interpret the results</h2><p>The app ran in a local development server with 1,000 threads and 14,990 messages. Each comparison excludes one warm-up per package. Timings cover local data operations, excluding rendering, network requests and model generation. Six pairs give an indication of variability.</p>
<p>The tuned fork reads up to 32 string-keyed records at a time. The initial version read the entire verified interval in one request. The title filter scans the table directly. The command palette uses its own search pipeline.</p></footer>
</main><script>(${render.toString()})(${JSON.stringify(datasets)})</script></html>`;
writeFileSync(process.argv[2] || 'or3-chat-profile.html', html);
