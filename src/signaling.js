import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

export const DEFAULT_NOSTR_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.snort.social',
];

const STATE_DIR = path.join(os.homedir(), '.antigravity-remote');
const CONFIG_PATH = path.join(STATE_DIR, 'config.json');

// secp256k1 curve parameters for BIP-340 Schnorr Nostr event signing
const SECP256K1_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const SECP256K1_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const SECP256K1_GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;

function mod(a, m) {
  const res = a % m;
  return res >= 0n ? res : res + m;
}

function modPow(base, exp, m) {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = mod(result * b, m);
    b = mod(b * b, m);
    e >>= 1n;
  }
  return result;
}

function modInv(a, m) {
  return modPow(a, m - 2n, m);
}

function pointAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  if (x1 === x2 && y1 !== y2) return null;
  const lam =
    x1 === x2
      ? mod(3n * x1 * x1 * modInv(2n * y1, SECP256K1_P), SECP256K1_P)
      : mod((y2 - y1) * modInv(x2 - x1, SECP256K1_P), SECP256K1_P);
  const x3 = mod(lam * lam - x1 - x2, SECP256K1_P);
  const y3 = mod(lam * (x1 - x3) - y1, SECP256K1_P);
  return [x3, y3];
}

function pointMul(k, point = [SECP256K1_GX, SECP256K1_GY]) {
  let result = null;
  let addend = point;
  let scalar = k;
  while (scalar > 0n) {
    if (scalar & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return result;
}

function bytesToBigInt(buf) {
  return BigInt('0x' + buf.toString('hex'));
}

function bigIntTo32Bytes(n) {
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
}

function taggedHash(tag, ...chunks) {
  const tagHash = crypto.createHash('sha256').update(tag, 'utf8').digest();
  const h = crypto.createHash('sha256');
  h.update(tagHash);
  h.update(tagHash);
  for (const c of chunks) h.update(c);
  return h.digest();
}

function schnorrSign(msg32, privKeyHex) {
  let d = BigInt('0x' + privKeyHex);
  const P = pointMul(d);
  if (P[1] % 2n !== 0n) d = SECP256K1_N - d;
  const px = bigIntTo32Bytes(P[0]);

  const aux = crypto.randomBytes(32);
  const t = bytesToBigInt(bigIntTo32Bytes(d)) ^ bytesToBigInt(taggedHash('BIP0340/aux', aux));
  const rand = taggedHash('BIP0340/nonce', bigIntTo32Bytes(t), px, msg32);
  let k = mod(bytesToBigInt(rand), SECP256K1_N);
  if (k === 0n) throw new Error('Invalid Schnorr nonce');

  const R = pointMul(k);
  if (R[1] % 2n !== 0n) k = SECP256K1_N - k;
  const rx = bigIntTo32Bytes(R[0]);

  const e = mod(bytesToBigInt(taggedHash('BIP0340/challenge', rx, px, msg32)), SECP256K1_N);
  const s = mod(k + e * d, SECP256K1_N);
  return {
    pubkeyHex: px.toString('hex'),
    sigHex: Buffer.concat([rx, bigIntTo32Bytes(s)]).toString('hex'),
  };
}

export function getPublicKeyHex(privKeyHex) {
  const P = pointMul(BigInt('0x' + privKeyHex));
  return bigIntTo32Bytes(P[0]).toString('hex');
}

/**
 * Load or generate persistent E2EE identity & API credentials in `~/.antigravity-remote/config.json` (mode 0600).
 */
export function ensureIdentityConfig({ customKey = '', rotateKey = false } = {}) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

  let existing = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      existing = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
    } catch {
      existing = {};
    }
  }

  let apiKey = typeof existing.apiKey === 'string' ? existing.apiKey.trim() : '';
  const explicit = String(customKey || '').trim();
  if (explicit && !rotateKey) {
    if (explicit.length < 12) {
      throw new Error('Custom API key must be at least 12 characters long.');
    }
    apiKey = explicit;
  } else if (rotateKey || !apiKey) {
    apiKey = crypto.randomBytes(32).toString('base64url');
  }

  const pairId =
    typeof existing.pairId === 'string' && /^[a-f0-9]{32,}$/i.test(existing.pairId)
      ? existing.pairId
      : crypto.randomBytes(32).toString('hex');

  const sharedSecret =
    typeof existing.sharedSecret === 'string' && /^[a-f0-9]{64}$/i.test(existing.sharedSecret)
      ? existing.sharedSecret
      : crypto.randomBytes(32).toString('hex');

  const nostrPrivKey =
    typeof existing.nostrPrivKey === 'string' && /^[a-f0-9]{64}$/i.test(existing.nostrPrivKey)
      ? existing.nostrPrivKey
      : crypto.randomBytes(32).toString('hex');

  const nextConfig = {
    ...existing,
    apiKey,
    pairId,
    sharedSecret,
    nostrPrivKey,
  };

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(nextConfig, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // chmod best-effort on Windows
  }

  return nextConfig;
}

export function saveConfigFields(updates) {
  const current = ensureIdentityConfig();
  const next = { ...current, ...updates };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // chmod best-effort on Windows
  }
  return next;
}

/**
 * Encrypt JSON payload with 32-byte hex AES-256-GCM key.
 */
export function encryptPayload(payloadObj, sharedSecretHex) {
  const key = Buffer.from(sharedSecretHex, 'hex');
  if (key.length !== 32) {
    throw new Error('sharedSecret must be a 32-byte hex string.');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ciphertext.toString('base64'),
  });
}

export function decryptPayload(encryptedJson, sharedSecretHex) {
  const key = Buffer.from(sharedSecretHex, 'hex');
  const parsed = typeof encryptedJson === 'string' ? JSON.parse(encryptedJson) : encryptedJson;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(parsed.ct, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString('utf8'));
}

export function buildSignedNostrEvent({ pairId, encryptedContent, nostrPrivKey }) {
  const pubkey = getPublicKeyHex(nostrPrivKey);
  const created_at = Math.floor(Date.now() / 1000);
  const kind = 30078; // NIP-78 replaceable application-specific data
  const tags = [
    ['d', `ag-remote:${pairId}`],
    ['t', 'antigravity-remote'],
  ];

  const serialized = JSON.stringify([0, pubkey, created_at, kind, tags, encryptedContent]);
  const idBuf = crypto.createHash('sha256').update(serialized, 'utf8').digest();
  const id = idBuf.toString('hex');
  const { sigHex } = schnorrSign(idBuf, nostrPrivKey);

  return { id, pubkey, created_at, kind, tags, content: encryptedContent, sig: sigHex };
}

function publishToSingleRelay(relayUrl, event, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    let ws;
    const finish = (ok, detail = '') => {
      if (settled) return;
      settled = true;
      try {
        ws?.close();
      } catch {
        // ignore
      }
      resolve({ relay: relayUrl, ok, detail });
    };

    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    timer.unref?.();

    try {
      ws = new WebSocket(relayUrl);
      ws.on('open', () => {
        ws.send(JSON.stringify(['EVENT', event]));
      });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          if (Array.isArray(msg) && msg[0] === 'OK' && msg[1] === event.id) {
            clearTimeout(timer);
            finish(Boolean(msg[2]), msg[3] || '');
          }
        } catch {
          // ignore
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        finish(false, err?.message || 'error');
      });
      ws.on('close', () => {
        clearTimeout(timer);
        finish(false, 'closed');
      });
    } catch (err) {
      clearTimeout(timer);
      finish(false, err?.message || 'failed');
    }
  });
}

/**
 * Encrypt active endpoints with AES-256-GCM and publish to decentralized Nostr relays.
 */
export async function publishEndpointsToNostr({
  pairId,
  sharedSecret,
  nostrPrivKey,
  endpoints,
  relays = DEFAULT_NOSTR_RELAYS,
}) {
  const payload = {
    pairId,
    localUrl: endpoints?.localUrl || null,
    tunnelUrl: endpoints?.tunnelUrl || null,
    tailscaleUrl: endpoints?.tailscaleUrl || null,
    updatedAt: new Date().toISOString(),
  };

  const encryptedContent = encryptPayload(payload, sharedSecret);
  const event = buildSignedNostrEvent({ pairId, encryptedContent, nostrPrivKey });
  const results = await Promise.all(relays.map((r) => publishToSingleRelay(r, event)));
  const publishedCount = results.filter((r) => r.ok).length;
  return { ok: publishedCount > 0, publishedCount, results };
}

export function buildMobilePairingPayload({
  pairId,
  sharedSecret,
  nostrPrivKey = null,
  apiKey = null,
  requiresOtp = false,
  relays = DEFAULT_NOSTR_RELAYS,
  tunnelUrl = null,
  funnelUrl = null,
  localUrl = null,
  tailscaleUrl = null,
}) {
  const pubkey = nostrPrivKey ? getPublicKeyHex(nostrPrivKey) : undefined;
  const bestUrl = funnelUrl || tunnelUrl || tailscaleUrl || localUrl || undefined;
  return JSON.stringify({
    protocolVersion: 2,
    pairId,
    secret: sharedSecret,
    sharedSecret,
    ...(pubkey ? { pubkey } : {}),
    ...(requiresOtp ? { requiresOtp: true } : {}),
    ...(apiKey && !requiresOtp ? { apiKey } : {}),
    relays,
    ...(bestUrl ? { url: bestUrl } : {}),
    ...(tunnelUrl ? { tunnelUrl } : {}),
    ...(funnelUrl ? { funnelUrl } : {}),
    ...(localUrl ? { localUrl } : {}),
    ...(tailscaleUrl ? { tailscaleUrl } : {}),
  });
}
