// Points the import paths in RxDB's storage tests to the installed package,
// because the tests were written to run inside RxDB's own repository.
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
