"""Offline exercises of the deploy driver with a local Git remote and fake Hosting."""
from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('driver', Path(__file__).resolve().parents[1] / 'scripts/deploy-hosting.py')
assert spec and spec.loader
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)


def repo(base, name, branch):
    remote, local = base / (name + '.git'), base / name
    d.git(base, 'init', '--bare', '--initial-branch=' + branch, str(remote))
    d.git(base, 'clone', str(remote), str(local))
    d.git(local, 'config', 'user.name', 'test')
    d.git(local, 'config', 'user.email', 'test@localhost')
    d.git(local, 'config', 'core.autocrlf', 'false')
    return local


def commit(repo, msg):
    d.git(repo, 'add', '-A'); d.git(repo, 'commit', '-m', msg); d.git(repo, 'push', 'origin', 'HEAD')
    return d.tip(repo)


def record(name, data):
    return {'path': name, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}


def pkg(path, sha, manifest, packager, title, *, choices=None, redirects=None, mtime=0):
    path.mkdir()
    cfg = {'hosting': {'public': 'public', 'headers': [], 'redirects': redirects or []}}
    files = {'firebase.json': json.dumps(cfg).encode(), 'public/index.html': title}
    with tarfile.open(path / 'hosting.tar', 'w', format=tarfile.USTAR_FORMAT) as tar:
        for name, body in files.items():
            member = tarfile.TarInfo(name); member.size = len(body); member.mtime = mtime; tar.addfile(member, io.BytesIO(body))
    archive = record('hosting.tar', (path / 'hosting.tar').read_bytes())
    sel = json.dumps({'version': 1, 'site': d.SITE, 'archiveSha256': archive['sha256'], 'choices': choices or {}}).encode()
    (path / 'selections.json').write_bytes(sel)
    m = {'version': 2, 'commit': sha, 'tools': {'packager': {'source': 'HEAD', 'sha256': d.digest(packager)}}, 'input': record(d.INPUT, manifest), 'archive': archive, 'selections': record('selections.json', sel), 'files': [record(n, b) for n, b in files.items()]}
    (path / 'candidate.json').write_text(json.dumps(m))
    return d.Package(path)


class UploadTest(unittest.TestCase):
    def test_upload_metrics(self):
        for mode, count in [('cached', 1), ('upload', 1001), ('interrupted', 2)]:
            with self.subTest(mode=mode):
                files = {f'public/{i}': str(i).encode() for i in range(count)}
                if mode == 'upload':
                    files['public/copy'] = files['public/0']
                sent, seconds, log = [], {}, io.StringIO()
                clock = 0

                def request(method, url, **kwargs):
                    nonlocal clock
                    if url.endswith('/versions'):
                        return Mock(json=lambda: {'name': d.SITE_PATH + '/versions/v1'})
                    if url.endswith(':populateFiles'):
                        clock += 1
                        if mode == 'cached':
                            return Mock(json=dict)
                        keys = list(kwargs['json']['files'].values())[:100]
                        return Mock(json=lambda: {'uploadRequiredHashes': keys, 'uploadUrl': 'https://upload-firebasehosting.googleapis.com/private'})
                    if method == 'PATCH':
                        return Mock(json=lambda: {'status': 'FINALIZED'})
                    clock += 2
                    if mode == 'interrupted' and sent:
                        raise TimeoutError('upload interrupted')
                    sent.append(len(kwargs['data']))

                cloud = Mock(request=request)
                package = Mock(files=files, config={})
                with patch.object(d, 'perf_counter', lambda: clock), redirect_stdout(log):
                    if mode == 'interrupted':
                        with self.assertRaises(TimeoutError):
                            d.Cloud.upload(cloud, package, 'test', seconds)
                    else:
                        self.assertEqual(d.Cloud.upload(cloud, package, 'test', seconds), 'v1')
                required = {'cached': 0, 'upload': 102, 'interrupted': 2}[mode]
                self.assertEqual(seconds['Populate'], 2 if mode == 'upload' else 1)
                self.assertEqual(seconds['Upload'], 2 * required)
                self.assertEqual(len(sent), 1 if mode == 'interrupted' else required)
                if mode == 'upload':
                    self.assertIn('files=1002 unique_blobs=1001', log.getvalue())
                    self.assertIn('uploaded=100/100', log.getvalue())
                self.assertIn(f'required={required} uploaded={len(sent)} bytes={sum(sent)}', log.getvalue())
                self.assertNotIn('private', log.getvalue())


class DeploymentTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = repo(self.root, 'source', 'main')
        (self.source / 'mappings').mkdir()
        (self.source / 'scripts').mkdir()
        self.data = b'{"version":2,"projects":[]}'
        self.pack = b'packager'
        (self.source / d.INPUT).write_bytes(self.data)
        (self.source / 'scripts/candidate.ts').write_bytes(self.pack)
        self.sha = commit(self.source, 'inputs')
        self.package = pkg(self.root / 'candidate', self.sha, self.data, self.pack, b'home')
        self.cloud = Mock()
        self.cloud.upload.return_value = 'v1'
        self.cloud.live.return_value = None
        def release(version, marker):
            self.cloud.live.return_value = dict(type='DEPLOY', release='r1', version=version, message=marker)
        self.cloud.release.side_effect = release
        env = patch.dict(os.environ, GITHUB_SHA=self.sha)
        env.start()
        self.addCleanup(env.stop)

    def test_missing_route_stops_before_upload(self):
        with self.assertRaisesRegex(ValueError, 'Selected JAR lacks redirect'):
            package = pkg(self.root / 'missing', self.sha, self.data, self.pack, b'home', choices={'missing.jar': 'id'})
            d.deploy(package, self.source, self.cloud, {})
        self.cloud.upload.assert_not_called()
        self.cloud.release.assert_not_called()

    def test_releases_verified_package(self):
        d.deploy(self.package, self.source, self.cloud, {})
        self.cloud.release.assert_called_once()
        self.cloud.smoke.assert_called_once_with(self.package)

    def test_unchanged_release_still_checks_public_site_and_live_identity(self):
        d.deploy(self.package, self.source, self.cloud, {})
        live = self.cloud.live.return_value
        self.cloud.reset_mock()
        d.deploy(self.package, self.source, self.cloud, {})
        self.cloud.smoke.assert_called_once_with(self.package)
        self.cloud.live.side_effect = [live, dict(live, release='r2')]
        with self.assertRaisesRegex(ValueError, 'Live release changed'):
            d.deploy(self.package, self.source, self.cloud, {})
        self.cloud.live.side_effect = TimeoutError('Hosting unavailable')
        with self.assertRaises(TimeoutError):
            d.deploy(self.package, self.source, self.cloud, {})
        self.cloud.upload.assert_not_called()
        self.cloud.release.assert_not_called()

    def test_only_matching_deployment_can_skip(self):
        d.deploy(self.package, self.source, self.cloud, {})
        live = self.cloud.live.return_value
        changed = pkg(self.root / 'new', self.sha, self.data, self.pack, b'changed')
        for case in ('legacy', 'rollback', 'different-version', 'archive', 'config'):
            with self.subTest(case=case):
                self.cloud.reset_mock()
                self.cloud.live.return_value = live.copy()
                if case == 'legacy':
                    self.cloud.live.return_value['message'] = 'hub:' + '0' * 32
                if case == 'rollback':
                    self.cloud.live.return_value['type'] = 'ROLLBACK'
                if case == 'different-version':
                    self.cloud.live.return_value['version'] = 'v2'
                if case == 'config':
                    self.package.config['headers'].append({'glob': '**', 'headers': {'X-Test': '1'}})
                d.deploy(changed if case == 'archive' else self.package, self.source, self.cloud, {})
                self.cloud.upload.assert_called_once()
                self.cloud.release.assert_called_once()

    def test_rejects_stale_and_partial_inputs(self):
        self.package.meta['input']['sha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'Provenance'):
            d.deploy(self.package, self.source, self.cloud, {})
        self.cloud.upload.assert_not_called()
        (self.source / d.INPUT).write_bytes(self.data + b' ')
        commit(self.source, 'newer manifest')
        d.git(self.source, 'checkout', '--detach', self.sha)
        with self.assertRaisesRegex(ValueError, 'Newer main'):
            d.deploy(self.package, self.source, self.cloud, {})
        self.cloud.upload.assert_not_called()

    def test_rejects_corrupt_archive(self):
        (self.root / 'candidate/hosting.tar').write_bytes(b'bad')
        with self.assertRaisesRegex(ValueError, 'digest'):
            d.Package(self.root / 'candidate')

if __name__ == '__main__':
    unittest.main()
