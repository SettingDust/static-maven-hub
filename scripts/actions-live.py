"""Run the reviewed, pinned history-branch copy, not candidate code."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import uuid
from urllib.parse import urlsplit
from datetime import datetime, timezone

PROJECT = 'static-maven-hub'
SITE = 'settingdust-maven'
API = 'https://firebasehosting.googleapis.com/v1beta1/'
SITE_PATH = 'sites/' + SITE
HISTORY = 'refs/heads/hosting-history-' + SITE
FILES = ('candidate.json', 'hosting.tar', 'selections.json')
INPUT = 'mappings/projects.json'
PATHS = (INPUT, ':(top,glob)scripts/**', 'package.json', ':(top,glob)bun.lock*', 'bunfig.toml', '.env', ':(top,glob).env.*', '.github/workflows/manifest-live.yml', '.github/workflows/manifest-live-release.yml')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(b):
    return hashlib.sha256(b).hexdigest()


def file(path):
    require(stat.S_ISREG(path.lstat().st_mode), 'Expected regular file')
    return path.read_bytes()


def git(repo, *args, data=None):
    return subprocess.run(['git', '-C', str(repo), '-c', 'core.hooksPath=' + os.devnull, *args], input=data, stdout=subprocess.PIPE, check=True).stdout


def tip(repo):
    return git(repo, 'rev-parse', 'HEAD').decode().strip()


def remote_tip(repo):
    return git(repo, 'ls-remote', '--exit-code', 'origin', HISTORY).decode().split()[0]


def fresh(source, sha):
    require(re.fullmatch('[a-f0-9]{40}', sha) and tip(source) == sha, 'Unexpected source SHA')
    git(source, 'fetch', '--no-tags', 'origin', 'refs/heads/main')
    git(source, 'merge-base', '--is-ancestor', sha, 'FETCH_HEAD')
    # A change followed by a revert still invalidates the earlier input.
    for rev in git(source, 'rev-list', '--first-parent', sha + '..FETCH_HEAD').decode().splitlines():
        require(not git(source, 'diff', '--name-only', rev + '^1', rev, '--', *PATHS), 'Newer main deployment inputs')


def checked_json(data):
    def unique(items):
        d = dict(items)
        require(len(d) == len(items), 'Duplicate JSON key')
        return d
    return json.loads(data, object_pairs_hook=unique)


class Package:
    def __init__(self, path):
        require(not path.is_symlink() and set(p.name for p in path.iterdir()) == set(FILES), 'Unexpected package layout')
        raw = {name: file(path / name) for name in FILES}
        m = self.meta = checked_json(raw['candidate.json'])
        self.files = {}
        self.path = path
        for key, name in [('archive', 'hosting.tar'), ('selections', 'selections.json')]:
            require(m[key] == {'path': name, 'size': len(raw[name]), 'sha256': digest(raw[name])}, 'Candidate digest or size mismatch')
        selections = checked_json(raw['selections.json'])
        require(m['version'] == 2 and selections['version'] == 1 and selections['site'] == SITE and selections['archiveSha256'] == m['archive']['sha256'] and isinstance(selections['choices'], dict), 'Invalid selection binding')
        self.selected = selections['choices']
        require(re.fullmatch('[a-f0-9]{40}', m['commit']) and m['tools']['packager']['source'] == 'HEAD', 'Missing candidate provenance')
        self.identity = {'object': digest(raw['candidate.json']), 'sha': m['commit'], 'archive': m['archive']['sha256'], 'selections': m['selections']['sha256']}
        with tarfile.open(fileobj=io.BytesIO(raw['hosting.tar']), mode='r:') as tar:
            rows = iter(m['files'])
            for entry in tar:
                row = next(rows, None)
                name = entry.name
                require(entry.type == tarfile.REGTYPE and row and row['path'] == name and row['size'] == entry.size and name not in self.files, 'Invalid archive member')
                require((name == 'firebase.json' or name.startswith('public/')) and all(re.fullmatch(r'[A-Za-z0-9_+-][A-Za-z0-9_+.~-]*', part) for part in name.split('/')), 'Unsafe hosting path')
                body = tar.extractfile(entry).read()
                require(digest(body) == row['sha256'], 'Archive member mismatch')
                self.files[name] = body
            require(next(rows, None) is None, 'Incomplete archive')
        cfg = checked_json(self.files.pop('firebase.json'))
        require('hosting' in cfg and set(cfg) <= {'hosting', 'emulators'}, 'Unexpected Firebase config')
        h = cfg['hosting']
        require(set(h) == {'public', 'headers', 'redirects'} and h['public'] == 'public' and 'public/index.html' in self.files, 'Unsupported Hosting config')
        self.config = {'headers': [], 'redirects': []}
        for header in h['headers']:
            require(set(header) == {'glob', 'headers'}, 'Unsupported Hosting headers')
            self.config['headers'].append({'glob': header['glob'], 'headers': {v['key']: v['value'] for v in header['headers']}})
        self.routes = {}
        for route in h['redirects']:
            require(set(route) == {'regex', 'destination', 'type'} and route['type'] in (302, 307) and urlsplit(route['destination']).scheme == 'https', 'Invalid redirect')
            pattern = route['regex']
            plain = re.sub(r'\\([.\-+])', r'\1', pattern[1:-1])
            exact = '^' + plain.replace('.', r'\.').replace('+', r'\+') + '$'
            require(pattern.replace(r'\-', '-') == exact and re.fullmatch(r'/maven/[a-zA-Z0-9._+/~-]+\.jar', plain) and plain not in self.routes, 'Invalid JAR redirect')
            self.routes[plain] = route
            self.config['redirects'].append({'regex': pattern, 'location': route['destination'], 'statusCode': route['type']})
        # Compare what Hosting serves and what the next build will use. Receipt
        # fields, tar headers, JSON key order and emulator config do not deploy.
        parts = {'files': {r['path']: r['sha256'] for r in m['files'] if r['path'] != 'firebase.json'},
                 'headers': self.config['headers'], 'choices': self.selected,
                 'redirects': {path: [r['destination'], r['type']] for path, r in self.routes.items()}}
        self.content = digest(json.dumps(parts, sort_keys=True, separators=(',', ':')).encode())


def from_record(history, record):
    oid = record['object']
    require(re.fullmatch('[a-f0-9]{64}', oid), 'Invalid history object id')
    pkg = Package(history / 'objects' / oid)
    require(all(record.get(k) == v for k, v in pkg.identity.items()), 'Historical package mismatch')
    return pkg


def state(history):
    s = checked_json(file(history / 'state.json'))
    require(s['schema'] == 1 and s['site'] == SITE and type(s['maxBytes']) is int and s['maxBytes'] > 0, 'Invalid history state')
    require(type(s.get('freezeAt')) in (int, float) and 0 < s['freezeAt'] <= datetime.now(timezone.utc).timestamp(), 'Missing valid writer freeze record')
    return s


def prepare(history, work):
    s = state(history)
    require(s['pending'] is None, 'Pending deployment; reconcile first')
    if s['active'] is None:
        require(s['accepted'] is False, 'Invalid empty history')
        print('EMPTY')
        return
    require(s['accepted'] is True, 'Missing accepted baseline')
    active = s['active']
    pkg = from_record(history, active)
    work.mkdir(parents=True, exist_ok=True)
    shutil.copytree(pkg.path, work / 'previous')
    d = work / 'state'
    d.mkdir()
    (d / (SITE + '.activation.json')).write_text(json.dumps({'version': 1, 'release': active['release'], 'site': SITE, 'archiveSha256': active['archive'], 'selectionsSha256': active['selections']}), encoding='utf8')
    print(active['release'])


def persist(history, s, msg, package=None, reserve=False):
    old = tip(history)
    require(old == remote_tip(history), 'Concurrent history change')
    paths = ['state.json']
    if package:
        key = 'objects/' + package.identity['object']
        dest = history / key
        if dest.exists():
            from_record(history, package.identity)
        else:
            shutil.copytree(package.path, dest)
        paths.append(key)
    (history / 'state.json').write_text(json.dumps(s, sort_keys=True, indent=2) + '\n', encoding='utf8')
    git(history, 'add', '--', *paths)
    git(history, 'commit', '-m', msg, '--', *paths)
    require(git(history, 'rev-parse', '--is-shallow-repository').strip() == b'false', 'Full history required')
    ids = git(history, 'rev-list', '--objects', '--no-object-names', 'HEAD')
    sizes = git(history, 'cat-file', '--batch-check=%(objectsize)', data=ids)
    # Reserve three subsequent state blobs plus bounded commit/tree metadata.
    remaining = 3 * ((history / 'state.json').stat().st_size + 65536) if reserve else 0
    require(sum(map(int, sizes.splitlines())) + remaining <= s['maxBytes'], 'History capacity exceeded')
    try:
        git(history, 'push', 'origin', 'HEAD:' + HISTORY)
    except subprocess.CalledProcessError:
        if remote_tip(history) != tip(history):
            raise
    require(remote_tip(history) == tip(history), 'History write not confirmed')


class Cloud:
    def __init__(self):
        from google.oauth2.service_account import Credentials
        from google.auth.transport.requests import AuthorizedSession
        import requests
        key = checked_json(file(Path(os.environ['GOOGLE_APPLICATION_CREDENTIALS'])))
        require(key['project_id'] == PROJECT and key['token_uri'] == 'https://oauth2.googleapis.com/token', 'Unexpected deploy identity')
        self.session = AuthorizedSession(Credentials.from_service_account_info(key, scopes=['https://www.googleapis.com/auth/cloud-platform']))
        self.public = requests.Session()

    def request(self, method, url, **kw):
        r = self.session.request(method, url, allow_redirects=False, timeout=(15, 120), **kw)
        require(200 <= r.status_code < 300, 'Google API returned HTTP ' + str(r.status_code) + ' (' + urlsplit(url).hostname + ')')
        return r

    def live(self):
        # The site releases collection is the live channel, newest first.
        page = self.request('GET', API + SITE_PATH + '/releases', params={'pageSize': 1}).json()
        releases = page.get('releases', [])
        require(isinstance(releases, list), 'Invalid release list')
        if not releases:
            require(not page.get('nextPageToken'), 'Incomplete release list')
            return None
        rel = releases[0]
        def suffix(name, pattern):
            m = re.fullmatch(r'(?:projects/[^/]+/)?' + SITE_PATH + pattern + r'/([A-Za-z0-9._-]+)', name)
            require(m, 'Unexpected Hosting identity')
            return m[1]
        return dict(release=suffix(rel['name'], r'(?:/channels/live)?/releases'), version=suffix(rel['version']['name'], '/versions'), message=rel.get('message', ''), type=rel.get('type'))

    def permissions(self):
        needed = ['firebasehosting.sites.get', 'firebasehosting.sites.update']
        proof = self.request('POST', 'https://cloudresourcemanager.googleapis.com/v1/projects/' + PROJECT + ':testIamPermissions', json={'permissions': needed}).json()
        require(set(needed) <= set(proof.get('permissions', [])), 'Deploy identity lacks required project permissions')

    def upload(self, package, intent):
        res = self.request('POST', API + SITE_PATH + '/versions', json={'config': package.config, 'labels': {'hub-intent': intent}}).json()
        m = re.fullmatch(r'(?:projects/[^/]+/)?' + SITE_PATH + r'/versions/([A-Za-z0-9._-]+)', res['name'])
        require(m, 'Unexpected new Hosting version')
        version = m[1]
        url = API + SITE_PATH + '/versions/' + version
        blobs, paths = {}, {}
        for path, body in package.files.items():
            compressed = gzip.compress(body, mtime=0)
            key = digest(compressed)
            blobs[key], paths['/' + path.removeprefix('public/')] = compressed, key
        items = list(paths.items())
        for start in range(0, len(items), 1000):
            page = dict(items[start:start+1000])
            needed = self.request('POST', url + ':populateFiles', json={'files': page}).json()
            for key in needed.get('uploadRequiredHashes', []):
                require(key in page.values(), 'Unknown upload digest')
                upload = needed['uploadUrl']
                u = urlsplit(upload)
                require(u.scheme == 'https' and u.netloc == 'upload-firebasehosting.googleapis.com' and not u.query and not u.fragment, 'Unexpected upload URL')
                self.request('POST', upload.rstrip('/') + '/' + key, data=blobs[key], headers={'Content-Type': 'application/octet-stream'})
        final = self.request('PATCH', url, params={'updateMask': 'status'}, json={'status': 'FINALIZED'}).json()
        require(final.get('status') == 'FINALIZED', 'Version not finalized')
        return version

    def release(self, pending):
        self.request('POST', API + SITE_PATH + '/channels/live/releases', params={'versionName': SITE_PATH + '/versions/' + pending['version']}, json={'message': pending['marker']})

    def smoke(self, pkg, old):
        def visit(method, path, status, location=None, body=None):
            response = self.public.request(method, 'https://' + SITE + '.web.app' + path, allow_redirects=False, timeout=40)
            require(response.status_code == status and response.headers.get('Location') == location and (body is None or response.content == body), 'Public acceptance failed: ' + method + ' ' + path)
        visit('GET', '/', 200, body=pkg.files['public/index.html'])
        require(all('/maven/' + path in pkg.routes for path in pkg.selected), 'Selected JAR lacks redirect')
        has_jars = bool(pkg.selected or pkg.routes)
        for depth in (1, 2, 3):
            name = next((p for p in pkg.files if p.startswith('public/browse/') and p.endswith('/index.html') and len(p.split('/')) == depth + 3), None)
            require(name or not has_jars, 'Missing browse page for selected JARs')
            if name:
                visit('GET', name[len('public'):-len('index.html')], 200, body=pkg.files[name])
        for suffix in ('/maven-metadata.xml', '.pom', '.sha256'):
            name = next((p for p in pkg.files if p.startswith('public/maven/') and p.endswith(suffix)), None)
            require(name or not has_jars, 'Missing Maven file for selected JARs: ' + suffix)
            if name:
                path = name.removeprefix('public')
                visit('GET', path, 200, body=pkg.files[name]); visit('HEAD', path, 200)
        if pkg.routes:
            name = next((p for p in pkg.routes if old and p in old.routes), next(iter(pkg.routes)))
            route = pkg.routes[name]
            for method in ('GET', 'HEAD'):
                visit(method, name, route['type'], route['destination'])
        withdrawn = sorted(old.routes.keys() - pkg.routes.keys()) if old else []
        print('Withdrawn routes:', len(withdrawn) if withdrawn else 'not applicable; none in this release')
        visit('GET', '/maven/hub-smoke/not-registered/0/not-registered-0.jar', 404)
        for path in withdrawn:
            visit('GET', path, 404); visit('HEAD', path, 404)


def baseline(active, live):
    if active is None or live is None:
        return active is live
    return active['release'] == live['release'] and active['version'] == live['version']


def reconcile(history, cloud):
    s = state(history)
    p = s['pending']
    live = cloud.live()
    if not p:
        active = s['active']
        require(s['accepted'] is (active is not None) and baseline(active, live), 'Live differs from accepted history; reconcile manually')
        if active is not None:
            from_record(history, active)
        return s
    require(p.get('version'), 'Upload intent unresolved; inspect Hosting version label before clearing; never retry automatically')
    require(live and live['version'] == p['version'] and live['message'] == p['marker'] and live['type'] == 'DEPLOY' and (p['before'] is None or live['release'] != p['before']['release']), 'Pending release not confirmed; inspect live and pending; do not retry activation')
    package = from_record(history, p)
    old = from_record(history, p['before']) if p['before'] is not None else None
    active = dict(package.identity, release=live['release'], version=live['version'])
    if s['active'] != active or s['accepted']:
        s.update(active=active, accepted=False)
        persist(history, s, 'Record confirmed Hosting activation')
    cloud.smoke(package, old)
    require(baseline(active, cloud.live()), 'Live changed during acceptance')
    s.update(accepted=True, pending=None)
    persist(history, s, 'Accept public Hosting release')
    return s


def withdrawn_records(history):
    # A normal activation matches the previous finalized intent. A separately
    # recorded rollback withdraws its predecessor, not all builds of that SHA.
    require(git(history, 'rev-parse', '--is-shallow-repository').strip() == b'false', 'Full history required')
    prev, versions, removed = None, set(), {}
    for rev in git(history, 'log', '--first-parent', '--reverse', '--format=%H', '--', 'state.json').decode().splitlines():
        row = checked_json(git(history, 'show', rev + ':state.json'))
        require(row['site'] == SITE, 'Foreign history state')
        active = row['active']
        if active is None:
            require(not versions, 'Cannot reset accepted history to empty')
            continue
        if prev:
            old, intent = prev['active'], prev['pending']
            confirmed = intent and (intent['object'], intent['version']) == (active['object'], active['version'])
            if old['object'] != active['object'] and (not confirmed or active['version'] in versions):
                removed[old['object']] = old
            # The live receipt may not have been written before a rollback.
            if intent and not row['pending'] and intent['version'] and not confirmed:
                removed[intent['object']] = intent
        versions.add(active['version'])
        prev = row
    return removed.values()


def deploy(history, package, source, cloud):
    expected = os.environ['GITHUB_SHA']
    fresh(source, expected)
    require(os.environ['EXPECTED_HISTORY_SHA'] == tip(history) == remote_tip(history), 'Build used a different history tip')
    s = reconcile(history, cloud)
    active = s['active']
    require((active['release'] if active is not None else 'EMPTY') == os.environ['EXPECTED_BASE_RELEASE'], 'Build used a different active release')
    require(package.identity['sha'] == expected and package.meta['input']['path'] == INPUT, 'Unexpected candidate SHA/input')
    data = git(source, 'show', expected + ':' + INPUT)
    require(package.meta['input'] == dict(path=INPUT, size=len(data), sha256=digest(data)) and package.meta['tools']['packager']['sha256'] == digest(git(source, 'show', expected + ':scripts/candidate.ts')), 'Provenance mismatch')
    projects = checked_json(data)['projects']
    require(isinstance(projects, list), 'Missing registration list')
    previous = from_record(history, active) if active is not None else None
    if projects and not package.routes and previous and previous.routes:
        raise ValueError('All prior JAR routes disappeared while registrations remain; independent review required')
    if previous and previous.content == package.content:
        print('No change in Hosting content or source selections; skipping deployment.')
        return
    for record in withdrawn_records(history):
        require(from_record(history, record).content != package.content, 'Rolled-back content cannot be revived')
    cloud.permissions()
    p = dict(package.identity, version=None, marker='hub:' + uuid.uuid4().hex + ':' + package.identity['archive'], before=active, started=datetime.now(timezone.utc).timestamp())
    s['pending'] = p
    persist(history, s, 'Journal candidate before first Hosting write', package, reserve=True)
    version = cloud.upload(package, p['marker'].split(':')[1])
    p['version'] = version
    persist(history, s, 'Record finalized candidate before release')
    fresh(source, expected)
    require(remote_tip(history) == tip(history) and baseline(active, cloud.live()), 'Activation precondition changed')
    cloud.release(p)
    reconcile(history, cloud)


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='command', required=True)
    for command, args in [('prepare', ['history', 'work']), ('deploy', ['history', 'candidate', 'source']), ('reconcile', ['history', 'source'])]:
        sub = commands.add_parser(command)
        for arg in args:
            sub.add_argument(arg, type=Path)
    args = parser.parse_args()
    if args.command == 'prepare':
        prepare(args.history, args.work)
    else:
        require(not git(args.history, 'status', '--porcelain', '--untracked-files=all') and tip(args.history) == remote_tip(args.history), 'Dirty or stale history checkout')
        cloud = Cloud()
        # A previously completed release can be reconciled without write permission.
        if args.command == 'deploy':
            deploy(args.history, Package(args.candidate), args.source, cloud)
        else:
            reconcile(args.history, cloud)
            cloud.permissions()


if __name__ == '__main__':
    main()

