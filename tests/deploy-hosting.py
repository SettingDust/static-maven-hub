"""Offline exercises of the deploy driver with a local Git remote and fake Hosting."""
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
        def release(version, marker):
            self.cloud.live.return_value = {'version': version, 'message': marker}
        self.cloud.release.side_effect = release
        env = patch.dict(os.environ, GITHUB_SHA=self.sha)
        env.start()
        self.addCleanup(env.stop)

    def test_releases_verified_package(self):
        d.deploy(self.package, self.source, self.cloud)
        self.cloud.release.assert_called_once()
        self.cloud.smoke.assert_called_once_with(self.package)

    def test_rejects_stale_and_partial_inputs(self):
        self.package.meta['input']['sha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'Provenance'):
            d.deploy(self.package, self.source, self.cloud)
        self.cloud.upload.assert_not_called()
        (self.source / d.INPUT).write_bytes(self.data + b' ')
        commit(self.source, 'newer manifest')
        d.git(self.source, 'checkout', '--detach', self.sha)
        with self.assertRaisesRegex(ValueError, 'Newer main'):
            d.deploy(self.package, self.source, self.cloud)
        self.cloud.upload.assert_not_called()

    def test_rejects_corrupt_archive(self):
        (self.root / 'candidate/hosting.tar').write_bytes(b'bad')
        with self.assertRaisesRegex(ValueError, 'digest'):
            d.Package(self.root / 'candidate')

if __name__ == '__main__':
    unittest.main()
