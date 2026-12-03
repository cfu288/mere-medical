// Mock window.crypto.randomUUID for all tests
global.window = global.window || {};
global.window.crypto = global.window.crypto || {};
global.window.crypto.randomUUID = jest.fn(() => {
  // Generate a unique UUID for each call to avoid conflicts in tests
  return `${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
});

// RxDB hashes schemas with WebCrypto; jsdom has neither TextEncoder nor crypto.subtle.
const {
  TextEncoder: NodeTextEncoder,
  TextDecoder: NodeTextDecoder,
} = require('util');
const { webcrypto } = require('crypto');
global.TextEncoder = global.TextEncoder || NodeTextEncoder;
global.TextDecoder = global.TextDecoder || NodeTextDecoder;
for (const c of [global.window.crypto, global.crypto].filter(Boolean)) {
  if (!c.subtle)
    Object.defineProperty(c, 'subtle', { value: webcrypto.subtle });
  if (!c.getRandomValues)
    c.getRandomValues = webcrypto.getRandomValues.bind(webcrypto);
}

// jsdom does not expose Node's structuredClone.
if (!global.structuredClone) {
  const v8 = require('v8');
  global.structuredClone = (value) => v8.deserialize(v8.serialize(value));
}
