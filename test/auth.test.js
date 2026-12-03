import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  timingSafeEqualStr,
  extractApiKeyFromRequest,
  createRateLimitedAuth,
  createOtpPairingManager,
  loadSessions,
  revokeSessionById,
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
    isMaster: true,
    sessionId: null,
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

test('OTP pairing creates persistent hashed device session, rejects reuse, locks after 5 wrong codes, and revokes cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-auth-sess-'));
  const sessionsFile = path.join(tmpDir, 'sessions.json');
  const blockedHistoryFile = path.join(tmpDir, 'blocked-history.json');
  try {
    let latestCode = '';
    const otp = createOtpPairingManager({
      sessionsFile,
      blockedHistoryFile,
      onNewChallenge: ({ code }) => { latestCode = code; },
    });

    const req1 = otp.requestChallenge({ deviceName: 'Redmi Note 11', clientType: 'android', ip: '10.0.0.2' });
    assert.equal(req1.ok, true);
    assert.match(latestCode, /^\d{6}$/);

    // Wrong code 5 times locks challenge
    for (let i = 0; i < 4; i += 1) {
      const bad = otp.verifyChallenge({ challengeId: req1.challengeId, code: '000000' });
      assert.equal(bad.ok, false);
      assert.equal(bad.status, 401);
    }
    const fifthBad = otp.verifyChallenge({ challengeId: req1.challengeId, code: '000000' });
    assert.equal(fifthBad.ok, false);
    assert.equal(fifthBad.status, 429);

    // Request a fresh challenge for a different IP (no cooldown)
    const req2 = otp.requestChallenge({ deviceName: 'Chrome Mobile', clientType: 'web', ip: '10.0.0.3' });
    assert.equal(req2.ok, true);
    const verified = otp.verifyChallenge({ challengeId: req2.challengeId, code: latestCode, ip: '10.0.0.3' });
    assert.equal(verified.ok, true);
    assert.ok(verified.token.startsWith('ag_dev_'));

    // Single-use: reusing same OTP fails
    const reuse = otp.verifyChallenge({ challengeId: req2.challengeId, code: latestCode });
    assert.equal(reuse.ok, false);

    // Session persists on disk without plaintext token
    const stored = loadSessions(sessionsFile);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].tokenHash.includes(verified.token), false);

    // Fresh auth instance (simulating PC/Daemon restart) still accepts the device token even if IP changes
    const authAfterRestart = createRateLimitedAuth('master-key', { sessionsFile });
    assert.equal(authAfterRestart.verifyToken('172.16.0.99', verified.token).ok, true);

    // Revoke session -> immediately rejected, Master Key still works
    revokeSessionById(verified.sessionId, sessionsFile);
    const afterRevoke = authAfterRestart.verifyToken('172.16.0.99', verified.token);
    assert.equal(afterRevoke.ok, false);
    assert.equal(afterRevoke.revoked, true);
    assert.equal(authAfterRestart.verifyToken('172.16.0.99', 'master-key').ok, true);

    // 2 locked OTP challenges from the same IP trigger 5-minute IP lockout
    const ipBad = '10.0.0.88';
    for (let c = 0; c < 2; c += 1) {
      const ch = otp.requestChallenge({ deviceName: 'Bot', clientType: 'web', ip: ipBad });
      assert.equal(ch.ok, true);
      for (let i = 0; i < 5; i += 1) {
        otp.verifyChallenge({ challengeId: ch.challengeId, code: '000000', ip: ipBad });
      }
    }
    const lockedReq = otp.requestChallenge({ deviceName: 'Bot', clientType: 'web', ip: ipBad });
    assert.equal(lockedReq.ok, false);
    assert.equal(lockedReq.status, 429);
    assert.equal(otp.getLockedIps().some((x) => x.ip === ipBad), true);
    assert.equal(otp.unblockIp(ipBad), true);
    assert.equal(otp.getLockedIps().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
