// Exercise the actual supervisor JSON-RPC interface without Internet, secrets
// or a new dependency. Fake HTTP + Socket.IO 4 polling intentionally starts
// the note as publicly readable to prove no content crosses that boundary.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const stateDir = await mkdtemp(join(tmpdir(), 'hedgedoc-create-test-'));
const fixture = '\uFEFF---\ntags: [example]\n---\n# Template 🐟\n\nTail\n\n';
const placeholder = 'Document pending private initialization.\n';
const notes = new Map([['template', { body: fixture, private: true }]]);
const sessions = new Map();
let posts = 0, socketId = 0, writes = 0, auth = true, denyPrivate = true, newResult = 'normal';
const server = createServer(async (req, res) => {
  function reply(status, body = '', headers = {}) { res.writeHead(status, headers); res.end(body); }
  const u = new URL(req.url, 'http://test'), signed = req.headers.cookie === 'connect.sid=fake';
  let body = '';
  for await (const chunk of req) body += chunk.toString();
  if (u.pathname === '/notes/me')
    return reply(200, JSON.stringify(auth && signed ? { status: 'ok', id: 'owner' } : { status: 'forbidden' }));
  if (u.pathname === '/notes/new') {
    assert.equal(req.method, 'POST'); assert(signed); assert.equal(body, placeholder);
    const id = 'created_' + ++posts;
    notes.set(id, { body, private: false });
    if (newResult === 'drop') { req.socket.destroy(); return; }
    const location = newResult === 'redirect' ? 'https://invalid.example/foreign' : '/notes/' + id;
    return reply(302, '', { location });
  }
  if (u.pathname === '/notes/socket.io/') {
    assert(signed);
    const sid = u.searchParams.get('sid');
    if (!sid) {
      const next = 'sock' + ++socketId;
      sessions.set(next, { note: u.searchParams.get('noteId'), frames: [] });
      return reply(200, '0' + JSON.stringify({ sid: next, upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 }));
    }
    const sock = sessions.get(sid);
    if (!sock) return reply(403);
    const n = notes.get(sock.note);
    if (!n) return reply(403);
    const frame = (name, data) => sock.frames.push('42' + JSON.stringify([name, data]));
    const metadata = () => frame('refresh', { owner: 'owner', permission: n.private ? 'private' : 'editable' });
    if (req.method === 'POST') {
      for (const packet of body.split('\x1e')) {
        if (packet === '40') {
          sock.frames.push('40{"sid":"socket"}');
          frame('doc', { str: n.body, revision: 0 });
          metadata();
        } else if (packet.startsWith('42')) {
          const [op, value, parts] = JSON.parse(packet.slice(2));
          if (op === 'refresh') metadata();
          if (op === 'permission') {
            assert.equal(value, 'private'); assert.equal(n.body, placeholder);
            n.private = true; frame('permission', { permission: 'private' });
          }
          if (op === 'operation') {
            assert(n.private && denyPrivate);
            assert.equal(value, 0); assert.equal(parts[0], -placeholder.length);
            n.body = parts[1] || ''; writes++;
            frame('ack', 1);
          }
        }
      }
      return reply(200, 'ok');
    }
    for (let i = 0; !sock.frames.length && i < 20; i++) await new Promise(r => setTimeout(r, 5));
    return reply(200, sock.frames.splice(0).join('\x1e') || '6');
  }
  const m = /^\/notes\/([A-Za-z0-9_-]+)\/(download|info|revision(?:\/0)?)$/.exec(u.pathname);
  if (!m || !notes.has(m[1])) return reply(404);
  const n = notes.get(m[1]);
  if (n.private && !signed && denyPrivate) return reply(302, '', { location: '/notes/' });
  return reply(200, n.body, { 'content-type': 'text/markdown; charset=UTF-8' });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/notes';
let child;
function start(enable = true, base = url) {
  const ee = { PATH: process.env.PATH, HEDGEDOC_URL: base, HEDGEDOC_COOKIE: 'connect.sid=fake',
    HEDGEDOC_TRANSPORTS: 'polling', ...(enable ? { HEDGEDOC_CREATE_STATE_DIR: stateDir } : {}) };
  child = spawn(process.execPath, ['hedgedoc_mcp/multi.mjs'], { env: ee, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const r = JSON.parse(line);
    pending.get(r.id)?.(r.result);
  });
  let id = 0;
  return (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    const timer = setTimeout(() => reject(new Error('timeout ' + method)), 12000);
    pending.set(i, (v) => { pending.delete(i); clearTimeout(timer); resolve(v); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
  });
}
async function stop() {
  if (!child) return;
  const was = child;
  child = undefined;
  await new Promise((resolve) => { was.once('exit', resolve); was.kill('SIGTERM'); });
}
const call = async (rpc, args) => JSON.parse((await rpc('tools/call', { name: 'create-note', arguments: args })).content[0].text);
try {
  let rpc = start(false);
  assert(!(await rpc('tools/list')).tools.some(t => t.name === 'create-note'));
  assert.equal((await call(rpc, { requestId: 'disabled_01', markdown: '' })).code, 'create-disabled');
  await stop();
  rpc = start(true, 'http://example.test/notes');
  assert.equal((await call(rpc, { requestId: 'no_tls_01', markdown: '' })).code, 'create-config');
  await stop();
  rpc = start();
  const def = (await rpc('tools/list')).tools.find(t => t.name === 'create-note');
  assert.deepEqual(def.inputSchema.required, ['requestId']);
  assert.equal((await call(rpc, { requestId: 'bad_both_01', markdown: '', sourceNoteId: 'template' })).code, 'bad-args');
  assert.equal((await call(rpc, { requestId: 'bad_crlf_01', markdown: 'a\r\nb' })).code, 'bad-args');
  auth = false;
  assert.equal((await call(rpc, { requestId: 'no_auth_01', markdown: 'secret' })).code, 'create-auth');
  auth = true;
  assert.equal(posts, 0);
  const args = { requestId: 'clone_template_01', sourceNoteId: 'template' };
  const [receipt, simultaneous] = await Promise.all([call(rpc, args), call(rpc, args)]);
  const good = [receipt, simultaneous].find(x => x.status === 'confirmed');
  assert.equal(good.noteId, 'created_1');
  assert.equal(good.url, url + '/created_1');
  assert.equal(good.hash, createHash('sha256').update(fixture).digest('hex'));
  assert.notEqual(good.noteId, args.sourceNoteId);
  assert.deepEqual(notes.get(good.noteId), { private: true, body: fixture });
  assert.equal(notes.get('template').body, fixture);
  assert.equal(posts, 1); assert.equal(writes, 1);
  assert.equal((await call(rpc, { requestId: args.requestId, markdown: 'different' })).code, 'create-request-conflict');
  denyPrivate = false;
  assert.deepEqual(Object.keys(await call(rpc, { requestId: 'privacy_probe_01', markdown: 'secret' })).sort(), ['code', 'message']);
  assert.equal(writes, 1); assert.equal(notes.get('created_2').body, placeholder);
  const journal = await Promise.all((await readdir(stateDir)).map(async name =>
    JSON.parse(await readFile(join(stateDir, name), 'utf8'))));
  assert(journal.some(entry => entry.status === 'reserved' && entry.noteId === 'created_2'));
  denyPrivate = true;
  newResult = 'drop';
  const timed = { requestId: 'post_uncertain_01', markdown: 'secret' };
  assert.equal((await call(rpc, timed)).code, 'create-unconfirmed');
  newResult = 'normal';
  await stop();
  rpc = start();
  assert.deepEqual(await call(rpc, args), good);
  assert.equal((await call(rpc, timed)).code, 'create-unconfirmed');
  assert.equal(posts, 3);
  newResult = 'redirect';
  assert.equal((await call(rpc, { requestId: 'cross_origin_01', markdown: 'secret' })).code, 'create-unconfirmed');
  assert.equal(writes, 1);
  newResult = 'normal';
  assert.equal((await call(rpc, { requestId: 'raw_markdown_01', markdown: '# A\n' })).status, 'confirmed');
  assert.equal((await call(rpc, { requestId: 'raw_empty_01', markdown: '' })).status, 'confirmed');
  assert.equal(notes.get('created_6').body, '');
  console.log('PASS create-note MCP: schema, auth, exact clone, private-first, durable dedupe, redirect, raw and empty Markdown');
} finally {
  await stop();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(stateDir, { recursive: true, force: true });
}
