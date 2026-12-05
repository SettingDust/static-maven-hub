"""Offline exercises of the deploy driver with real Git history and fake Hosting."""
from types import SimpleNamespace
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('driver', Path(__file__).resolve().parents[1] / 'scripts/actions-live.py')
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


class Hosting:
    def __init__(self):
        self.active = {'release': '1', 'version': 'old', 'message': '', 'type': 'DEPLOY'}
        self.writes = 0
        self.post_timeout = self.upload_timeout = self.fail_http = False

    def live(self): return None if self.active is None else self.active.copy()
    def permissions(self): pass
    def upload(self, package, intent):
        if self.upload_timeout: raise TimeoutError('No confirmed finalized version')
        return 'v' + str(self.writes + 2)
    def release(self, pending):
        self.writes += 1
        release = str(int(self.active['release']) + 1) if self.active else '1'
        self.active = dict(version=pending['version'], release=release, message=pending['marker'], type='DEPLOY')
        if self.post_timeout: raise TimeoutError('Release response lost')
    def smoke(self, pkg, old):
        if self.fail_http: raise ValueError('HTTP acceptance failed')


class DriverTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        source = self.source = repo(root, 'source', 'main')
        (source / 'mappings').mkdir(); (source / 'scripts').mkdir()
        data, pack = b'{"version":2,"projects":[{"coordinate":"g:a","sources":[]}]}', b'old packager'
        (source / d.INPUT).write_bytes(data); (source / 'scripts/candidate.ts').write_bytes(pack)
        a = commit(source, 'old')
        old = pkg(root / 'old', a, data, pack, b'old')
        pack = b'new packager'; (source / 'scripts/candidate.ts').write_bytes(pack)
        b = commit(source, 'new')
        self.package = pkg(root / 'new', b, data, pack, b'new')
        hist = self.hist = repo(root, 'hist', d.HISTORY.removeprefix('refs/heads/'))
        shutil.copytree(old.path, hist / 'objects' / old.identity['object'])
        active = dict(old.identity, release='1', version='old')
        s = dict(schema=1, active=active, accepted=True, pending=None, site=d.SITE, maxBytes=1<<20, freezeAt=1)
        (hist / 'state.json').write_text(json.dumps(s)); head = commit(hist, 'import')
        self.cloud = Hosting()
        env = patch.dict(os.environ, GITHUB_SHA=b, EXPECTED_HISTORY_SHA=head, EXPECTED_BASE_RELEASE='1'); env.start(); self.addCleanup(env.stop)

    def deploy(self): d.deploy(self.hist, self.package, self.source, self.cloud)

    def test_first_release_requires_empty_live_and_recovers_without_replay(self):
        initial = dict(d.state(self.hist), active=None, accepted=False)
        self.hist = repo(self.hist.parent, 'fresh-hist', d.HISTORY.removeprefix('refs/heads/'))
        (self.hist / 'state.json').write_text(json.dumps(initial))
        head = commit(self.hist, 'Initialize new site')
        work = self.hist.parent / 'build-work'
        with patch('builtins.print') as output:
            d.prepare(self.hist, work)
            output.assert_called_once_with('EMPTY')
        self.assertFalse((work / 'previous').exists())
        with patch.dict(os.environ, EXPECTED_HISTORY_SHA=head, EXPECTED_BASE_RELEASE='EMPTY'):
            with self.assertRaisesRegex(ValueError, 'Live differs'): self.deploy()
            self.assertEqual(d.tip(self.hist), head)
            self.cloud.active = None
            self.cloud.post_timeout = True
            with self.assertRaises(TimeoutError): self.deploy()
        d.reconcile(self.hist, self.cloud)
        self.assertEqual(self.cloud.writes, 1)
        self.assertTrue(d.state(self.hist)['accepted'])
        with patch.dict(os.environ, EXPECTED_HISTORY_SHA=d.tip(self.hist), EXPECTED_BASE_RELEASE='1'):
            self.deploy()
        self.assertEqual(self.cloud.writes, 1)

    def test_release_timeout_recovery(self):
        self.cloud.post_timeout = True
        with self.assertRaises(TimeoutError): self.deploy()
        self.assertTrue(d.state(self.hist)['pending'])
        d.reconcile(self.hist, self.cloud)
        self.assertEqual(self.cloud.writes, 1)
        s = d.state(self.hist)
        self.assertTrue(s['accepted']); self.assertIsNone(s['pending'])
        self.assertEqual(s['active']['release'], '2')
        with patch.dict(os.environ, EXPECTED_HISTORY_SHA=d.tip(self.hist), EXPECTED_BASE_RELEASE='2'):
            self.deploy()
        self.assertEqual(self.cloud.writes, 1)

    def test_upload_timeout_does_not_activate(self):
        self.cloud.upload_timeout = True
        with self.assertRaises(TimeoutError): self.deploy()
        self.assertEqual(d.state(self.hist)['active']['release'], '1'); self.assertEqual(self.cloud.writes, 0)
        with self.assertRaisesRegex(ValueError, 'Upload intent unresolved'): d.reconcile(self.hist, self.cloud)
        self.assertIn('marker', d.state(self.hist)['pending'])

    def test_acceptance_failure_and_manual_rollback(self):
        self.cloud.fail_http = True
        with self.assertRaisesRegex(ValueError, 'HTTP acceptance'): self.deploy()
        state = d.state(self.hist)
        self.assertFalse(state['accepted']); self.assertEqual(state['active']['release'], '2')
        self.cloud.active.update(version='old', release='3', message='manual', type='ROLLBACK')
        with self.assertRaisesRegex(ValueError, 'Pending release not confirmed'): d.reconcile(self.hist, self.cloud)
        self.assertEqual(self.cloud.writes, 1)

    def test_compare_and_swap(self):
        other = self.hist.parent / 'other'
        d.git(self.hist, 'clone', str(self.hist.parent / 'hist.git'), str(other))
        d.git(other, 'config', 'user.name', 'other'); d.git(other, 'config', 'user.email', 'other@localhost')
        (other / 'marker').write_text('concurrent writer'); commit(other, 'concurrent')
        with self.assertRaisesRegex(ValueError, 'different history tip'): self.deploy()
        self.assertEqual(self.cloud.writes, 0)

    def test_docs_successor_and_reversion(self):
        sha = os.environ['GITHUB_SHA']; (self.source / 'docs.md').write_text('new docs'); commit(self.source, 'docs')
        d.git(self.source, 'checkout', '--detach', sha); d.fresh(self.source, sha)
        d.git(self.source, 'checkout', 'main'); (self.source / 'scripts/input').write_text('added'); commit(self.source, 'input')
        (self.source / 'scripts/input').unlink(); commit(self.source, 'revert')
        d.git(self.source, 'checkout', '--detach', sha)
        with self.assertRaisesRegex(ValueError, 'Newer main deployment inputs'): d.fresh(self.source, sha)

    def test_tampering(self):
        (self.package.path / 'selections.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'digest or size'): d.Package(self.package.path)

    def test_withdrawal_checks_both_methods_and_location(self):
        withdrawn = '/maven/old/project/v/project.jar'
        old = SimpleNamespace(routes={withdrawn: {}})
        pkg = SimpleNamespace(routes={}, selected={}, files={'public/index.html': b'home'})
        cloud = object.__new__(d.Cloud)
        seen = []
        def request(method, url, allow_redirects, timeout):
            path = url.split('.web.app')[1]
            self.assertFalse(allow_redirects)
            seen.append((method, path))
            return SimpleNamespace(status_code=200 if path == '/' else 404, headers={}, content=b'home')
        cloud.public = SimpleNamespace(request=request)
        cloud.smoke(pkg, old)
        self.assertIn(('GET', withdrawn), seen); self.assertIn(('HEAD', withdrawn), seen)
        def location(method, url, **kwargs):
            response = request(method, url, **kwargs)
            if url.endswith(withdrawn): response.headers['Location'] = 'https://upstream.invalid/old'
            return response
        cloud.public = SimpleNamespace(request=location)
        with self.assertRaisesRegex(ValueError, 'Public acceptance failed'): cloud.smoke(pkg, old)
        pkg.selected = {'org/example/1/demo.jar': 'some-selection'}
        with self.assertRaisesRegex(ValueError, 'Selected JAR lacks redirect'): cloud.smoke(pkg, old)

    def test_capacity_reserved_before_upload(self):
        s = d.state(self.hist); s['maxBytes'] = 100000
        d.persist(self.hist, s, 'Set capacity')
        with patch.dict(os.environ, EXPECTED_HISTORY_SHA=d.tip(self.hist)), patch.object(self.cloud, 'upload', side_effect=AssertionError('unexpected upload')):
            with self.assertRaisesRegex(ValueError, 'History capacity exceeded'): self.deploy()

    def test_accepted_rollback_does_not_revive_previous_sha(self):
        first = d.state(self.hist)['active']; self.deploy()
        s = d.state(self.hist); s['active'] = dict(first, release='3'); d.persist(self.hist, s, 'Record independent authorized rollback')
        self.cloud.active.update(version='old', release='3', type='ROLLBACK')
        with patch.dict(os.environ, EXPECTED_HISTORY_SHA=d.tip(self.hist), EXPECTED_BASE_RELEASE='3'):
            with self.assertRaisesRegex(ValueError, 'Rolled-back content'): self.deploy()
        self.assertEqual(self.cloud.writes, 1)

    def candidate(self, directory, body, **kw):
        return pkg(self.hist.parent / directory, d.tip(self.source), (self.source / d.INPUT).read_bytes(),
                   (self.source / 'scripts/candidate.ts').read_bytes(), body, **kw)

    def refresh(self, package):
        with patch.dict(os.environ, GITHUB_SHA=d.tip(self.source), EXPECTED_HISTORY_SHA=d.tip(self.hist),
                        EXPECTED_BASE_RELEASE=self.cloud.active['release']):
            d.deploy(self.hist, package, self.source, self.cloud)

    def test_same_commit_refresh_then_repacked_noop(self):
        self.deploy()
        changed = self.candidate('changed', b'new upstream release')
        self.refresh(changed)
        self.assertEqual(self.cloud.writes, 2)
        head = d.tip(self.hist)
        duplicate = self.candidate('repacked', b'new upstream release', mtime=123)
        self.assertNotEqual(duplicate.identity['archive'], changed.identity['archive'])
        self.refresh(duplicate)
        self.assertEqual(d.tip(self.hist), head)
        self.assertEqual(self.cloud.writes, 2)

    def test_selection_and_route_changes_are_visible(self):
        route = {'regex': r'^/maven/a/v/a\.jar$', 'destination': 'https://one.invalid/a.jar', 'type': 302}
        key = 'a/v/a.jar'
        self.refresh(self.candidate('one', b'new', choices={key:'one'}, redirects=[route]))
        self.refresh(self.candidate('two', b'new', choices={key:'two'}, redirects=[route]))
        self.refresh(self.candidate('three', b'new', choices={key:'two'}, redirects=[dict(route, destination='https://two.invalid/a.jar')]))
        self.assertEqual(self.cloud.writes, 3)

    def test_exact_route_order_is_not_deployable_change_or_rollback_bypass(self):
        routes = [{'regex': r'^/maven/' + k + r'\.jar$', 'destination': 'https://one.invalid/' + k, 'type': 302} for k in ('a', 'b')]
        keep = d.state(self.hist)['active']
        one = self.candidate('one', b'new', redirects=routes)
        reordered = self.candidate('reordered', b'new', redirects=routes[::-1])
        self.assertNotEqual(one.config, reordered.config)  # Actual upload order is preserved.
        self.refresh(one)
        head = d.tip(self.hist)
        self.refresh(reordered)
        self.assertEqual(d.tip(self.hist), head)
        s = d.state(self.hist); s['active'] = dict(keep, release='3')
        d.persist(self.hist, s, 'Record confirmed rollback')
        self.cloud.active.update(version=keep['version'], release='3', type='ROLLBACK')
        with self.assertRaisesRegex(ValueError, 'Rolled-back content'): self.refresh(reordered)
        self.assertEqual(self.cloud.writes, 1)

    def test_redirect_must_match_only_one_literal_path(self):
        route = {'destination': 'https://one.invalid/a.jar', 'type': 302}
        with self.assertRaisesRegex(ValueError, 'Invalid JAR redirect'):
            self.candidate('overlap', b'new', redirects=[dict(route, regex=r'^/maven/a.b\.jar$'), dict(route, regex=r'^/maven/axb\.jar$')])
        with self.assertRaisesRegex(ValueError, 'Invalid JAR redirect'):
            self.candidate('duplicate', b'new', redirects=[dict(route, regex=r'^/maven/a\-b\.jar$'), dict(route, regex=r'^/maven/a-b\.jar$')])


    def test_refresh_on_docs_only_head_and_no_content_rollback_resurrection(self):
        self.deploy()
        keep = d.state(self.hist)['active']
        self.refresh(self.candidate('bad', b'bad'))
        s = d.state(self.hist); s['active'] = dict(keep, release='4')
        d.persist(self.hist, s, 'Record confirmed rollback')
        self.cloud.active.update(version=keep['version'], release='4', type='ROLLBACK')
        (self.source / 'docs.md').write_text('refresh documentation'); commit(self.source, 'docs only')
        with self.assertRaisesRegex(ValueError, 'Rolled-back content'):
            self.refresh(self.candidate('bad-again', b'bad', mtime=321))
        self.refresh(self.candidate('current', b'new'))
        self.assertEqual(self.cloud.writes, 2)
        self.refresh(self.candidate('fixed', b'fixed'))
        self.assertEqual(self.cloud.writes, 3)

    def test_release_and_recovery_without_financial_apis(self):
        # Use the real IAM check with a transport that refuses every other API.
        cloud = object.__new__(d.Cloud)
        calls = []
        def request(method, url, **kwargs):
            calls.append(url)
            if d.urlsplit(url).hostname in ('cloudbilling.googleapis.com', 'monitoring.googleapis.com'):
                raise PermissionError('Financial API denied')
            self.assertEqual((method, url), ('POST', 'https://cloudresourcemanager.googleapis.com/v1/projects/' + d.PROJECT + ':testIamPermissions'))
            return SimpleNamespace(json=lambda: kwargs['json'])
        cloud.request = request
        for method in ('live', 'upload', 'release', 'smoke'):
            setattr(cloud, method, getattr(self.cloud, method))
        self.cloud.post_timeout = True
        with self.assertRaises(TimeoutError): d.deploy(self.hist, self.package, self.source, cloud)
        d.reconcile(self.hist, cloud)
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.cloud.writes, 1)
        self.assertTrue(d.state(self.hist)['accepted'])
        self.assertEqual(d.state(self.hist)['freezeAt'], 1)

    def test_registered_empty_candidate_cannot_remove_all_routes(self):
        original = d.from_record
        def loaded(*args):
            old = original(*args); old.routes = {'/maven/old.jar': {}}; return old
        with patch.object(d, 'from_record', loaded), patch.object(self.cloud, 'upload', side_effect=AssertionError('unexpected upload')):
            with self.assertRaisesRegex(ValueError, 'All prior JAR routes disappeared'): self.deploy()




if __name__ == '__main__': unittest.main()

