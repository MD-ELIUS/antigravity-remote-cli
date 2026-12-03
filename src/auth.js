import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes
const OTP_TTL_MS = 2 * 60 * 1000; // 120 seconds
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 15 * 1000; // 15 seconds
const LAST_SEEN_TOUCH_MS = 30 * 1000; // debounce disk writes

export const DEFAULT_SESSIONS_FILE = path.join(os.homedir(), '.antigravity-remote', 'sessions.json');
export const DEFAULT_BLOCKED_HISTORY_FILE = path.join(os.homedir(), '.antigravity-remote', 'blocked-history.json');

export function loadBlockedHistory(historyFile = DEFAULT_BLOCKED_HISTORY_FILE) {
  try {
    if (!fs.existsSync(historyFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendBlockedHistory({ ip, reason, lockedUntil }, historyFile = DEFAULT_BLOCKED_HISTORY_FILE) {
  try {
    const list = loadBlockedHistory(historyFile);
    list.unshift({
      ip: String(ip || 'unknown'),
      reason: String(reason || 'Locked'),
      blockedAt: new Date().toISOString(),
      unblocksAt: lockedUntil ? new Date(lockedUntil).toISOString() : null,
    });
    const trimmed = list.slice(0, 50);
    fs.mkdirSync(path.dirname(historyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(historyFile, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
  } catch {
    // Ignore non-fatal history log write errors
  }
}

export function clearBlockedHistory(historyFile = DEFAULT_BLOCKED_HISTORY_FILE) {
  try {
    if (fs.existsSync(historyFile)) fs.unlinkSync(historyFile);
    return true;
  } catch {
    return false;
  }
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function extractApiKeyFromRequest(req) {
  const authHeader = req.header?.('authorization') || req.headers?.authorization || '';
  if (typeof authHeader === 'string' && /^bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^bearer\s+/i, '').trim();
  }
  const xApiKey = req.header?.('x-api-key') || req.headers?.['x-api-key'] || '';
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return '';
}

export function getClientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

export function loadSessions(sessionsFile = DEFAULT_SESSIONS_FILE) {
  try {
    if (!fs.existsSync(sessionsFile)) return [];
    const raw = fs.readFileSync(sessionsFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveSessions(sessions, sessionsFile = DEFAULT_SESSIONS_FILE) {
  fs.mkdirSync(path.dirname(sessionsFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(sessionsFile, JSON.stringify(sessions, null, 2), { mode: 0o600 });
}

export function revokeSessionById(sessionId, sessionsFile = DEFAULT_SESSIONS_FILE) {
  const list = loadSessions(sessionsFile);
  const target = list.find((s) => s.id === sessionId);
  if (!target) return null;
  target.revoked = true;
  target.revokedAt = new Date().toISOString();
  saveSessions(list, sessionsFile);
  return target;
}

export function revokeAllSessions(sessionsFile = DEFAULT_SESSIONS_FILE) {
  const list = loadSessions(sessionsFile);
  const now = new Date().toISOString();
  let count = 0;
  for (const s of list) {
    if (!s.revoked) {
      s.revoked = true;
      s.revokedAt = now;
      count += 1;
    }
  }
  saveSessions(list, sessionsFile);
  return count;
}

export function clearRevokedSessions(sessionsFile = DEFAULT_SESSIONS_FILE) {
  const list = loadSessions(sessionsFile);
  const kept = list.filter((s) => !s.revoked);
  const removed = list.length - kept.length;
  if (removed > 0) saveSessions(kept, sessionsFile);
  return removed;
}

export function createRateLimitedAuth(
  apiKey,
  { sessionsFile = DEFAULT_SESSIONS_FILE, blockedHistoryFile = DEFAULT_BLOCKED_HISTORY_FILE } = {}
) {
  const failuresByIp = new Map();
  const lastTouchBySession = new Map();

  function isLockedOut(ip) {
    const entry = failuresByIp.get(ip);
    if (!entry) return false;
    if (entry.lockedUntil && Date.now() < entry.lockedUntil) {
      return true;
    }
    if (entry.lockedUntil && Date.now() >= entry.lockedUntil) {
      failuresByIp.delete(ip);
    }
    return false;
  }

  function recordFailure(ip) {
    const entry = failuresByIp.get(ip) || { count: 0, lockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= MAX_FAILED_ATTEMPTS && !entry.lockedUntil) {
      entry.lockedUntil = Date.now() + LOCKOUT_MS;
      appendBlockedHistory({ ip, reason: 'Auth Lock (bad API key)', lockedUntil: entry.lockedUntil }, blockedHistoryFile);
    }
    failuresByIp.set(ip, entry);
    return entry;
  }

  function getLockedIps() {
    const now = Date.now();
    const out = [];
    for (const [ip, entry] of failuresByIp.entries()) {
      if (entry.lockedUntil && now < entry.lockedUntil) {
        out.push({ ip, reason: 'Auth Lock', remainingSec: Math.ceil((entry.lockedUntil - now) / 1000) });
      }
    }
    return out;
  }

  function unblockIp(ip) {
    return failuresByIp.delete(ip);
  }

  function recordSuccess(ip) {
    failuresByIp.delete(ip);
  }

  function verifyDeviceToken(ip, token) {
    if (typeof token !== 'string' || !token.startsWith('ag_dev_')) {
      return null;
    }
    const candidateHash = sha256Hex(token);
    const list = loadSessions(sessionsFile);
    const matched = list.find((s) => s.tokenHash && timingSafeEqualStr(candidateHash, s.tokenHash));
    if (!matched) return null;

    if (matched.revoked) {
      return { ok: false, revoked: true, sessionId: matched.id };
    }
    if (matched.expiresAt && Date.now() >= Date.parse(matched.expiresAt)) {
      return { ok: false, expired: true, sessionId: matched.id };
    }

    const nowMs = Date.now();
    const prevTouch = lastTouchBySession.get(matched.id) || 0;
    if (nowMs - prevTouch >= LAST_SEEN_TOUCH_MS) {
      lastTouchBySession.set(matched.id, nowMs);
      matched.lastSeenAt = new Date(nowMs).toISOString();
      if (ip && ip !== 'unknown') matched.ip = ip;
      try {
        saveSessions(list, sessionsFile);
      } catch {
        // Ignore non-fatal metadata update errors
      }
    }

    return {
      ok: true,
      sessionId: matched.id,
      deviceName: matched.deviceName,
      clientType: matched.clientType,
    };
  }

  function verifyToken(ip, token) {
    if (isLockedOut(ip)) {
      return { ok: false, locked: true };
    }
    if (timingSafeEqualStr(token, apiKey)) {
      recordSuccess(ip);
      return { ok: true, locked: false, isMaster: true, sessionId: null };
    }

    const devRes = verifyDeviceToken(ip, token);
    if (devRes?.ok) {
      recordSuccess(ip);
      return {
        ok: true,
        locked: false,
        isMaster: false,
        sessionId: devRes.sessionId,
        deviceName: devRes.deviceName,
        clientType: devRes.clientType,
      };
    }

    const entry = recordFailure(ip);
    return {
      ok: false,
      locked: Boolean(entry.lockedUntil),
      revoked: Boolean(devRes?.revoked),
    };
  }

  function middleware(req, res, next) {
    const ip = getClientIp(req);
    const token = extractApiKeyFromRequest(req);
    const check = verifyToken(ip, token);

    if (check.locked) {
      return res.status(429).json({
        ok: false,
        error: 'Too many failed authentication attempts. Locked out for 5 minutes.',
      });
    }
    if (!check.ok) {
      return res.status(401).json({
        ok: false,
        revoked: Boolean(check.revoked),
        error: check.revoked
          ? 'Session revoked by host PC. Please pair again.'
          : 'Unauthorized: invalid or missing Authorization: Bearer <apiKey> header.',
      });
    }
    req.authSession = {
      isMaster: Boolean(check.isMaster),
      sessionId: check.sessionId || null,
      deviceName: check.deviceName || null,
    };
    return next();
  }

  return { middleware, verifyToken, getLockedIps, unblockIp };
}

/**
 * RAM-only 6-digit OTP pairing challenge manager.
 * Pending OTPs never touch disk; verified sessions are persisted to sessionsFile.
 */
export function createOtpPairingManager({
  sessionsFile = DEFAULT_SESSIONS_FILE,
  blockedHistoryFile = DEFAULT_BLOCKED_HISTORY_FILE,
  onNewChallenge = null,
} = {}) {
  const challenges = new Map();
  const lastRequestByIp = new Map();
  const otpFailuresByIp = new Map();

  function isOtpIpLocked(ip) {
    const rec = otpFailuresByIp.get(ip);
    if (!rec) return false;
    if (rec.lockedUntil && Date.now() < rec.lockedUntil) return true;
    if (rec.lockedUntil && Date.now() >= rec.lockedUntil) {
      otpFailuresByIp.delete(ip);
    }
    return false;
  }

  function recordOtpChallengeLock(ip) {
    const rec = otpFailuresByIp.get(ip) || { lockedChallenges: 0, lockedUntil: 0 };
    rec.lockedChallenges += 1;
    if (rec.lockedChallenges >= 2 && !rec.lockedUntil) {
      rec.lockedUntil = Date.now() + LOCKOUT_MS;
      appendBlockedHistory({ ip, reason: 'OTP Lock (10 bad codes)', lockedUntil: rec.lockedUntil }, blockedHistoryFile);
    }
    otpFailuresByIp.set(ip, rec);
    return Boolean(rec.lockedUntil);
  }

  function getLockedIps() {
    const now = Date.now();
    const out = [];
    for (const [ip, rec] of otpFailuresByIp.entries()) {
      if (rec.lockedUntil && now < rec.lockedUntil) {
        out.push({ ip, reason: 'OTP Lock', remainingSec: Math.ceil((rec.lockedUntil - now) / 1000) });
      }
    }
    return out;
  }

  function unblockIp(ip) {
    return otpFailuresByIp.delete(ip);
  }

  function pruneExpired() {
    const now = Date.now();
    for (const [id, entry] of challenges.entries()) {
      if (now > entry.expiresAt) {
        challenges.delete(id);
      }
    }
  }

  function requestChallenge({ deviceName = 'Unknown Device', clientType = 'web', ip = 'unknown' } = {}) {
    pruneExpired();
    if (isOtpIpLocked(ip)) {
      return {
        ok: false,
        status: 429,
        error: 'Too many failed pairing attempts. Locked out for 5 minutes.',
      };
    }
    const now = Date.now();
    const lastReq = lastRequestByIp.get(ip) || 0;
    const elapsed = now - lastReq;
    if (elapsed < OTP_RESEND_COOLDOWN_MS && challenges.size > 0) {
      const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
      return {
        ok: false,
        status: 429,
        cooldownSec: waitSec,
        error: `Please wait ${waitSec}s before requesting a new pairing code.`,
      };
    }

    // Invalidate previous pending challenges so only one active code exists at a time
    challenges.clear();
    lastRequestByIp.set(ip, now);

    const cleanName = String(deviceName || 'Unknown Device').trim().slice(0, 64) || 'Unknown Device';
    const cleanType = clientType === 'android' ? 'android' : 'web';
    const challengeId = crypto.randomBytes(16).toString('hex');
    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = now + OTP_TTL_MS;

    challenges.set(challengeId, {
      challengeId,
      code,
      codeHash: sha256Hex(code),
      deviceName: cleanName,
      clientType: cleanType,
      ip,
      createdAt: now,
      expiresAt,
      attempts: 0,
    });

    if (typeof onNewChallenge === 'function') {
      try {
        onNewChallenge({
          challengeId,
          code,
          deviceName: cleanName,
          clientType: cleanType,
          ip,
          expiresInSec: Math.round(OTP_TTL_MS / 1000),
        });
      } catch {
        // Ignore display errors
      }
    }

    return {
      ok: true,
      challengeId,
      expiresInSec: Math.round(OTP_TTL_MS / 1000),
    };
  }

  function verifyChallenge({ challengeId, code, ip = 'unknown' } = {}) {
    pruneExpired();
    if (!challengeId || typeof challengeId !== 'string') {
      return { ok: false, status: 400, error: 'Missing challengeId.' };
    }
    const entry = challenges.get(challengeId);
    if (!entry) {
      return { ok: false, status: 400, error: 'Invalid or expired pairing code. Request a new code.' };
    }
    if (Date.now() > entry.expiresAt) {
      challenges.delete(challengeId);
      return { ok: false, status: 410, error: 'Pairing code expired. Request a new code.' };
    }

    const cleanCode = String(code || '').replace(/\s+/g, '').trim();
    if (isOtpIpLocked(ip)) {
      return {
        ok: false,
        status: 429,
        attemptsLeft: 0,
        error: 'Too many failed pairing attempts. Locked out for 5 minutes.',
      };
    }
    if (!/^\d{6}$/.test(cleanCode) || !timingSafeEqualStr(sha256Hex(cleanCode), entry.codeHash)) {
      entry.attempts += 1;
      const attemptsLeft = Math.max(0, OTP_MAX_ATTEMPTS - entry.attempts);
      if (entry.attempts >= OTP_MAX_ATTEMPTS) {
        challenges.delete(challengeId);
        const ipLocked = recordOtpChallengeLock(ip);
        return {
          ok: false,
          status: 429,
          attemptsLeft: 0,
          error: ipLocked
            ? 'Too many failed pairing attempts. Locked out for 5 minutes.'
            : 'Too many incorrect code attempts. Pairing challenge locked.',
        };
      }
      return {
        ok: false,
        status: 401,
        attemptsLeft,
        error: `Incorrect code (${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left).`,
      };
    }

    // Single-use: consume challenge immediately
    challenges.delete(challengeId);
    otpFailuresByIp.delete(ip);

    const token = `ag_dev_${crypto.randomBytes(32).toString('hex')}`;
    const sessionId = `sess_${crypto.randomBytes(6).toString('hex')}`;
    const nowIso = new Date().toISOString();

    const list = loadSessions(sessionsFile).filter(
      (s) =>
        !(
          String(s.deviceName || '').trim().toLowerCase() === entry.deviceName.toLowerCase() &&
          s.clientType === entry.clientType
        )
    );
    list.push({
      id: sessionId,
      deviceName: entry.deviceName,
      clientType: entry.clientType,
      tokenHash: sha256Hex(token),
      ip: ip && ip !== 'unknown' ? ip : entry.ip,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      expiresAt: null,
      revoked: false,
      revokedAt: null,
    });
    saveSessions(list, sessionsFile);

    return {
      ok: true,
      token,
      sessionId,
      deviceName: entry.deviceName,
      clientType: entry.clientType,
    };
  }

  function getActiveChallengeForLocalDisplay() {
    pruneExpired();
    const first = challenges.values().next().value;
    if (!first) return null;
    return {
      code: first.code,
      deviceName: first.deviceName,
      clientType: first.clientType,
      ip: first.ip,
      expiresInSec: Math.max(1, Math.ceil((first.expiresAt - Date.now()) / 1000)),
    };
  }

  return {
    requestChallenge,
    verifyChallenge,
    getActiveChallengeForLocalDisplay,
    getLockedIps,
    unblockIp,
  };
}
