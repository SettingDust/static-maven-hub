import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Run the entry point, not just the handler, against an isolated SQLite directory.
test('restart the Bun process with the same DB and a rotated runtime token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-runtime-'));
  const root = 'https://origin.invalid/repo/';
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  async function stop() { if (proc) { proc.kill(); await proc.exited; proc = undefined; } }
  async function start(token: string, host?: string) {
    const env = { ...process.env, HUB_HOST: host, HUB_PORT: '0', HUB_DB: join(dir,'hub.sqlite'), HUB_APPROVED_ROOTS: root, HUB_ADMIN_TOKEN: token };
    const child = Bun.spawn([process.execPath, 'run', join(import.meta.dir,'../src/main.ts')], {env, stdout:'pipe', stderr:'inherit'});
    proc = child;
    const reader = child.stdout.getReader();
    let log = '';
    try {
      while (!log.includes('\n')) { const r = await reader.read(); if (r.done) throw Error('No listener'); log += new TextDecoder().decode(r.value); }
    } finally { reader.releaseLock(); }
    const address = new URL(log.trim().split('Listening: ')[1]);
    expect(address.hostname).toBe(host || '127.0.0.1');
    address.hostname = '127.0.0.1';
    return new URL('admin/mappings',address).href;
  }
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  try {
    let url = await start(first);
    const post = (root: string) => fetch(url, {method:'POST', headers:{authorization:`Bearer ${first}`, 'content-type':'application/json'}, body:JSON.stringify({group:'org.test',artifact:'probe',root})});
    expect((await post('https://other.invalid/')).status).toBe(400);
    expect((await post(root)).status).toBe(201);
    await stop();
    url = await start(second, '0.0.0.0');
    expect((await fetch(url,{headers:{authorization:`Bearer ${first}`}})).status).toBe(401);
    const restored = await fetch(url+'/org.test/probe',{headers:{authorization:`Bearer ${second}`}});
    expect(restored.status).toBe(200);
    expect((await restored.json()).root).toBe(root);
  } finally { await stop(); rmSync(dir,{recursive:true,force:true}); }
});
