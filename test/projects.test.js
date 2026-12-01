import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { resolveSafePath, listFiles, writeFileContent, readFileContent } from '../src/projects.js';

test('resolveSafePath allows paths inside projectsDir and blocks traversal', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-proj-test-'));
  try {
    const sub = path.join(root, 'src');
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(sub, 'index.js'), 'console.log(1);\n', 'utf8');

    const safe = resolveSafePath(root, 'src/index.js');
    assert.equal(safe.resolved, path.join(root, 'src', 'index.js'));

    assert.throws(() => resolveSafePath(root, '../../etc/passwd'), /Path traversal|Access denied/i);
    assert.throws(() => resolveSafePath(root, '..\\..\\Windows\\System32'), /Path traversal|Access denied/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('writeFileContent, readFileContent, and listFiles operate safely within workspace', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-files-test-'));
  try {
    await writeFileContent(root, 'notes.txt', 'hello world', '.');
    const read = await readFileContent(root, 'notes.txt', '.');
    assert.equal(read.content, 'hello world');

    const listed = await listFiles(root, '.', '.');
    assert.equal(listed.ok, true);
    assert.ok(listed.items.some((e) => e.name === 'notes.txt' && e.type === 'file'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
