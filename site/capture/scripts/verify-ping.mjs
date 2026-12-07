// verify-ping.mjs — run the Worker locally and check the anonymous active-user
// counter (worker/ping.ts): pings are validated and counted, and /api/stats
// only answers to the right token.
//
// Uses a throwaway token: STATS_TOKEN_SHA256 is overridden with --var, so the
// real token in ~/.config/lf-downloads/stats_token is never needed here.
// Foreground child process on purpose — the sandbox reaps backgrounded servers.
import { spawn, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const siteDir = new URL('../../', import.meta.url).pathname;
const BASE = 'http://127.0.0.1:8789';
const TOKEN = 'test-token-' + Math.random().toString(36).slice(2);
const HASH = createHash('sha256').update(TOKEN).digest('hex');
const state = mkdtempSync(join(tmpdir(), 'lf-ping-'));  // fresh DO storage each run

if (!process.argv.includes('--no-build')) {
  console.log('building…');
  execSync('npm run build', { cwd: siteDir, stdio: 'ignore' });
}

const srv = spawn(
  'npx',
  ['wrangler', 'dev', '--port', '8789', '--ip', '127.0.0.1', '--local',
   '--persist-to', state, '--var', `STATS_TOKEN_SHA256:${HASH}`],
  { cwd: siteDir, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
);

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const post = (body) =>
  fetch(`${BASE}/api/ping`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body) });
const stats = (token) =>
  fetch(`${BASE}/api/stats?days=2`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

let code = 0;
try {
  let up = false;
  for (let i = 0; i < 90 && !up; i++) {
    try { up = !!(await fetch(`${BASE}/`, { redirect: 'manual' })).status; } catch {}
    if (!up) await new Promise((r) => setTimeout(r, 500));
  }
  if (!up) throw new Error('wrangler dev did not come up');

  const good = { os: 'mac', v: '0.1.114', pro: false, new: true };
  check('valid ping accepted', (await post(good)).status === 200);
  check('second identical ping accepted', (await post(good)).status === 200);
  check('windows pro ping accepted',
    (await post({ os: 'windows', v: '0.1.113', pro: true, new: false })).status === 200);

  for (const [name, body] of [
    ['unknown os', { ...good, os: 'amiga' }],
    ['bad version', { ...good, v: '1.0; DROP TABLE' }],
    ['missing pro', { os: 'mac', v: '0.1.114', new: true }],
    ['string bool', { ...good, pro: 'yes' }],
    ['not json', 'hello'],
    ['too large', JSON.stringify({ ...good, pad: 'x'.repeat(1000) })],
  ]) {
    const r = await post(body);
    check(`rejects ${name}`, r.status >= 400 && r.status < 500, `HTTP ${r.status}`);
  }
  const g = await fetch(`${BASE}/api/ping`);
  check('GET /api/ping is 405', g.status === 405, `HTTP ${g.status}`);

  check('stats without token is 401', (await stats()).status === 401);
  check('stats with wrong token is 401', (await stats('nope')).status === 401);
  const r = await stats(TOKEN);
  check('stats with token is 200', r.status === 200, `HTTP ${r.status}`);
  const { rows } = await r.json();
  const total = rows.reduce((a, x) => a + x.n, 0);
  check('counts 3 valid pings, ignores 6 bad', total === 3, `total ${total}`);
  const mac = rows.find((x) => x.os === 'mac');
  check('identical pings share one counter row', mac?.n === 2 && mac?.new === 1, JSON.stringify(mac));
  check('rows hold no identifying fields',
    rows.every((x) => Object.keys(x).sort().join() === 'day,n,new,os,pro,v'), Object.keys(rows[0] ?? {}).join());
  check('stats is not cacheable', r.headers.get('cache-control') === 'no-store');
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  srv.kill();
  rmSync(state, { recursive: true, force: true });
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(code || (passed === results.length && results.length ? 0 : 1));
