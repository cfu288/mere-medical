// Downloads RxDB's own storage tests for CI to run against Mere's custom
// RxDB storage. Mere's storage relies on RxDB internals that can change in
// any release, and the RxDB npm package omits these test files, so this
// script fetches them for the installed version.

const { mkdirSync, writeFileSync } = require('fs');
const { join } = require('path');
const { version } = require('rxdb/package.json');

const FILES = [
  'rx-storage-implementations.test.ts',
  'rx-storage-query-correctness.test.ts',
];
const dir = join(__dirname, '../../../tmp/rxdb-storage-suite');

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
