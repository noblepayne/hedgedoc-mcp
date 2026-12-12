// Run against a DISPOSABLE HedgeDoc 1.12 instance with email registration and
// the usual editable default. Never accepts a non-loopback URL.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

assert.equal(process.env.HEDGEDOC_CREATE_E2E, '1', 'Explicit disposable-instance opt in required.');
const base = new URL(process.env.HEDGEDOC_URL);
assert(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
const endpoint = base.href.replace(/\/$/, '');
const state = await mkdtemp(join(tmpdir(), 'hedgedoc-create-live-'));
const credentials = new URLSearchParams({ email: 'create-' + randomUUID() + '@example.com', password: randomUUID() });
const register = await fetch(endpoint + '/register', { method: 'POST', body: credentials, redirect: 'manual' });
assert([302, 303].includes(register.status), 'Disposable account registration failed.');
await register.body?.cancel();
const login = await fetch(endpoint + '/login', { method: 'POST', body: credentials, redirect: 'manual' });
const cookie = login.headers.getSetCookie().find(c => c.startsWith('connect.sid='))?.split(';', 1)[0];
assert(cookie);
await login.body?.cancel();
const markdown = '---\ntags: [fixture]\n---\n# Exact 🐟\n\nText.\n\n';
const seed = await fetch(endpoint + '/new', { method: 'POST', body: markdown,
  headers: { Cookie: cookie, 'Content-Type': 'text/markdown' }, redirect: 'manual' });
assert.equal(seed.status, 302);
const sourceNoteId = new URL(seed.headers.get('location'), base).pathname.split('/').at(-1);
await seed.body?.cancel();

const child = spawn(process.execPath, ['hedgedoc_mcp/multi.mjs'], { env: {
  PATH: process.env.PATH, HEDGEDOC_URL: endpoint, HEDGEDOC_EMAIL: credentials.get('email'),
  HEDGEDOC_PASSWORD: credentials.get('password'), HEDGEDOC_CREATE_STATE_DIR: state,
}, stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.resume();
let seq = 0;
const calls = new Map();
createInterface({ input: child.stdout }).on('line', (line) => {
  const reply = JSON.parse(line);
  calls.get(reply.id)?.(reply);
});
function call(args) {
  return new Promise((resolve, reject) => {
    const id = ++seq, timeout = setTimeout(() => reject(new Error('MCP timed out')), 45000);
    calls.set(id, (r) => {
      clearTimeout(timeout); calls.delete(id);
      resolve(JSON.parse(r.result.content[0].text));
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'create-note', arguments: args } }) + '\n');
  });
}
try {
  const args = { requestId: randomUUID(), sourceNoteId };
  const result = await call(args);
  assert.equal(result.status, 'confirmed', JSON.stringify(result));
  assert.equal(result.privacy, 'private');
  assert.notEqual(result.noteId, sourceNoteId);
  assert.equal(result.hash, createHash('sha256').update(markdown).digest('hex'));
  for (const url of [result.url, endpoint + '/' + sourceNoteId]) {
    const copy = await fetch(url + '/download', { headers: { Cookie: cookie } });
    assert.equal(await copy.text(), markdown);
  }
  const anon = await fetch(result.url + '/download', { redirect: 'manual' });
  assert([302, 403].includes(anon.status));
  assert.deepEqual(await call(args), result);
  const empty = await call({ requestId: randomUUID(), markdown: '' });
  assert.equal(empty.status, 'confirmed', JSON.stringify(empty));
  assert.equal(await (await fetch(empty.url + '/download', { headers: { Cookie: cookie } })).text(), '');
  console.log('PASS live HedgeDoc 1.12 create-note: private exact clone, source unchanged, idempotent replay, empty note');
} finally {
  await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
  await rm(state, { recursive: true, force: true });
}
