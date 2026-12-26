const { mkdirSync, writeFileSync } = require('fs');
const { join } = require('path');
const { version } = require('rxdb/package.json');

const FILES = [
  'rx-storage-implementations.test.ts',
  'rx-storage-query-correctness.test.ts',
];
const dir = join(__dirname, '../../../tmp/rxdb-storage-suite');

/** Fetches test files from the installed RxDB release because the npm package omits them. */
async function download() {
  mkdirSync(dir, { recursive: true });
  for (const file of FILES) {
    const url = `https://raw.githubusercontent.com/pubkey/rxdb/${version}/test/unit/${file}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} for ${url}`);
    writeFileSync(join(dir, file), await response.text());
  }
}

download();
