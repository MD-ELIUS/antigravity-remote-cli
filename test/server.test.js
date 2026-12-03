import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import WebSocket from 'ws';
import { createServer, attachWebSocketServer } from '../src/server.js';
import { revokeSessionById } from '../src/auth.js';

function startTestServer(apiKey, { sessionsFile, onNewChallenge } = {}) {
  const app = createServer({
    apiKey,
    cdpUrl: 'http://127.0.0.1:59999', // Unreachable dummy port for unit tests
    projectsDir: path.resolve('.'),
    defaultProject: '.',
    sessionsFile,
    onNewChallenge,
  });
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, { apiKey, cdpUrl: 'http://127.0.0.1:59999', sessionsFile });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, wss, baseUrl: `http://127.0.0.1:${addr.port}`, wsBase: `ws://127.0.0.1:${addr.port}` });
    });
  });
}

test('server serves modular Web UI assets and enforces API key on /api/*', async (t) => {
  const apiKey = 'test-api-key-12345';
  const { server, baseUrl } = await startTestServer(apiKey);
  t.after(() => new Promise((res) => server.close(res)));

  // Static UI assets should load with 200
  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.match(indexHtml, /href="\/styles\.css"/);
  assert.match(indexHtml, /src="\/app\.js"/);

  const cssRes = await fetch(`${baseUrl}/styles.css`);
  assert.equal(cssRes.status, 200);

  const jsRes = await fetch(`${baseUrl}/app.js`);
  assert.equal(jsRes.status, 200);

  // Unauthenticated /api/* must fail with 401
  const unauthRes = await fetch(`${baseUrl}/api/projects`);
  assert.equal(unauthRes.status, 401);

  // Authenticated /api/projects must succeed
  const authRes = await fetch(`${baseUrl}/api/projects`, {
    headers: { 'x-api-key': apiKey },
  });
  assert.equal(authRes.status, 200);
  const data = await authRes.json();
  assert.equal(data.ok, true);
  assert.ok(Array.isArray(data.projects));
});

test('2-step OTP pairing issues device token and revoking disconnects WebSocket + blocks REST', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-srv-otp-'));
  const sessionsFile = path.join(tmpDir, 'sessions.json');
  let printedCode = '';
  const apiKey = 'master-test-key-999';
  const { server, wss, baseUrl, wsBase } = await startTestServer(apiKey, {
    sessionsFile,
    onNewChallenge: ({ code }) => { printedCode = code; },
  });
  t.after(() => {
    wss.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return new Promise((res) => server.close(res));
  });

  // Request OTP
  const reqRes = await fetch(`${baseUrl}/api/pair/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceName: 'Test Phone', clientType: 'android' }),
  });
  assert.equal(reqRes.status, 200);
  const reqJson = await reqRes.json();
  assert.equal(reqJson.ok, true);
  assert.match(printedCode, /^\d{6}$/);

  // Verify OTP
  const verRes = await fetch(`${baseUrl}/api/pair/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId: reqJson.challengeId, code: printedCode }),
  });
  assert.equal(verRes.status, 200);
  const verJson = await verRes.json();
  assert.equal(verJson.ok, true);
  assert.ok(verJson.token.startsWith('ag_dev_'));

  // Device token accesses REST and WebSocket
  const projRes = await fetch(`${baseUrl}/api/projects`, {
    headers: { Authorization: `Bearer ${verJson.token}` },
  });
  assert.equal(projRes.status, 200);

  const ws = new WebSocket(`${wsBase}/ws?key=${encodeURIComponent(verJson.token)}`);
  await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });

  // Revoke session -> active WebSocket closes with 4001 and REST returns 401
  const closedPromise = new Promise((res) => ws.once('close', (code) => res(code)));
  revokeSessionById(verJson.sessionId, sessionsFile);
  const closeCode = await closedPromise;
  assert.equal(closeCode, 4001);

  const revokedRes = await fetch(`${baseUrl}/api/projects`, {
    headers: { Authorization: `Bearer ${verJson.token}` },
  });
  assert.equal(revokedRes.status, 401);
});
