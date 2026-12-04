import { expect, test } from 'bun:test';
import { requestSync } from '../request-sync/index.cjs';

test('dispatches only the fixed Hub workflow on main', async () => {
  let count = 0;
  await requestSync('test-token', async (url: string, init: RequestInit) => {
    count++;
    expect(url).toBe('https://api.github.com/repos/SettingDust/static-maven-hub/actions/workflows/manifest-live.yml/dispatches');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-token');
    expect(JSON.parse(String(init.body))).toEqual({ref:'main'});
    return new Response(null, {status:204});
  });
  expect(count).toBe(1);
});

test('fails without a token and reports rejection without echoing response bodies', async () => {
  let count = 0;
  const reject = async () => { count++; return new Response('private diagnostics', {status:403}); };
  await expect(requestSync(' ', reject)).rejects.toThrow('Missing Hub token');
  expect(count).toBe(0);
  await expect(requestSync('test-token', reject)).rejects.toThrow(/^Hub dispatch failed \(HTTP 403\)$/);
  expect(count).toBe(1);
});
