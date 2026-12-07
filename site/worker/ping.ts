/**
 * Anonymous active-user counter — the server half of flipper_daemon/heartbeat.py.
 *
 * POST /api/ping   — the app, at most once per UTC day per install:
 *                    {"os":"mac|windows|linux","v":"0.1.114","pro":bool,"new":bool}
 * GET  /api/stats  — per-day totals, for tools/downloads.py.
 *                    Needs `Authorization: Bearer <token>`; the Worker holds
 *                    only the token's SHA-256 (STATS_TOKEN_SHA256 in
 *                    wrangler.jsonc), so the repo never contains the secret
 *                    and no Cloudflare secret has to be set by hand.
 *
 * Nothing identifying is stored: no IP, no install ID, no headers — only
 * counters keyed by (day, os, version, pro, new). Since the app sends a ping
 * per install per day, a day's total is that day's active installs.
 *
 * Storage is one SQLite-backed Durable Object. It is created by the
 * `migrations` entry in wrangler.jsonc on deploy, so there is no D1/KV
 * namespace to create in the dashboard first.
 *
 * Known limit: the endpoint is unauthenticated (it has to be — the app has no
 * secret to hold), so anyone could inflate the counts by posting. Acceptable
 * for a rough user count; if it ever matters, rate-limit per IP here without
 * storing the IP.
 */

export interface PingEnv {
  PINGS: DurableObjectNamespace;
  STATS_TOKEN_SHA256?: string;
}

const OSES = new Set(['mac', 'windows', 'linux']);
const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,4}$/;
const MAX_BODY = 512;

export type Ping = { os: string; v: string; pro: boolean; new: boolean };

/** Returns a clean Ping, or null if the body is not one. Exported for tests. */
export function parsePing(raw: unknown): Ping | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.os !== 'string' || !OSES.has(p.os)) return null;
  if (typeof p.v !== 'string' || !VERSION_RE.test(p.v)) return null;
  if (typeof p.pro !== 'boolean' || typeof p.new !== 'boolean') return null;
  return { os: p.os, v: p.v, pro: p.pro, new: p.new };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function counter(env: PingEnv): DurableObjectStub {
  return env.PINGS.get(env.PINGS.idFromName('global'));
}

export async function handlePing(request: Request, env: PingEnv): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: 'too large' }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const ping = parsePing(body);
  if (!ping) return json({ error: 'bad ping' }, 400);

  const day = new Date().toISOString().slice(0, 10);
  await counter(env).fetch('https://do/add', {
    method: 'POST',
    body: JSON.stringify({ day, ...ping }),
  });
  return json({ ok: true });
}

export async function handleStats(request: Request, env: PingEnv): Promise<Response> {
  const expected = env.STATS_TOKEN_SHA256?.toLowerCase();
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!expected || !token || (await sha256Hex(token)) !== expected) {
    return json({ error: 'unauthorized' }, 401);
  }
  const days = Math.min(Math.max(Number(new URL(request.url).searchParams.get('days')) || 30, 1), 400);
  return counter(env).fetch(`https://do/stats?days=${days}`);
}

/** One instance ("global") holds every counter. */
export class PingCounter {
  private sql: SqlStorage;

  constructor(state: DurableObjectState) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS counts (
      day TEXT NOT NULL, os TEXT NOT NULL, v TEXT NOT NULL,
      pro INTEGER NOT NULL, new INTEGER NOT NULL, n INTEGER NOT NULL,
      PRIMARY KEY (day, os, v, pro, new))`);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/add') {
      const p = (await request.json()) as Ping & { day: string };
      this.sql.exec(
        `INSERT INTO counts (day, os, v, pro, new, n) VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT (day, os, v, pro, new) DO UPDATE SET n = n + 1`,
        p.day, p.os, p.v, p.pro ? 1 : 0, p.new ? 1 : 0,
      );
      return json({ ok: true });
    }
    if (url.pathname === '/stats') {
      const days = Number(url.searchParams.get('days')) || 30;
      const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const rows = this.sql
        .exec(
          `SELECT day, os, v, pro, new, n FROM counts WHERE day >= ? ORDER BY day, os, v`,
          since,
        )
        .toArray();
      return json({ since, rows });
    }
    return json({ error: 'not found' }, 404);
  }
}
