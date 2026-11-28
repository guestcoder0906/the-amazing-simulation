import type { IncomingMessage, ServerResponse } from 'node:http';
import { COLS, commit, get, getPart, ids, index, PART, putPart, write } from './_store.js';

// Vercel serverless function: THE GLOBAL LIBRARY AS A claude.ai CONNECTOR (a remote MCP server, Streamable HTTP, stateless JSON
// answers, no sign-in). The claude.ai artifact cannot reach the internet itself; once this address is added in claude.ai
// (Settings -> Connectors -> Add custom connector, name "Amazing Simulation Library", URL https://<this site>/api/connector), the artifact
// syncs with the website's library through it, both ways, live. Same store, limits and write rules as /api/library (./_store.ts).

type Req = IncomingMessage & { body?: unknown };
type Res = ServerResponse & { status: (c: number) => Res; json: (b: unknown) => Res; setHeader: (k: string, v: string) => void; end: (b?: string) => void };

const COL = { type: 'string', enum: COLS, description: 'the library collection' };
const TOOLS = [
  { name: 'library_index', description: 'How many items each collection of the game\'s shared library has, and its version (it goes up on every change).', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'library_ids', description: 'The ids of one collection of the shared library, each with when it was last saved (ms).', inputSchema: { type: 'object', properties: { col: COL }, required: ['col'] }, annotations: { readOnlyHint: true } },
  { name: 'library_get', description: 'Read items of one collection by id. Returns the items that fit in one answer; the rest are listed in "more" to ask for next.', inputSchema: { type: 'object', properties: { col: COL, ids: { type: 'array', items: { type: 'string' }, maxItems: 200 } }, required: ['col', 'ids'] }, annotations: { readOnlyHint: true } },
  { name: 'library_put', description: 'Save one item to the shared library (replaces it). device = the saver\'s id: only that saver (or the owner key) may change it later.', inputSchema: { type: 'object', properties: { col: COL, id: { type: 'string' }, data: { type: 'object' }, device: { type: 'string' }, key: { type: 'string' } }, required: ['col', 'id', 'data', 'device'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'library_get_part', description: 'Read one part of a big item (library_get lists big items in "big" with their number of parts). Join the parts in order: they make the stored JSON {data, by, at}.', inputSchema: { type: 'object', properties: { col: COL, id: { type: 'string' }, k: { type: 'number' } }, required: ['col', 'id', 'k'] }, annotations: { readOnlyHint: true } },
  { name: 'library_put_part', description: 'Upload one part of a big item (its JSON text cut into parts of at most ' + PART + ' characters), then call library_put_commit. upload = one id you choose for this upload.', inputSchema: { type: 'object', properties: { upload: { type: 'string' }, k: { type: 'number' }, n: { type: 'number' }, s: { type: 'string' } }, required: ['upload', 'k', 'n', 's'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'library_put_commit', description: 'Save a big item from its uploaded parts (same rules as library_put).', inputSchema: { type: 'object', properties: { upload: { type: 'string' }, col: COL, id: { type: 'string' }, device: { type: 'string' }, key: { type: 'string' } }, required: ['upload', 'col', 'id', 'device'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'library_delete', description: 'Remove one item from the shared library (only its saver, or the owner key).', inputSchema: { type: 'object', properties: { col: COL, id: { type: 'string' }, device: { type: 'string' }, key: { type: 'string' } }, required: ['col', 'id', 'device'] }, annotations: { readOnlyHint: false, destructiveHint: true } },
];

function readJson(req: Req): Promise<any> {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string' && req.body.trim()) return Promise.resolve(JSON.parse(req.body));
  return new Promise((resolve, reject) => { const ch: Buffer[] = []; req.on('data', (c: Buffer) => ch.push(c)); req.on('end', () => { try { const s = Buffer.concat(ch).toString('utf8'); resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } }); req.on('error', reject); });
}
async function callTool(name: string, a: any, caller: string) {
  a = a || {};
  if (name === 'library_index') return index();
  if (name === 'library_ids') return ids(String(a.col || ''));
  if (name === 'library_get') return get(String(a.col || ''), Array.isArray(a.ids) ? a.ids.map(String) : [], 700000); /* one answer stays well under the connector's size limits */
  if (name === 'library_put') return write({ op: 'set', col: a.col, id: a.id, data: a.data, device: a.device, key: a.key }, caller + ':' + String(a.device || ''));
  if (name === 'library_get_part') return getPart(String(a.col || ''), String(a.id || ''), Number(a.k));
  if (name === 'library_put_part') return putPart({ upload: a.upload, k: a.k, n: a.n, s: a.s });
  if (name === 'library_put_commit') return commit({ upload: a.upload, col: a.col, id: a.id, device: a.device, key: a.key }, caller + ':' + String(a.device || ''));
  if (name === 'library_delete') return write({ op: 'delete', col: a.col, id: a.id, device: a.device, key: a.key }, caller + ':' + String(a.device || ''));
  return { status: 404, body: { ok: false, error: 'no tool ' + name } };
}
async function rpc(m: any, caller: string) {
  const id = m && m.id; const method = String((m && m.method) || ''); const p = (m && m.params) || {};
  if (id === undefined || id === null) return null; /* a notification (initialized, cancelled, ...): no answer */
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result }); const err = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') return ok({ protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'amazing-simulation-library', version: '1.0.0' }, instructions: 'The shared asset library of The Amazing Simulation game: read and save its saved creations, characters, animations, actions, systems, scripts, songs and worlds.' });
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS });
  if (method === 'tools/call') { const r = await callTool(String(p.name || ''), p.arguments, caller); const body = r.body as Record<string, unknown>; return ok({ content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: !body.ok }); }
  if (method === 'resources/list') return ok({ resources: [] }); if (method === 'prompts/list') return ok({ prompts: [] });
  return err(-32601, 'method not found: ' + method);
}

export default async function handler(req: Req, res: Res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'POST JSON-RPC messages to this address' } }); }
  let m: any; try { m = await readJson(req); } catch { return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  const caller = 'mcp:' + String((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '?').split(',')[0].trim();
  if (Array.isArray(m)) { const out = (await Promise.all(m.map((x) => rpc(x, caller)))).filter(Boolean); if (!out.length) { res.statusCode = 202; return res.end(); } return res.status(200).json(out); }
  const out = await rpc(m, caller); if (!out) { res.statusCode = 202; return res.end(); }
  return res.status(200).json(out);
}
