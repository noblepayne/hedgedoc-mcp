// Supervisor-only: create a new note without ever POSTing source content to
// /new. HedgeDoc 1.12 uses the instance's default permission for that route.
import { createHash } from 'node:crypto';
import { mkdir, lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { io } from 'socket.io-client';

const placeholder = 'Document pending private initialization.\n';
const noteId = /^[A-Za-z0-9_-]{1,64}$/;
const requestId = /^[A-Za-z0-9._:-]{8,128}$/;
const hash = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failure = (code, message) => Object.assign(new Error(message), { code });
const demand = (ok, code, message) => { if (!ok) throw failure(code, message); };
const authHeaders = (cookie) => ({ Cookie: cookie, 'Cache-Control': 'no-store' });

export const createNoteDefinition = {
  name: 'create-note',
  description: 'Create a new private note from Markdown or copy all Markdown from an existing source. Never changes the source. Use a stable requestId for the same intended note; never retry an unconfirmed request with a new ID.',
  inputSchema: {
    type: 'object',
    properties: {
      markdown: { type: 'string' },
      sourceNoteId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
      requestId: { type: 'string', pattern: '^[A-Za-z0-9._:-]{8,128}$' },
    },
    required: ['requestId'],
    oneOf: [{ required: ['markdown'] }, { required: ['sourceNoteId'] }],
    additionalProperties: false,
  },
};

function endpoint(base) {
  let u;
  try { u = new URL(base); } catch { throw failure('create-config', 'Configure a valid HedgeDoc URL.'); }
  demand(['https:', 'http:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash,
    'create-config', 'Configure a bare HedgeDoc URL without credentials, query or fragment.');
  demand(u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname),
    'create-config', 'Private creation requires HTTPS outside loopback testing.');
  return u;
}

async function request(u, suffix, opts = {}) {
  const url = u.href.replace(/\/+$/, '') + suffix;
  return fetch(url, { ...opts, redirect: 'manual', signal: AbortSignal.timeout(4500) });
}

async function boundedText(res, max = 450000) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let n = 0, out = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return out + decoder.decode();
      n += chunk.value.length;
      demand(n <= max, 'create-response-too-large', 'The response exceeded the private-create limit.');
      out += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function getSession(u, env) {
  let cookie = env.HEDGEDOC_COOKIE;
  const email = env.HEDGEDOC_EMAIL || env.HEDGEDOC_USER;
  if (email && env.HEDGEDOC_PASSWORD) {
    const login = await request(u, '/login', {
      method: 'POST', body: new URLSearchParams({ email, password: env.HEDGEDOC_PASSWORD }),
    });
    demand([200, 302, 303].includes(login.status), 'create-auth', 'HedgeDoc sign-in failed.');
    const sid = login.headers.getSetCookie().map((h) => h.split(';', 1)[0]).filter((h) => h.startsWith('connect.sid='));
    await login.body?.cancel();
    demand(sid.length === 1, 'create-auth', 'HedgeDoc did not issue a login session.');
    cookie = sid[0];
  }
  demand(typeof cookie === 'string' && /^connect\.sid=[^;\r\n]+$/.test(cookie),
    'create-auth', 'Private creation requires an authenticated HedgeDoc session.');
  const me = await request(u, '/me', { headers: authHeaders(cookie) });
  demand(me.status === 200, 'create-auth', 'Cannot confirm the HedgeDoc account.');
  const identity = JSON.parse(await boundedText(me, 16000));
  demand(identity.status === 'ok' && typeof identity.id === 'string' && identity.id.length > 0,
    'create-auth', 'Private creation requires a signed-in HedgeDoc user.');
  return { cookie, owner: identity.id };
}

async function download(u, note, session) {
  const r = await request(u, '/' + note + '/download', { headers: authHeaders(session.cookie) });
  demand(r.status === 200 && /^text\/markdown(?:\s*;|$)/i.test(r.headers.get('content-type') ?? ''),
    'create-download', 'Could not read exact Markdown from HedgeDoc.');
  return boundedText(r);
}

function redirectNote(u, location) {
  demand(typeof location === 'string' && location.length > 0, 'create-redirect', 'No creation redirect was returned.');
  const base = u.pathname.replace(/\/+$/, '') + '/';
  const dest = new URL(location, new URL(base, u));
  const id = dest.pathname.slice(base.length);
  demand(dest.origin === u.origin && dest.pathname.startsWith(base) && noteId.test(id) &&
    !dest.username && !dest.password && !dest.search && !dest.hash &&
    !['new', 'login', 'me', 'status', 'config', 's', 'p'].includes(id),
  'create-redirect', 'HedgeDoc returned an unexpected new-note redirect.');
  return { id, url: dest.href };
}

function socketCall(u, note, session, mode, text, transports) {
  const socket = io(u.origin, {
    path: u.pathname.replace(/\/+$/, '') + '/socket.io/',
    query: { noteId: note }, transports, reconnection: false, forceNew: true, timeout: 4000,
    extraHeaders: { Cookie: session.cookie, Origin: u.origin },
  });
  let timer;
  return new Promise((resolve, reject) => {
    let owner = false, permission, doc, emitted = false;
    const stop = () => reject(failure('create-socket-unconfirmed', 'HedgeDoc did not confirm the private initialization.'));
    timer = setTimeout(stop, 5500);
    function maybe() {
      if (!owner || emitted || !socket.connected) return;
      if (mode === 'private') {
        emitted = true;
        socket.emit('permission', 'private');
      } else if (permission === 'private' && doc) {
        if (doc.str !== placeholder || !Number.isInteger(doc.revision) || doc.revision < 0 || doc.force) return stop();
        emitted = true;
        // OT consumes the entire placeholder and inserts the exact raw body.
        socket.emit('operation', doc.revision, text ? [-placeholder.length, text] : [-placeholder.length], null);
      }
    }
    socket.on('connect', () => socket.emit('refresh'));
    for (const ev of ['connect_error', 'error', 'disconnect', 'info']) socket.on(ev, stop);
    socket.on('refresh', (meta) => {
      if (meta?.owner !== session.owner) return stop();
      owner = true;
      permission = meta.permission;
      if (mode === 'write' && permission !== 'private') return stop();
      maybe();
    });
    socket.on('permission', (data) => {
      if (mode === 'private' && owner && emitted && data?.permission === 'private') resolve();
      if (mode === 'write' && data?.permission !== 'private') stop();
    });
    socket.on('doc', (v) => {
      if (mode === 'write' && emitted) return stop();
      doc = v;
      maybe();
    });
    socket.on('operation', () => { if (mode === 'write') stop(); });
    socket.on('ack', (revision) => {
      if (mode === 'write' && emitted && revision === doc.revision + 1) resolve();
    });
  }).finally(() => {
    clearTimeout(timer);
    socket.removeAllListeners();
    socket.close();
  });
}

async function verifyAnonymousDenied(u, note) {
  const landing = u.href.replace(/\/+$/, '') + '/';
  for (const suffix of ['/download', '/info', '/revision', '/revision/0']) {
    const r = await request(u, '/' + note + suffix, { headers: { 'Cache-Control': 'no-store' } });
    const location = r.headers.get('location');
    await r.body?.cancel();
    demand(r.status === 403 || (r.status === 302 && location && new URL(location, u).href === landing),
      'create-privacy-unconfirmed', 'Anonymous access was not conclusively denied; no content may be placed in this note.');
  }
}

async function syncDir(dir) {
  const fd = await open(dir, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}

async function writeReceipt(path, data, flags) {
  const fd = await open(path, flags, 0o600);
  try { await fd.writeFile(JSON.stringify(data)); await fd.sync(); } finally { await fd.close(); }
}

async function updateReceipt(path, dir, data) {
  const tmp = path + '.update';
  try {
    await writeReceipt(tmp, data, 'wx');
    await rename(tmp, path);
    await syncDir(dir);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

function safeMarkdown(text) {
  demand(typeof text === 'string' && text.length <= 100000 && !/[\r\u0000]/.test(text) &&
    Buffer.from(text).toString('utf8') === text,
    'bad-args', 'Markdown must be valid Unicode, LF-only and at most 100,000 UTF-16 units.');
}

export async function createNote(args, env = process.env) {
  demand(args && typeof args === 'object' && !Array.isArray(args) &&
    Object.keys(args).every((k) => ['markdown', 'sourceNoteId', 'requestId'].includes(k)) &&
    typeof args.requestId === 'string' && requestId.test(args.requestId) &&
    Object.hasOwn(args, 'markdown') !== Object.hasOwn(args, 'sourceNoteId') &&
    (!Object.hasOwn(args, 'sourceNoteId') || (typeof args.sourceNoteId === 'string' && noteId.test(args.sourceNoteId))),
  'bad-args', 'Supply a stable requestId and exactly one of markdown or sourceNoteId.');
  if (Object.hasOwn(args, 'markdown')) safeMarkdown(args.markdown);
  const dir = env.HEDGEDOC_CREATE_STATE_DIR;
  demand(typeof dir === 'string' && isAbsolute(dir), 'create-disabled', 'Configure HEDGEDOC_CREATE_STATE_DIR to enable private creation.');
  const u = endpoint(env.HEDGEDOC_URL);
  demand(env.HEDGEDOC_CLIENT_MAJOR === undefined || env.HEDGEDOC_CLIENT_MAJOR === '4',
    'create-config', 'Private creation is supported with HedgeDoc 1.12 and Socket.IO 4.');
  const transports = (env.HEDGEDOC_TRANSPORTS || 'websocket').split(',').map((s) => s.trim());
  demand(transports.length > 0 && transports.every((s) => ['websocket', 'polling'].includes(s)),
    'create-config', 'Invalid HedgeDoc transports.');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  demand(st.isDirectory() && (st.mode & 0o077) === 0 && st.uid === process.getuid(),
    'create-config', 'Creation state directory must be owner-only and owned by this process user.');
  const session = await getSession(u, env);
  const fingerprint = hash(JSON.stringify(args.sourceNoteId === undefined ? ['markdown', args.markdown] : ['source', args.sourceNoteId]));
  const path = join(dir, hash(JSON.stringify([u.href.replace(/\/+$/, ''), session.owner, args.requestId])) + '.json');
  const prior = async () => {
    let previous;
    try { previous = JSON.parse(await readFile(path, 'utf8')); } catch {
      throw failure('create-unconfirmed', 'This request may already have created a note. Check HedgeDoc before attempting any new creation.');
    }
    demand(previous.fingerprint === fingerprint, 'create-request-conflict', 'This requestId was already used for different input.');
    demand(previous.status === 'confirmed', 'create-unconfirmed', 'This request may already have created a note. Check HedgeDoc before attempting any new creation.');
    return previous.receipt;
  };
  try { await lstat(path); return await prior(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const text = args.sourceNoteId ? await download(u, args.sourceNoteId, session) : args.markdown;
  safeMarkdown(text);
  // The exclusive claim is durable before POST. Crashes/timeouts never retry
  // automatically; same-key callers (even after restart) will see the claim.
  try {
    await writeReceipt(path, { fingerprint, status: 'reserved' }, 'wx');
    await syncDir(dir);
  } catch (error) {
    if (error.code === 'EEXIST') return prior();
    throw failure('create-state', 'Could not reserve the durable creation request. No POST was attempted.');
  }
  try {
    const r = await request(u, '/new', { method: 'POST',
      headers: { ...authHeaders(session.cookie), 'Content-Type': 'text/markdown; charset=UTF-8' }, body: placeholder });
    const location = r.headers.get('location');
    await r.body?.cancel();
    demand([302, 303].includes(r.status), 'create-redirect', 'New note was not confirmed.');
    const dest = redirectNote(u, location);
    demand(dest.id !== args.sourceNoteId, 'create-source-collision', 'Unexpected source/destination collision.');
    // A known id can be reconciled from the private journal; never return an
    // unverified URL or a potentially public placeholder to the tool caller.
    await updateReceipt(path, dir, { fingerprint, status: 'reserved', noteId: dest.id });
    demand(await download(u, dest.id, session) === placeholder, 'create-placeholder-mismatch', 'The new note placeholder did not match.');
    await socketCall(u, dest.id, session, 'private', undefined, transports);
    await verifyAnonymousDenied(u, dest.id);
    if (text !== placeholder) await socketCall(u, dest.id, session, 'write', text, transports);
    let matches = false;
    for (let i = 0; i < 20; i++) {
      if (await download(u, dest.id, session) === text) { matches = true; break; }
      await sleep(500);
    }
    demand(matches, 'create-readback-mismatch', 'HedgeDoc did not confirm the exact Markdown.');
    await verifyAnonymousDenied(u, dest.id);
    const receipt = { status: 'confirmed', noteId: dest.id, url: dest.url, privacy: 'private', hash: hash(text) };
    await updateReceipt(path, dir, { fingerprint, status: 'confirmed', receipt });
    return receipt;
  } catch {
    // Never include raw causes (which can contain Markdown, URLs or cookies).
    // The pending journal prevents a second creation after uncertain delivery.
    throw failure('create-unconfirmed', 'HedgeDoc did not confirm creation. A note may exist; inspect your notes before attempting any new creation.');
  }
}
