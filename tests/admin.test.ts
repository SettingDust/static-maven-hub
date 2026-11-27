import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store';
import { admin } from '../src/admin';

const collection = 'https://hub.test/admin/mappings';
const source = {group:'org.test',artifact:'Demo',root:'https://origin.test/maven'};
const item = `/${source.group}/${source.artifact}`;
const approved = (u:string) => u === 'https://origin.test/maven/';
let dir:string, file:string, store:Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),'maven-hub-admin-'));
  file = join(dir,'state.sqlite'); store = new Store(file);
});
afterEach(() => { store.close(); rmSync(dir,{recursive:true,force:true}); });
function call(method:string, suffix='', data?:unknown, extra?:Record<string,string>) {
  return admin(new Request(collection + suffix, {method,
    headers:{authorization:'Bearer test-only','content-type':'application/json',...extra},
    body:data === undefined ? undefined : JSON.stringify(data)}),store,'test-only',approved);
}

test('CRUD enforces bearer and same origin before access',async () => {
  for (const method of ['GET','POST','PUT','PATCH','DELETE']) {
    const target = ['GET','POST'].includes(method) ? '' : item;
    expect((await call(method,target,undefined,{authorization:'Bearer wrong'})).status).toBe(401);
    expect((await call(method,target,undefined,{origin:'https://elsewhere.test'})).status).toBe(403);
  }
  expect((await call('GET','',undefined,{origin:'null'})).status).toBe(403);
  expect((await call('GET','',undefined,{origin:'https://hub.test'})).status).toBe(200);
  expect((await call('POST','',source)).status).toBe(201);
  expect((await call('POST','',source)).status).toBe(409);
  expect((await call('GET',item)).headers.get('cache-control')).toBe('no-store');
  expect((await call('GET',item)).status).toBe(200);
  expect((await (await call('GET')).json())).toEqual(store.list());
  expect((await call('PUT',item,{root:source.root,classifiers:['sources']})).status).toBe(200);
  expect(store.get(source.group,source.artifact)?.classifiers).toEqual(['sources']);
  expect((await call('DELETE',item)).status).toBe(204);
  expect((await call('GET',item)).status).toBe(404);
  expect((await call('PATCH',item,{enabled:true})).status).toBe(404);
});

test('validates coordinate, options, approved https root, and body', async () => {
  for (const override of [{group:'x..y'}, {group:'x/y'},{artifact:'../x'}, {artifact:'x%2f'},
    {extensions:['a/b']}, {classifiers:['..']},{enabled:'false'},{generation:1},
    ...['http://origin.test/maven','https://unapproved.test/maven','https://u@origin.test/maven',
        'https://origin.test/maven#x','https://origin.test/maven?x','https://origin.test/a/../maven',
        'https://origin.test/%2e/maven','https://origin.test//maven'].map(root=>({root}))]) {
    expect((await call('POST','',{...source,...override})).status).toBe(400);
  }
  expect((await call('POST','',source,{'content-type':'text/plain'})).status).toBe(415);
  expect((await call('POST','','x'.repeat(16385))).status).toBe(413);
  expect(store.list()).toEqual([]);
});

test('selection persists across restart, but never crosses generation, disable or recreate',async () => {
  expect((await call('POST','',source)).status).toBe(201);
  const first = store.get(source.group,source.artifact)!;
  const path='org/test/Demo/1/Demo-1.jar', url=first.root+path;
  expect(store.remember(first,path,url)).toBe(true);
  store.close(); store = new Store(file);
  expect(store.get(first.group,first.artifact)).toEqual(first);
  expect(store.lookup(first,path)).toBe(url);
  expect((await call('PATCH',item,{enabled:false})).status).toBe(200);
  const disabled = store.get(first.group,first.artifact)!;
  expect(store.lookup(first,path)).toBeNull();
  expect(store.remember(first,path,url)).toBe(false);
  expect(store.remember(disabled,path,url)).toBe(false);
  expect((await call('PATCH',item,{enabled:true})).status).toBe(200);
  const enabled = store.get(first.group,first.artifact)!;
  expect(store.lookup(enabled,path)).toBeNull();
  expect(store.remember(enabled,path,url)).toBe(true);
  expect((await call('DELETE',item)).status).toBe(204);
  expect((await call('POST','',source)).status).toBe(201);
  const again = store.get(first.group,first.artifact)!;
  expect(again.generation).toBeGreaterThan(enabled.generation);
  expect(store.remember(enabled,path,url)).toBe(false);
  expect(store.lookup(again,path)).toBeNull();
});