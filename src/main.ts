import { Store } from './store';
import { admin } from './admin';
import { consume } from './consume';

// Match URL components, not a raw string prefix: /repo2 is not inside /repo/.
export function approval(roots: string[]) {
  const safe = (s: string) => !/[\\?#\s]/.test(s) && !/%(?:2e|2f|5c|25|00)/i.test(s);
  const allowed = roots.map(s => {
    const u = new URL(s);
    if (!safe(s) || u.protocol !== 'https:' || u.username || u.password) throw Error('Expected an approved HTTPS base URL');
    return { origin: u.origin, path: u.pathname.replace(/\/?$/, '/') };
  });
  return (s: string) => {
    try { const u = new URL(s); return safe(s) && !u.username && !u.password && allowed.some(a => u.origin === a.origin && (u.pathname === a.path.slice(0,-1) || u.pathname.startsWith(a.path))); } catch { return false; }
  };
}

export function handler(store: Store, token: string, approved: (url:string)=>boolean, send: typeof fetch = fetch) {
  return async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === '/admin/mappings' || path.startsWith('/admin/mappings/')) return admin(req, store, token, approved);
    if (path.startsWith('/maven/')) return consume(req, store, approved, send);
    return new Response(null, {status:404});
  };
}

if (import.meta.main) {
  const token = process.env.HUB_ADMIN_TOKEN;
  if (!token?.trim()) throw Error('Set HUB_ADMIN_TOKEN before starting');
  const roots = (process.env.HUB_APPROVED_ROOTS || '').split(',').map(s=>s.trim()).filter(Boolean);
  if (!roots.length) throw Error('Set HUB_APPROVED_ROOTS to approved HTTPS base URLs');
  const approved = approval(roots);
  const store = new Store(process.env.HUB_DB || 'hub.sqlite');
  const server = Bun.serve({hostname:process.env.HUB_HOST || '127.0.0.1',port:Number(process.env.HUB_PORT || 3080),fetch:handler(store,token,approved),error(){return new Response(null,{status:500})}});
  console.log(`Listening: ${server.url}`);
}
