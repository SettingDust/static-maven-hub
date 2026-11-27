import type { Store } from './store';

const component = /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]*$/;
const groupPart = /^[A-Za-z0-9_-]+$/;
const maxMetadata = 8 * 1024 * 1024;
const redirectCodes = new Set([301, 302, 303, 307, 308]);

function parsePath(pathname: string) {
  if (!pathname.startsWith('/maven/')) return null;
  // Decode one segment at a time. Encoded separators, double escapes and
  // empty/dot segments must not become a second interpretation upstream.
  let parts: string[];
  try { parts = pathname.slice(7).split('/').map(decodeURIComponent); } catch { return null; }
  if (parts.length < 4 || !parts.every(p => component.test(p))) return null;
  const group = parts.slice(0, -3);
  if (!group.every(p => groupPart.test(p))) return null;
  const [artifact, version, filename] = parts.slice(-3);
  return { group: group.join('.'), artifact, version, filename, path: parts.join('/') };
}

function safe(url: string, approved: (url:string)=>boolean) {
  const u = new URL(url);
  return u.protocol === 'https:' && !u.username && !u.password && !u.hash && approved(u.href);
}

function discard(res: Response) { void res.body?.cancel().catch(() => {}); }

// Descriptions are small; finish reading before committing the observation
// and re-checking the generation. Never take this path for an artifact.
async function descriptionBytes(res: Response) {
  if (Number(res.headers.get('Content-Length')) > maxMetadata) { discard(res); throw Error('oversize'); }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxMetadata) { void reader.cancel().catch(() => {}); throw Error('oversize'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

export async function consume(req: Request, store: Store, approved: (url:string)=>boolean, send: typeof fetch = fetch): Promise<Response> {
  const reply = (status: number, headers: Record<string,string> = {}) => new Response(null, {status, headers: {'Cache-Control': 'no-store', ...headers}});
  if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, {Allow: 'GET, HEAD'});
  const route = parsePath(new URL(req.url).pathname);
  if (!route) return reply(404);
  const {group, artifact, version, filename, path} = route;
  let mapping;
  try { mapping = store.get(group, artifact); } catch { return reply(503); }
  if (!mapping?.enabled) return reply(404);
  const stem = `${artifact}-${version}`;
  const isPom = filename === `${stem}.pom`;
  const metadata = isPom || filename === `${stem}.module`;
  const extensions = ['jar', ...mapping.extensions];
  if (!metadata && !extensions.some(ext => filename === `${stem}.${ext}` || mapping.classifiers.some(c => filename === `${stem}-${c}.${ext}`))) return reply(404);

  const redirect = (url:string) => reply(307, {Location: url});
  const timeout = AbortSignal.timeout(15_000);
  try {
    let url = new URL(path, mapping.root.replace(/\/?$/, '/')).href;
    if (!safe(url, approved)) return reply(502);
    if (!metadata) {
      let cached;
      try { cached = store.lookup(mapping, path); } catch { return reply(503); }
      if (cached) return safe(cached, approved) ? redirect(cached) : reply(502);
    }
    for (let hops = 0; hops <= 5; hops++) {
      const method = metadata ? req.method : 'HEAD';
      const res = await send(url, {method, redirect:'manual', credentials:'omit', headers:{'Accept-Encoding':'identity'}, signal:timeout});
      if (redirectCodes.has(res.status)) {
        discard(res);
        const next = res.headers.get('Location');
        if (!next) return reply(502);
        url = new URL(next, url).href;
        if (!safe(url, approved)) return reply(502);
        continue;
      }
      if (res.status !== 200 || res.headers.has('Content-Range')) {
        discard(res);
        if (res.status === 404 || res.status === 410) return reply(404);
        if (res.status === 429 || res.status === 503) {
          const after = res.headers.get('Retry-After');
          return reply(503, after ? {'Retry-After':after} : {});
        }
        return reply(res.status === 504 ? 504 : 502);
      }
      const bytes = metadata && method === 'GET' ? await descriptionBytes(res) : null;
      if (bytes === null) discard(res);
      // remember performs a conditional write even for HEAD/metadata. Do
      // not expose the old target if disable/replacement won the race.
      if (!safe(url, approved)) return reply(502);
      try { if (!store.remember(mapping, path, url)) return reply(503); } catch { return reply(503); }
      if (!metadata) return redirect(url);
      return new Response(bytes, {headers:{'Cache-Control':'no-store', 'Content-Type':isPom ? 'application/xml' : 'application/json', 'X-Content-Type-Options':'nosniff'}});
    }
    return reply(502);
  } catch { return reply(timeout.aborted ? 504 : 502); }
}
