"""One Hub commit, one new upstream version, one activation. No cloud required."""
import base64
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile


TESTS = Path(__file__).resolve().parent
fixture = runpy.run_path(str(TESTS / 'actions-live.py'))
driver, repo, commit = (fixture[k] for k in ('d', 'repo', 'commit'))
ROOT = 'https://author.example.test/repo/'
GA = 'org/example/demo/'


def upstream(versions):
    routes = {}

    def put(path, body=None):
        routes[ROOT + path] = ({'status': 404} if body is None else
                               {'status': 200, 'body': base64.b64encode(body).decode()})
        for suffix in ('.sha1', '.sha256'):
            routes[ROOT + path + suffix] = {'status': 404}

    index = ''.join(f'<version>{v}</version>' for v in versions)
    put(GA + 'maven-metadata.xml', ('<metadata><groupId>org.example</groupId><artifactId>demo</artifactId>'
        f'<versioning><versions>{index}</versions></versioning></metadata>').encode())
    for version in versions:
        stem = f'{GA}{version}/demo-{version}'
        put(stem + '.pom', ('<project><modelVersion>4.0.0</modelVersion><groupId>org.example</groupId>'
            f'<artifactId>demo</artifactId><version>{version}</version></project>').encode())
        put(stem + '.module')
        put(stem + '-sources.jar')
        jar = io.BytesIO()
        with zipfile.ZipFile(jar, 'w') as archive:
            archive.comment = version.encode()
        put(stem + '.jar', jar.getvalue())
    return routes


class RefreshIntegration(unittest.TestCase):
    def test_upstream_only_release_then_repeat_refresh(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as scratch:
            tmp = Path(scratch)
            source = repo(tmp, 'source', 'main')
            shutil.copytree(TESTS.parent / 'scripts', source / 'scripts', ignore=shutil.ignore_patterns('__pycache__'))
            (source / 'mappings').mkdir()
            (source / driver.INPUT).write_text(json.dumps({'version': 2, 'projects': [
                {'coordinate': 'org.example:demo', 'sources': [{'type': 'maven', 'root': ROOT}]}]}))
            sha = commit(source, 'Register author repository')
            hist = repo(tmp, 'history', 'hosting-history-settingdust-maven')
            cloud = fixture['Hosting']()
            preload = (TESTS / 'fixtures/platform-candidate/preload.ts').as_posix()
            config = tmp / 'config'
            config.mkdir()
            (config / '.bunfig.toml').write_text(f'preload = [{json.dumps(preload)}]\n[install]\nauto = "disable"\n')

            def build(label, versions, first=False):
                work = tmp / label
                if first:
                    (work / 'state').mkdir(parents=True)
                    args = ['--first']
                else:
                    driver.prepare(hist, work)
                    args = ['--active', driver.state(hist)['active']['release'], '--previous', str(work / 'previous')]
                routes, log, out = work / 'routes.json', work / 'fetch.jsonl', work / 'candidate'
                routes.write_text(json.dumps(upstream(versions)))
                env = dict(os.environ, HOME=str(config), USERPROFILE=str(config), XDG_CONFIG_HOME=str(config),
                           HUB_FIXTURE_ROUTES=str(routes), HUB_FIXTURE_LOG=str(log),
                           BUN_OPTIONS=f'--preload={preload} --no-install',
                           HTTPS_PROXY='http://127.0.0.1:1', HTTP_PROXY='http://127.0.0.1:1',
                           ALL_PROXY='http://127.0.0.1:1', NO_PROXY='')
                subprocess.run(['bun', 'run', 'scripts/candidate.ts', driver.INPUT, str(out), '--site', driver.SITE,
                                '--state-root', str(work / 'state'), *args], cwd=source, env=env, check=True, timeout=90)
                requests = [r for s in log.read_text().splitlines() if 'url' in (r := json.loads(s))]
                self.assertTrue(all(r['safe'] and r['known'] for r in requests))
                self.assertIn(('GET', ROOT + GA + 'maven-metadata.xml'), [(r['method'], r['url']) for r in requests])
                candidate = driver.Package(out)
                self.assertEqual(candidate.identity['sha'], sha)
                return candidate

            old = build('baseline', ['1.0'], first=True)
            shutil.copytree(old.path, hist / 'objects' / old.identity['object'])
            (hist / 'state.json').write_text(json.dumps(dict(schema=1, site=driver.SITE, accepted=True, pending=None,
                active=dict(old.identity, release='1', version='old'), maxBytes=1 << 24, freezeAt=1)))
            commit(hist, 'Import isolated baseline')

            def deploy(candidate):
                with patch.dict(os.environ, GITHUB_SHA=sha, EXPECTED_HISTORY_SHA=driver.tip(hist),
                                EXPECTED_BASE_RELEASE=driver.state(hist)['active']['release']):
                    driver.deploy(hist, candidate, source, cloud)

            new = build('upstream-release', ['1.0', '2.0'])
            jar = GA + '2.0/demo-2.0.jar'
            self.assertNotIn('/maven/' + jar, old.routes)
            self.assertEqual(new.routes['/maven/' + jar]['destination'], ROOT + jar)
            self.assertIn(b'<version>2.0</version>', new.files['public/maven/' + GA + 'maven-metadata.xml'])
            self.assertNotEqual(old.identity['archive'], new.identity['archive'])
            deploy(new)
            self.assertEqual(cloud.writes, 1)
            self.assertEqual(driver.state(hist)['active']['object'], new.identity['object'])
            active_tip = driver.tip(hist)

            repeat = build('unchanged', ['1.0', '2.0'])
            self.assertEqual(repeat.identity['archive'], new.identity['archive'])
            self.assertEqual(repeat.identity['selections'], new.identity['selections'])
            with patch.object(cloud, 'upload', side_effect=AssertionError('no-op must not upload')):
                deploy(repeat)
            self.assertEqual(driver.tip(hist), active_tip)
            self.assertEqual(cloud.writes, 1)


if __name__ == '__main__':
    unittest.main()
