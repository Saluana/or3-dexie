// Check the actual npm tarball in an empty project, away from the monorepo.
// Use separate Node processes so Dexie's global singleton cannot mask a mismatch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

const scratch = await mkdtemp(join(tmpdir(), 'dexie-consumer-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const snapshot = (cwd) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
  import * as api from 'dexie';
  import { createRequire } from 'node:module';
  import assert from 'node:assert/strict';
  const require = createRequire(import.meta.url);
  const Dexie = require('dexie');
  assert.equal(api.Dexie, api.default);
  assert.equal(api.default, Dexie);
  const pkg = require('dexie/package.json');
  console.log(JSON.stringify({
    version: Dexie.semVer, name: pkg.name, exports: pkg.exports,
    cjs: Object.getOwnPropertyNames(Dexie).sort(), esm: Object.keys(api).sort()
  }));
`,
      ],
      { cwd, encoding: 'utf8' },
    ),
  );

try {
  await writeFile(
    join(scratch, 'package.json'),
    JSON.stringify({ private: true, type: 'module' }),
  );
  const file = execFileSync(
    npm,
    ['pack', '--silent', '--ignore-scripts', '--pack-destination', scratch],
    { cwd: resolve('../..'), encoding: 'utf8' },
  ).trim();
  execFileSync(
    npm,
    [
      'install',
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      './' + file,
    ],
    { cwd: scratch },
  );
  assert.deepEqual(snapshot(scratch), snapshot(process.cwd()));
  await writeFile(
    join(scratch, 'client.ts'),
    `
    import Dexie, { type Table, type Transaction, liveQuery } from 'dexie';
    type Row = { id: string; text: string };
    class Messages extends Dexie {
      messages!: Table<Row, string>;
      constructor() {
        super('client');
        this.version(1).stores({ messages: 'id' });
      }
    }
    const db = new Messages();
    const subscription = liveQuery(() => db.messages.toArray()).subscribe(rows => rows.map(row => row.id));
    async function update() {
      const key: string = await db.transaction('rw', db.messages, async (tx: Transaction) => {
        return db.messages.put({ id: 'one', text: 'hello' });
      });
      const row: Row | undefined = await db.messages.get(key);
      subscription.unsubscribe();
      return row;
    }
  `,
  );
  execFileSync(
    process.execPath,
    [
      resolve('../../node_modules/typescript/bin/tsc'),
      '--strict',
      '--noEmit',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      'client.ts',
    ],
    { cwd: scratch, stdio: 'inherit' },
  );
  console.log(
    'Packed package matches stock exports and passes the TypeScript client check',
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
