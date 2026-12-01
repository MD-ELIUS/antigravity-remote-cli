import test from 'node:test';
import assert from 'node:assert/strict';
import {
  timingSafeEqualStr,
  extractApiKeyFromRequest,
  createRateLimitedAuth,
} from '../src/auth.js';

test('timingSafeEqualStr compares strings safely', () => {
  assert.equal(timingSafeEqualStr('secret-123', 'secret-123'), true);
  assert.equal(timingSafeEqualStr('secret-123', 'secret-124'), false);
  assert.equal(timingSafeEqualStr('short', 'longer-key'), false);
  assert.equal(timingSafeEqualStr(null, 'secret'), false);
});

test('extractApiKeyFromRequest reads Bearer and x-api-key headers (ignores query)', () => {
  const mkReq = (headers = {}, query = {}) => ({
    header: (name) => headers[name.toLowerCase()] || '',
    query,
  });

  assert.equal(
    extractApiKeyFromRequest(mkReq({ authorization: 'Bearer my-key' })),
    'my-key'
  );
  assert.equal(
    extractApiKeyFromRequest(mkReq({ 'x-api-key': 'hdr-key' })),
    'hdr-key'
  );
  assert.equal(
    extractApiKeyFromRequest(mkReq({}, { key: 'qry-key' })),
    ''
  );
});

test('createRateLimitedAuth verifies valid keys and locks out after 5 failures', () => {
  const auth = createRateLimitedAuth('valid-secret-key');
  const ip = '192.168.1.50';

  assert.deepEqual(auth.verifyToken(ip, 'valid-secret-key'), {
    ok: true,
    locked: false,
  });

  for (let i = 0; i < 4; i += 1) {
    const res = auth.verifyToken(ip, 'wrong-key');
    assert.equal(res.ok, false);
    assert.equal(res.locked, false);
  }

  const fifth = auth.verifyToken(ip, 'wrong-key');
  assert.equal(fifth.ok, false);
  assert.equal(fifth.locked, true);

  // Even a valid token is blocked while IP is locked out
  const whileLocked = auth.verifyToken(ip, 'valid-secret-key');
  assert.equal(whileLocked.ok, false);
  assert.equal(whileLocked.locked, true);
});
