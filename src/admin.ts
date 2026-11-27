import { createHash, timingSafeEqual } from 'node:crypto';
import { Store, type MappingInput } from './store';

function reply(status: number, data?: unknown, headers?: Record<string,string>) {
  const h = { 'Cache-Control': 'no-store', ...headers };
  return data === undefined ? new Response(null, { status, headers: h }) : Response.json(data, { status, headers: h });
}
function fail(status: number, error: string) { return reply(status, {error}); }
function digest(s: string) { return createHash('sha256').update(s).digest(); }
function component(x: unknown): x is string {
  return typeof x === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(x) && !x.includes('..') && !x.endsWith('.');
}
function group(x: unknown): x is string {
  return typeof x === 'string' && x.length <= 255 && x.split('.').every(component);
}
function tags(x: unknown): x is string[] {
  return Array.isArray(x) && x.length <= 64 && x.every(component) && new Set(x).size === x.length;
}
function checkedRoot(value: unknown, approved: (root: string) => boolean): string | undefined {
  // Inspect raw path before URL normalization erases dot segments or separators.
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(value)
      || /[\s\\%?#@\x00-\x1f\x7f]/.test(value)) return;
  const parts = value.slice('https://'.length).split('/').slice(1);
  if (parts.at(-1) === '') parts.pop();
  if (!parts.every(p => /^[a-zA-Z0-9._~-]+$/.test(p) && p !== '.' && p !== '..')) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return approved(url.href) ? url.href : undefined;
}

async function body(req: Request): Promise<Record<string,unknown> | Response> {
  if (req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'Expected application/json');
  const reader = req.body?.getReader();
  if (!reader) return fail(400, 'Expected JSON object');
  const bytes = new Uint8Array(16384);
  let n = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      if (value.length > bytes.length - n) { void reader.cancel().catch(() => {}); return fail(413,'Body too large'); }
      bytes.set(value, n); n += value.length;
    }
    const parsed = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0,n)));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* Unreadable body, invalid UTF-8 or JSON. */ }
  finally { reader.releaseLock(); }
  return fail(400,'Expected JSON object');
}

export async function admin(req: Request, store: Store, token: string, approved: (root: string) => boolean): Promise<Response> {
  const url = new URL(req.url);
  if (!token || !timingSafeEqual(digest(req.headers.get('authorization') ?? ''),digest(`Bearer ${token}`)))
    return reply(401, {error:'Unauthorized'}, {'WWW-Authenticate':'Bearer'});
  if (req.headers.has('origin') && req.headers.get('origin') !== url.origin) return fail(403,'Forbidden origin');
  const path = url.pathname.split('/');
  if (path[1] !== 'admin' || path[2] !== 'mappings' || (path.length !== 3 && path.length !== 5)) return fail(404,'Not found');
  const collection = path.length === 3;
  const [, , , gid, aid] = path;
  if (!collection && (!group(gid) || !component(aid))) return fail(400,'Invalid coordinate');
  const method = req.method;
  const allowed = collection ? ['GET','POST'] : ['GET','PUT','PATCH','DELETE'];
  if (!allowed.includes(method)) return reply(405,{error:'Method not allowed'},{Allow:allowed.join(', ')});
  if (method === 'DELETE') return store.remove(gid!,aid!) ? reply(204) : fail(404,'Not found');
  if (method === 'GET' && collection) return reply(200,store.list());
  const old = collection ? null : store.get(gid!,aid!);
  if (!collection && !old) return fail(404,'Not found');
  if (method === 'GET') return reply(200,old);
  const b = await body(req);
  if (b instanceof Response) return b;
  const fields = ['group','artifact','root','classifiers','extensions','enabled'];
  if (Object.keys(b).some(k => !fields.includes(k)) || (!collection &&
      (('group' in b && b.group !== gid) || ('artifact' in b && b.artifact !== aid)))) return fail(400,'Invalid field or changed coordinate');
  const data = {classifiers: [], extensions: ['jar'], enabled:true,
    ...(method === 'PATCH' ? old : {}), ...b, group: collection ? b.group : gid, artifact: collection ? b.artifact : aid};
  const disableOnly = method === 'PATCH' && old && b.enabled === false && Object.keys(b).length === 1;
  const root = disableOnly ? old.root : checkedRoot('root' in b ? b.root : method === 'PATCH' ? old?.root : undefined,approved);
  if (!group(data.group) || !component(data.artifact) || !root || !tags(data.classifiers) || !tags(data.extensions)
    || typeof data.enabled !== 'boolean') return fail(400,'Invalid mapping or unapproved root');
  const input: MappingInput = {group:data.group,artifact:data.artifact,root,classifiers:data.classifiers,
    extensions:data.extensions,enabled:data.enabled};
  const result = old ? store.replace(input,old.generation) : store.create(input);
  return result ? reply(old ? 200 : 201,result) : fail(409,'Mapping already exists or changed concurrently');
}