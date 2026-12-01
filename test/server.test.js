import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createServer } from '../src/server.js';

function startTestServer(apiKey) {
  const app = createServer({
    apiKey,
    cdpUrl: 'http://127.0.0.1:59999', // Unreachable dummy port for unit tests
    projectsDir: path.resolve('.'),
    defaultProject: '.',
  });
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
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
