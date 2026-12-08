import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile
import uuid
from urllib.parse import urlsplit

PROJECT = 'static-maven-hub'
SITE = 'settingdust-maven'
API = 'https://firebasehosting.googleapis.com/v1beta1/'
SITE_PATH = 'sites/' + SITE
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


    def release(self, version, marker):
        self.request('POST', API + SITE_PATH + '/channels/live/releases', params={'versionName': SITE_PATH + '/versions/' + version}, json={'message': marker})

    def smoke(self, pkg):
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
            name = next(iter(pkg.routes))
            route = pkg.routes[name]
            for method in ('GET', 'HEAD'):
                visit(method, name, route['type'], route['destination'])

        visit('GET', '/maven/hub-smoke/not-registered/0/not-registered-0.jar', 404)


def deploy(package, source, cloud):
    expected = os.environ['GITHUB_SHA']
    fresh(source, expected)
    require(package.identity['sha'] == expected and package.meta['input']['path'] == INPUT, 'Unexpected candidate SHA/input')
    data = git(source, 'show', expected + ':' + INPUT)
    require(package.meta['input'] == dict(path=INPUT, size=len(data), sha256=digest(data)) and package.meta['tools']['packager']['sha256'] == digest(git(source, 'show', expected + ':scripts/candidate.ts')), 'Provenance mismatch')
    marker = 'hub:' + uuid.uuid4().hex
    version = cloud.upload(package, marker.split(':')[1])
    fresh(source, expected)
    cloud.release(version, marker)
    live = cloud.live()
    require(live and live['version'] == version and live['message'] == marker, 'Released version not live')
    cloud.smoke(package)


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('candidate', type=Path)
    parser.add_argument('source', type=Path)
    args = parser.parse_args()
    deploy(Package(args.candidate), args.source, Cloud())
