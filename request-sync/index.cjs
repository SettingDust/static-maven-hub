'use strict';

const endpoint = 'https://api.github.com/repos/SettingDust/static-maven-hub/actions/workflows/manifest-live.yml/dispatches';
async function requestSync(token, send = fetch) {
  if (!token?.trim()) throw new Error('Missing Hub token');
  const response = await send(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: 'main' }),
  });
  if (!response.ok) throw new Error(`Hub dispatch failed (HTTP ${response.status})`);
}
module.exports = { requestSync };
if (require.main === module) {
  requestSync(process.env.INPUT_TOKEN).then(
    () => console.log('Refresh request accepted. See https://github.com/SettingDust/static-maven-hub/actions/workflows/manifest-live.yml for deployment status.'),
    error => { console.error(error.message); process.exitCode = 1; },
  );
}
