import type { IncomingMessage, ServerResponse } from 'node:http';
import { get, ids, index, write } from './_store.js';

// Vercel serverless function: THE GLOBAL LIBRARY over plain http - the website and the local version (its server forwards here) read
// and save every shared asset through it. The claude.ai artifact syncs through /api/connector (a connector) instead. The store, the limits
// and who may write are in ./_store.ts.
//
// GET  /api/library                      -> { ok, writes, ver, counts }
// GET  /api/library?col=<c>              -> { ok, ids, at }
// GET  /api/library?col=<c>&ids=a,b,...  -> { ok, docs, more }
// POST /api/library { op: 'set' | 'delete', col, id, data?, device, key? }

type Req = IncomingMessage & { body?: unknown };
type Res = ServerResponse & { status: (c: number) => Res; json: (b: unknown) => Res; setHeader: (k: string, v: string) => void };

function readJson(req: Req): Promise<any> {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string' && req.body.trim()) return Promise.resolve(JSON.parse(req.body));
  return new Promise((resolve, reject) => { const ch: Buffer[] = []; req.on('data', (c: Buffer) => ch.push(c)); req.on('end', () => { try { const s = Buffer.concat(ch).toString('utf8'); resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } }); req.on('error', reject); });
}

export default async function handler(req: Req, res: Res) {
  res.setHeader('Cache-Control', 'no-store');
  let out;
  if (req.method === 'GET') {
    const q = new URL(req.url || '/', 'http://x').searchParams; const col = q.get('col') || ''; const want = (q.get('ids') || '').split(',').filter(Boolean);
    out = !col ? await index() : !want.length ? await ids(col) : await get(col, want);
  } else if (req.method === 'POST') {
    let b: any; try { b = await readJson(req); } catch { return res.status(400).json({ ok: false, error: 'bad JSON' }); }
    const caller = String((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '?').split(',')[0].trim();
    out = await write(b || {}, 'ip:' + caller);
  } else return res.status(405).json({ ok: false, error: 'GET or POST' });
  return res.status(out.status).json(out.body);
}
