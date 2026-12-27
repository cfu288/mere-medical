// This config runs RxDB's own storage tests against Mere's encrypted storage,
// to catch mistakes that could lose records. Those tests were written to run
// inside RxDB's repository, so their import paths do not exist here. The
// mappings below (moduleNameMapper) point them to the installed RxDB package
// and to Mere's setup file.
const { join } = require('path');
const base = require('../jest.config.ts');

const root = join(__dirname, '../../..');

module.exports = {
  ...base,
  displayName: 'rxdb-storage-suite',
  preset: '../../../jest.preset.js',
  roots: [join(root, 'tmp/rxdb-storage-suite')],
  testMatch: ['**/*.test.ts'],
  globalSetup: '<rootDir>/../jest-global-setup.js',
  setupFilesAfterEnv: [
    '<rootDir>/../jest-setup-after-env.js',
    '<rootDir>/setup.ts',
  ],
  modulePaths: [join(root, 'node_modules')],
  moduleNameMapper: {
    '^\\./config\\.ts$': '<rootDir>/setup.ts',
    '^\\.\\./\\.\\./plugins/core/index\\.mjs$': 'rxdb',
    '^\\.\\./\\.\\./plugins/([a-z-]+)/index\\.mjs$': 'rxdb/plugins/$1',
    '^\\.\\./\\.\\./src/plugins/test-utils/.*$': 'rxdb/plugins/test-utils',
  },
};
