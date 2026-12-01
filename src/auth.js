import crypto from 'node:crypto';

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes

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

export function createRateLimitedAuth(apiKey) {
  const failuresByIp = new Map();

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
    if (entry.count >= MAX_FAILED_ATTEMPTS) {
      entry.lockedUntil = Date.now() + LOCKOUT_MS;
    }
    failuresByIp.set(ip, entry);
    return entry;
  }

  function recordSuccess(ip) {
    failuresByIp.delete(ip);
  }

  function verifyToken(ip, token) {
    if (isLockedOut(ip)) {
      return { ok: false, locked: true };
    }
    if (!timingSafeEqualStr(token, apiKey)) {
      const entry = recordFailure(ip);
      return { ok: false, locked: Boolean(entry.lockedUntil) };
    }
    recordSuccess(ip);
    return { ok: true, locked: false };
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
        error: 'Unauthorized: invalid or missing Authorization: Bearer <apiKey> header.',
      });
    }
    return next();
  }

  return { middleware, verifyToken };
}
