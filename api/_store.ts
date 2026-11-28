import { createHash } from 'node:crypto';

// THE GLOBAL LIBRARY'S STORE, shared by /api/library (the website and the local version) and /api/connector (the claude.ai connector the
// artifact syncs through). Files starting with "_" are not routes on Vercel.
//
// Storage: the Redis database connected to this Vercel project. Either a plain Redis (REDIS_URL, reached with the standard Node client)
// or Upstash's web API (KV_REST_API_URL / KV_REST_API_TOKEN or UPSTASH_REDIS_REST_URL / _TOKEN, with or without a custom prefix).
// WHO CAN WRITE (env LIBRARY_WRITES): 'owner' (default) - only with the owner key (env LIBRARY_KEY); 'everyone' - any player, and a
// saved item can then only be changed or removed by whoever saved it (their device id) or the owner key.

export const COLS = ['sbx_creations', 'sbx_anims', 'sbx_abilities', 'sbx_systems', 'sbx_scripts', 'sbx_music', 'sbx_alias', 'sbx_worlds'];
const MAX_DOC = 6 * 1024 * 1024; // bytes of JSON per item (a big character or world is sent and read in parts; see putPart / getPart)
export const PART = 600000; // characters per part: one part always fits in one request or connector answer
const RATE = { n: 240, sec: 600 }; // writes per caller per 10 minutes

function rest() {
  const env = process.env; const names = Object.keys(env);
  const pick = (re: RegExp) => { const n = names.find((k) => re.test(k) && env[k]); return n ? String(env[n]) : ''; };
  let url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || pick(/(^|_)(KV_REST_API_URL|REDIS_REST_URL|REST_API_URL)$/);
  let token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || pick(/(^|_)(KV_REST_API_TOKEN|REDIS_REST_TOKEN|REST_API_TOKEN)$/);
  if (!url || !token) { const ru = env.KV_URL || env.REDIS_URL || pick(/(^|_)(KV_URL|REDIS_URL)$/); try { const u = ru ? new URL(ru) : null; if (u && /^rediss?:$/.test(u.protocol) && u.password && /upstash\.io$/.test(u.hostname)) { url = url || 'https://' + u.hostname; token = token || decodeURIComponent(u.password); } } catch { /* not a URL */ } }
  return url && token ? { url: String(url).replace(/\/+$/, ''), token: String(token) } : null;
}
const tcpUrl = () => { const env = process.env; const n = Object.keys(env).find((k) => /(^|_)(REDIS_URL|KV_URL)$/.test(k) && /^rediss?:\/\//.test(String(env[k] || ''))); return n ? String(env[n]) : ''; };
export const hasStore = () => !!(rest() || tcpUrl());
export const storeHint = () => Object.keys(process.env).filter((k) => /REDIS|KV_|UPSTASH/i.test(k)).slice(0, 12); /* names only, never values */
export const writeMode = () => ((process.env.LIBRARY_WRITES || 'owner').toLowerCase() === 'everyone' ? 'everyone' : 'owner');
let TCP: Promise<any> | null = null;
async function tcpClient() { if (!TCP) TCP = (async () => { const { createClient } = await import('redis'); const c = createClient({ url: tcpUrl(), socket: { connectTimeout: 8000, reconnectStrategy: (n: number) => (n > 3 ? new Error('no connection') : 200 * n) } }); c.on('error', () => { /* reported on the call */ }); await c.connect(); return c; })().catch((e) => { TCP = null; throw e; }); return TCP; }
export async function redis(cmds: (string | number)[][]): Promise<any[]> {
  const s = rest();
  if (!s && tcpUrl()) { const c = await tcpClient(); const out: any[] = []; for (const cmd of cmds) { try { out.push(await c.sendCommand(cmd.map(String))); } catch (e: any) { if (/closed|connect|socket/i.test(String(e && e.message))) TCP = null; throw Object.assign(new Error('store: ' + String((e && e.message) || e).slice(0, 120)), { code: 502 }); } } return out; }
  if (!s) throw Object.assign(new Error('no store'), { code: 503 });
  const r = await fetch(s.url + '/pipeline', { method: 'POST', headers: { authorization: 'Bearer ' + s.token, 'content-type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw Object.assign(new Error('store ' + r.status), { code: 502 });
  const j = (await r.json()) as { result?: unknown; error?: string }[]; return j.map((x) => { if (x && x.error) throw Object.assign(new Error(x.error), { code: 502 }); return x ? x.result : null; });
}
export const okId = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9_:.~@+\-]{1,160}$/.test(s);
const sameKey = (a: string, b: string) => { if (!a || !b) return false; return createHash('sha256').update(a).digest('hex') === createHash('sha256').update(b).digest('hex'); };
type Out = { status: number; body: Record<string, unknown> };
const notSetUp = (): Out => ({ status: 503, body: { ok: false, error: 'the global library has no database yet: connect a Redis store to this Vercel project (Storage tab), then redeploy', writes: writeMode(), settings_seen: storeHint() } });
const wrap = async (fn: () => Promise<Out>): Promise<Out> => { if (!hasStore()) return notSetUp(); try { return await fn(); } catch (e: any) { return { status: e && e.code === 503 ? 503 : 502, body: { ok: false, error: String((e && e.message) || e).slice(0, 200) } }; } };
const unpack = (s: unknown) => { try { const v = JSON.parse(String(s)); return v && typeof v === 'object' && 'data' in v ? { ...v.data, _by: v.by, _at: v.at } : v; } catch { return null; } };

/* how many items each collection has, and the version (it goes up on every change) */
export const index = () => wrap(async () => { const rows = await redis([...COLS.map((c) => ['HLEN', 'lib:' + c]), ['GET', 'lib:ver']]); const counts: Record<string, number> = {}; COLS.forEach((c, k) => { counts[c] = Number(rows[k] || 0); }); return { status: 200, body: { ok: true, writes: writeMode(), ver: Number(rows[COLS.length] || 0), counts } }; });
/* the ids of a collection, each with when it was last saved (so a copy can tell what changed) */
export const ids = (col: string) => wrap(async () => { if (!COLS.includes(col)) return { status: 400, body: { ok: false, error: 'not a library collection' } };
  const [keys, ats] = await redis([['HKEYS', 'lib:' + col], ['HGETALL', 'lib:at:' + col]]); const at: Record<string, number> = {}; if (Array.isArray(ats)) for (let i = 0; i + 1 < ats.length; i += 2) at[String(ats[i])] = Number(ats[i + 1]) || 0;
  const list = Array.isArray(keys) ? keys.map(String) : []; return { status: 200, body: { ok: true, writes: writeMode(), col, ids: list, at: Object.fromEntries(list.map((i) => [i, at[i] || 0])) } }; });
/* the asked items that fit in `budget` bytes (always at least one); the rest come back in `more` */
export const get = (col: string, want: string[], budget = 3.5e6) => wrap(async () => { if (!COLS.includes(col)) return { status: 400, body: { ok: false, error: 'not a library collection' } };
  want = want.filter(okId).slice(0, 200); const lens = want.length ? await redis(want.map((i) => ['HSTRLEN', 'lib:' + col, i])) : []; const take: string[] = [], more: string[] = []; let sum = 0;
  const big: { id: string; size: number; parts: number }[] = [];
  want.forEach((i, k) => { const n = Number(lens[k] || 0); if (!n) return; if (n > budget) { big.push({ id: i, size: n, parts: Math.ceil(n / PART) }); return; } /* too big for one answer: read it in parts */ if (take.length && sum + n > budget) more.push(i); else { take.push(i); sum += n; } });
  const docs: Record<string, unknown> = {}; if (take.length) { const [vals] = await redis([['HMGET', 'lib:' + col, ...take]]); (Array.isArray(vals) ? vals : []).forEach((s: unknown, k: number) => { if (s == null) return; const v = unpack(s); if (v) docs[take[k]] = v; }); }
  return { status: 200, body: { ok: true, writes: writeMode(), col, docs, more, big } }; });
/* one part of a big item, as stored ({data, by, at} JSON text): the reader joins the parts in order and parses them */
export const getPart = (col: string, id: string, k: number) => wrap(async () => { if (!COLS.includes(col) || !okId(id)) return { status: 400, body: { ok: false, error: 'bad collection or id' } }; const [row] = await redis([['HGET', 'lib:' + col, id]]); if (row == null) return { status: 404, body: { ok: false, error: 'no such item' } }; const t = String(row), n = Math.ceil(t.length / PART); k = Math.max(0, Math.floor(Number(k) || 0)); if (k >= n) return { status: 400, body: { ok: false, error: 'no such part' } }; return { status: 200, body: { ok: true, col, id, k, n, s: t.slice(k * PART, (k + 1) * PART) } }; });
/* a big item is uploaded in parts (each kept for an hour), then committed: the parts are joined, checked and saved like any item */
const okUp = (u: unknown) => typeof u === 'string' && /^[A-Za-z0-9_-]{8,48}$/.test(u);
export const putPart = (b: { upload?: string; k?: number; n?: number; s?: string }) => wrap(async () => { const k = Math.floor(Number(b && b.k)), n = Math.floor(Number(b && b.n)); if (!okUp(b && b.upload) || !(n >= 1 && n <= Math.ceil(MAX_DOC / PART) + 1) || !(k >= 0 && k < n) || typeof (b && b.s) !== 'string' || String(b.s).length > PART + 1000) return { status: 400, body: { ok: false, error: 'bad part' } }; const key = 'lib:up:' + b.upload; await redis([['HSET', key, k, String(b.s)], ['HSET', key, 'n', n], ['EXPIRE', key, 3600]]); return { status: 200, body: { ok: true, k, n } }; });
export const commit = (b: { upload?: string; col?: string; id?: unknown; device?: string; key?: string }, caller: string) => wrap(async () => { if (!okUp(b && b.upload)) return { status: 400, body: { ok: false, error: 'bad upload' } }; const key = 'lib:up:' + b.upload; const [nRaw] = await redis([['HGET', key, 'n']]); const n = Number(nRaw || 0); if (!n) return { status: 400, body: { ok: false, error: 'upload not found (parts expire after an hour)' } };
  const [parts] = await redis([['HMGET', key, ...Array.from({ length: n }, (_, i) => String(i))]]); if (!Array.isArray(parts) || parts.some((x: unknown) => x == null)) return { status: 400, body: { ok: false, error: 'missing parts: send every part, then commit' } };
  let data: unknown; try { data = JSON.parse(parts.map(String).join('')); } catch { return { status: 400, body: { ok: false, error: 'the parts do not join into valid JSON' } }; }
  const r = await write({ op: 'set', col: b.col, id: b.id, data, device: b.device, key: b.key }, caller); if (r.status === 200) await redis([['DEL', key]]); return r; });
/* save or delete one item */
export const write = (b: { op?: string; col?: string; id?: unknown; data?: unknown; device?: string; key?: string }, caller: string) => wrap(async () => {
  const op = b && b.op === 'delete' ? 'delete' : 'set', col = String((b && b.col) || ''), id = b && b.id, device = String((b && b.device) || '').slice(0, 80); const mode = writeMode();
  if (!COLS.includes(col)) return { status: 400, body: { ok: false, error: 'not a library collection' } };
  if (!okId(id)) return { status: 400, body: { ok: false, error: 'bad id' } };
  if (col === 'sbx_worlds' && /^last_session/.test(String(id))) return { status: 400, body: { ok: false, error: 'the autosave stays on the device' } };
  const admin = sameKey(String((b && b.key) || ''), process.env.LIBRARY_KEY || '');
  if (mode === 'owner' && !admin) return { status: 403, body: { ok: false, error: 'only the owner adds to the global library (enter the library key in the game)', writes: mode } };
  if (!admin && !/^[A-Za-z0-9_\-]{8,80}$/.test(device)) return { status: 400, body: { ok: false, error: 'missing device id' } };
  if (!admin) { const k = 'lib:rate:' + createHash('sha256').update(caller).digest('hex').slice(0, 24); const [n] = await redis([['INCR', k]]); if (Number(n) === 1) await redis([['EXPIRE', k, RATE.sec]]); if (Number(n) > RATE.n) return { status: 429, body: { ok: false, error: 'too many saves - try again in a few minutes' } }; }
  const [cur] = await redis([['HGET', 'lib:' + col, String(id)]]); let prev: any = null; try { prev = cur ? JSON.parse(String(cur)) : null; } catch { prev = null; }
  if (prev && !admin && prev.by && prev.by !== device) return { status: 403, body: { ok: false, reason: 'not_yours', error: 'saved by another player: only they (or the owner) can change or remove it' } };
  if (op === 'delete') { await redis([['HDEL', 'lib:' + col, String(id)], ['HDEL', 'lib:at:' + col, String(id)], ['INCR', 'lib:ver']]); return { status: 200, body: { ok: true } }; }
  const data = b.data; if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 400, body: { ok: false, error: 'data must be an object' } };
  const clean: Record<string, unknown> = { ...(data as Record<string, unknown>) }; delete clean._by; delete clean._at; delete clean._savedAt; delete clean._shared;
  const at = Date.now(); const row = JSON.stringify({ data: clean, by: prev && prev.by ? prev.by : (admin ? 'owner' : device), at });
  if (Buffer.byteLength(row) > MAX_DOC) return { status: 413, body: { ok: false, error: 'too big for the global library (over 900 KB)' } };
  await redis([['HSET', 'lib:' + col, String(id), row], ['HSET', 'lib:at:' + col, String(id), at], ['INCR', 'lib:ver']]);
  return { status: 200, body: { ok: true, at } }; });
