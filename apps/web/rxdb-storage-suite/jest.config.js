// Jest uses this config to run RxDB's storage test suite against Mere's
// encrypted storage. It remaps RxDB's internal test imports to the
// installed rxdb package.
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
