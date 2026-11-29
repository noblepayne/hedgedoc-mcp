// dry-run-default.mjs — P3-00.6 fail-closed dry-run contract.
// Pure/source checks plus an offline subprocess for alias validation. The live
// default behavior is covered by S2d in agent-scenarios.mjs.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const schema = readFileSync(new URL('../src/hedgedoc_mcp/schema.cljs', import.meta.url), 'utf8');
const core = readFileSync(new URL('../src/hedgedoc_mcp/core.cljs', import.meta.url), 'utf8');

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failed = true; };

const defaults = (schema.match(/:dryRun \{:type "boolean" :default true\}/g) || []).length;
check(defaults === 6, `six write tools default dryRun true (found ${defaults})`);
check(/apply-defaults pname[\s\S]{0,120}normalize-args raw[\s\S]{0,120}validate-args!/.test(core),
  'handle-call applies schema defaults before validation');
check(!schema.slice(schema.indexOf('{:name "set-note"')).includes(':dryRun'),
  'set-note still has no dryRun argument');

const child = spawn(process.execPath, ['hedgedoc_mcp/core.mjs'], {
  cwd: root,
  env: { ...process.env, HEDGEDOC_URL: 'http://127.0.0.1:9',
         HEDGEDOC_NOTE_ID: 'drydefault', HEDGEDOC_POLL_TIMEOUT_MS: '100' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.on('data', () => {});
let buf = ''; const boxes = new Map();
child.stdout.on('data', (d) => {
  buf += String(d); let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    boxes.set(m.id, m);
  }
});
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
const wait = (id, ms = 15000) => new Promise((res, rej) => {
  const t0 = Date.now();
  const tick = () => boxes.has(id) ? res(boxes.get(id))
    : (Date.now() - t0 > ms ? rej(new Error(`timeout ${id}`)) : setTimeout(tick, 20));
  tick();
});
async function call(id, args) {
  send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'replace-lines', arguments: args } });
  const r = await wait(id);
  try { return JSON.parse(r.result.content[0].text); } catch { return {}; }
}
const args = { 'base-rev': 0, 'base-hash': 'x', edits: [{ line: 1, old: 'a', new: 'b' }] };
try {
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  await wait(1);
  const badType = await call(2, { ...args, dryRun: 'true' });
  check(badType.code === 'bad-args' && badType.data?.field === 'dryRun',
    `stringified dryRun still rejected (${badType.code})`);
  const conflict = await call(3, { ...args, dryRun: false, 'dry-run': true });
  check(conflict.code === 'bad-args' && /conflict/i.test(conflict.message || ''),
    `conflicting aliases rejected (${conflict.code})`);
  const explicit = await call(4, { ...args, dryRun: false });
  check(explicit.code !== 'bad-args' && explicit.code !== 'dry-run',
    `explicit false reaches the handler (${explicit.code || 'ok'})`);
} catch (e) { check(false, String(e)); }
finally { child.stdin.end(); child.kill('SIGTERM'); }
console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
process.exit(failed ? 1 : 0);
