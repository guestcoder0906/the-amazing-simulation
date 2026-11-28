import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';

// Vercel serverless function: THE GLOBAL LIBRARY - every saved creation, character, animation, action (ability), system, script, song
// and named world, shared by every player of every copy of the game (this site, the local version through its server, and the claude.ai
// artifact through the copy bundled into it when it is published).
//
// Storage: a Redis database from the Vercel Marketplace (Upstash), connected to this project once in the Vercel dashboard
// (Storage -> Create Database -> Upstash for Redis -> connect to the project): Vercel then sets KV_REST_API_URL / KV_REST_API_TOKEN
// (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN) by itself. Without it this answers 503 and the game keeps saving on the device.
//
// GET  /api/library            -> { ok, writes, ver, cols: { <collection>: { <id>: <data> } } }
// POST /api/library { op: 'set' | 'delete', col, id, data?, device, key? }
//
// WHO CAN WRITE (env LIBRARY_WRITES): 'owner' (default) - only the game's owner, with the key in env LIBRARY_KEY (entered once in the
// game's library panel); everyone else reads the shared library and keeps their own saves on their device. 'everyone' - any player
// adds to it (a saved item can then only be changed or removed by the device that saved it, or the owner's key). Library items carry
// code that runs in every player's game, so 'everyone' means trusting every player.

type Req = IncomingMessage & { body?: unknown; query?: Record<string, string | string[]> };
type Res = ServerResponse & { status: (c: number) => Res; json: (b: unknown) => Res; setHeader: (k: string, v: string) => void };

const COLS = ['sbx_creations', 'sbx_anims', 'sbx_abilities', 'sbx_systems', 'sbx_scripts', 'sbx_music', 'sbx_alias', 'sbx_worlds'];
const MAX_DOC = 900 * 1024; // bytes of JSON per item
const RATE = { n: 120, sec: 600 }; // writes per IP per 10 minutes

/* the database's settings under whatever names Vercel gave them: KV_REST_API_URL / _TOKEN, UPSTASH_REDIS_REST_URL / _TOKEN, the same
   with a custom prefix (MYDB_KV_REST_API_URL...), or only a redis(s):// connection URL (its password is the REST token on Upstash) */
function store() {
  const env = process.env; const names = Object.keys(env);
  const pick = (re: RegExp) => { const n = names.find((k) => re.test(k) && env[k]); return n ? String(env[n]) : ''; };
  let url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || pick(/(^|_)(KV_REST_API_URL|REDIS_REST_URL|REST_API_URL)$/);
  let token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || pick(/(^|_)(KV_REST_API_TOKEN|REDIS_REST_TOKEN|REST_API_TOKEN)$/);
  if (!url || !token) { const ru = env.KV_URL || env.REDIS_URL || pick(/(^|_)(KV_URL|REDIS_URL)$/); try { const u = ru ? new URL(ru) : null; if (u && /^rediss?:$/.test(u.protocol) && u.password && /upstash\.io$/.test(u.hostname)) { url = url || 'https://' + u.hostname; token = token || decodeURIComponent(u.password); } } catch { /* not a URL */ } }
  return url && token ? { url: String(url).replace(/\/+$/, ''), token: String(token) } : null;
}
/* for the "not set up" answer: which database-looking settings exist (names only, never their values) */
const storeHint = () => Object.keys(process.env).filter((k) => /REDIS|KV_|UPSTASH/i.test(k)).slice(0, 12);
/* a plain Redis database (Vercel's Redis, Redis Cloud, ...: only a redis:// REDIS_URL, no web API) is reached over its own protocol with
   the standard Node client; one connection is kept for as long as this function instance lives */
const tcpUrl = () => { const env = process.env; const n = Object.keys(env).find((k) => /(^|_)(REDIS_URL|KV_URL)$/.test(k) && /^rediss?:\/\//.test(String(env[k] || ''))); return n ? String(env[n]) : ''; };
let TCP: Promise<any> | null = null;
async function tcpClient() { if (!TCP) TCP = (async () => { const { createClient } = await import('redis'); const c = createClient({ url: tcpUrl(), socket: { connectTimeout: 8000, reconnectStrategy: (n: number) => (n > 3 ? new Error('no connection') : 200 * n) } }); c.on('error', () => { /* reported on the call */ }); await c.connect(); return c; })().catch((e) => { TCP = null; throw e; }); return TCP; }
async function redis(cmds: (string | number)[][]): Promise<any[]> {
  const s = store();
  if (!s && tcpUrl()) { const c = await tcpClient(); const out: any[] = []; for (const cmd of cmds) { try { out.push(await c.sendCommand(cmd.map(String))); } catch (e: any) { if (/closed|connect|socket/i.test(String(e && e.message))) TCP = null; throw Object.assign(new Error('store: ' + String((e && e.message) || e).slice(0, 120)), { code: 502 }); } } return out; }
  if (!s) throw Object.assign(new Error('no store'), { code: 503 });
  const r = await fetch(s.url + '/pipeline', { method: 'POST', headers: { authorization: 'Bearer ' + s.token, 'content-type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw Object.assign(new Error('store ' + r.status), { code: 502 });
  const j = (await r.json()) as { result?: unknown; error?: string }[]; return j.map((x) => { if (x && x.error) throw Object.assign(new Error(x.error), { code: 502 }); return x ? x.result : null; });
}
function readJson(req: Req): Promise<any> {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string' && req.body.trim()) return Promise.resolve(JSON.parse(req.body));
  return new Promise((resolve, reject) => { const ch: Buffer[] = []; req.on('data', (c: Buffer) => ch.push(c)); req.on('end', () => { try { const s = Buffer.concat(ch).toString('utf8'); resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } }); req.on('error', reject); });
}
const okId = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9_:.~@+\-]{1,160}$/.test(s);
const sameKey = (a: string, b: string) => { if (!a || !b) return false; const x = createHash('sha256').update(a).digest('hex'), y = createHash('sha256').update(b).digest('hex'); return x === y; };

export default async function handler(req: Req, res: Res) {
  res.setHeader('Cache-Control', 'no-store');
  const mode = (process.env.LIBRARY_WRITES || 'owner').toLowerCase() === 'everyone' ? 'everyone' : 'owner';
  if (!store() && !tcpUrl()) return res.status(503).json({ ok: false, error: 'the global library has no database yet: connect an Upstash Redis store to this Vercel project (Storage tab), then redeploy', writes: mode, settings_seen: storeHint() });
  try {
    if (req.method === 'GET') {
      /* one collection per call, a page at a time (?col=&cursor=), so no answer ever passes the function's size limit; without col:
         the version number and how many items each collection has */
      const q = new URL(req.url || '/', 'http://x').searchParams; const col = q.get('col') || '';
      if (!col) { const rows = await redis([...COLS.map((c) => ['HLEN', 'lib:' + c]), ['GET', 'lib:ver']]); const counts: Record<string, number> = {}; COLS.forEach((c, k) => { counts[c] = Number(rows[k] || 0); }); return res.status(200).json({ ok: true, writes: mode, ver: Number(rows[COLS.length] || 0), counts }); }
      if (!COLS.includes(col)) return res.status(400).json({ ok: false, error: 'not a library collection' });
      const want = (q.get('ids') || '').split(',').filter(okId).slice(0, 200);
      if (!want.length) { const [keys] = await redis([['HKEYS', 'lib:' + col]]); return res.status(200).json({ ok: true, writes: mode, col, ids: Array.isArray(keys) ? keys.map(String) : [] }); }
      /* the asked items that fit in about 3.5 MB (always at least one); the rest come back in `more` for the next call */
      const lens = await redis(want.map((i) => ['HSTRLEN', 'lib:' + col, i])); const take: string[] = [], more: string[] = []; let sum = 0;
      want.forEach((i, k) => { const n = Number(lens[k] || 0); if (!n) return; if (take.length && sum + n > 3.5e6) more.push(i); else { take.push(i); sum += n; } });
      const docs: Record<string, unknown> = {}; if (take.length) { const [vals] = await redis([['HMGET', 'lib:' + col, ...take]]); (Array.isArray(vals) ? vals : []).forEach((s: unknown, k: number) => { if (s == null) return; try { const v = JSON.parse(String(s)); docs[take[k]] = v && typeof v === 'object' && 'data' in v ? { ...v.data, _by: v.by, _at: v.at } : v; } catch { /* skip a broken row */ } }); }
      return res.status(200).json({ ok: true, writes: mode, col, docs, more });
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'GET or POST' });
    let b: any; try { b = await readJson(req); } catch { return res.status(400).json({ ok: false, error: 'bad JSON' }); }
    const op = b && b.op === 'delete' ? 'delete' : 'set', col = String(b && b.col || ''), id = b && b.id, device = String(b && b.device || '').slice(0, 80);
    if (!COLS.includes(col)) return res.status(400).json({ ok: false, error: 'not a library collection' });
    if (!okId(id)) return res.status(400).json({ ok: false, error: 'bad id' });
    if (col === 'sbx_worlds' && /^last_session/.test(id)) return res.status(400).json({ ok: false, error: 'the autosave stays on the device' });
    const admin = sameKey(String(b && b.key || ''), process.env.LIBRARY_KEY || '');
    if (mode === 'owner' && !admin) return res.status(403).json({ ok: false, error: 'only the owner adds to the global library (enter the library key in the game)', writes: mode });
    if (!admin && !/^[A-Za-z0-9_\-]{8,80}$/.test(device)) return res.status(400).json({ ok: false, error: 'missing device id' });
    const ip = String((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '?').split(',')[0].trim();
    if (!admin) { const [n] = await redis([['INCR', 'lib:rate:' + ip]]); if (Number(n) === 1) await redis([['EXPIRE', 'lib:rate:' + ip, RATE.sec]]); if (Number(n) > RATE.n) return res.status(429).json({ ok: false, error: 'too many saves - try again in a few minutes' }); }
    const [cur] = await redis([['HGET', 'lib:' + col, id]]); let prev: any = null; try { prev = cur ? JSON.parse(String(cur)) : null; } catch { prev = null; }
    if (prev && !admin && prev.by && prev.by !== device) return res.status(403).json({ ok: false, error: 'saved by another player: only they (or the owner) can change or remove it' });
    if (op === 'delete') { await redis([['HDEL', 'lib:' + col, id], ['INCR', 'lib:ver']]); return res.status(200).json({ ok: true }); }
    const data = b.data; if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ ok: false, error: 'data must be an object' });
    const clean = { ...data }; delete clean._by; delete clean._at;
    const row = JSON.stringify({ data: clean, by: prev && prev.by ? prev.by : (admin ? 'owner' : device), at: Date.now() });
    if (Buffer.byteLength(row) > MAX_DOC) return res.status(413).json({ ok: false, error: 'too big for the global library (over 900 KB)' });
    await redis([['HSET', 'lib:' + col, id, row], ['INCR', 'lib:ver']]);
    return res.status(200).json({ ok: true });
  } catch (e: any) { return res.status(e && e.code === 503 ? 503 : 502).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) }); }
}
