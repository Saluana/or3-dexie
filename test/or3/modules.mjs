export const labModule =
  process.env.OR3_LAB_MODULE ||
  (process.env.OR3_MODULE?.endsWith('/dist/dexie.mjs')
    ? '../../tools/tmp/or3-lab.mjs'
    : '../../tools/tmp/modern/or3-lab.mjs');
