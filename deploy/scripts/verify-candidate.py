"""Boot a verified Core twice with an isolated identity. Never adopt a system DB or use a real token."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


def verify(binary, version, digest):
    with binary.open('rb') as reader:
        sha = hashlib.sha256()
        for block in iter(lambda: reader.read(1024 * 1024), b''):
            sha.update(block)
    if sha.hexdigest() != digest:
        raise ValueError('Candidate checksum mismatch')
    with tempfile.TemporaryDirectory(prefix='berry-canary-') as tmp:
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = str(sock.getsockname()[1])
        origin = 'http://127.0.0.1:' + port
        env = dict(HOME=tmp, BERRY_HOME=tmp, TMPDIR=tmp, DB_PATH=tmp + '/fixture.db', PATH='/usr/bin:/bin:/usr/local/bin',
                   CLI_API_TOKEN=secrets.token_hex(32), BERRY_LISTEN_HOST='127.0.0.1', BERRY_LISTEN_PORT=port,
                   BERRY_PUBLIC_URL=origin)
        reported = subprocess.check_output([binary, '--version'], env=env, cwd=tmp, timeout=20, text=True).strip()
        if reported != f'berry-bot version: {version} (api v1)':
            raise ValueError('Unexpected version: ' + reported)
        # Deployment sets this field; it does not establish identity. The digest and executable above do.
        env['BERRY_BUILD_TAG'] = version
        http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for iteration in (1, 2):
            child = subprocess.Popen([binary, 'core'], env=env, cwd=tmp, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                for _ in range(80):
                    if child.poll() is not None:
                        raise RuntimeError('Candidate stopped before readiness')
                    try:
                        with http.open(origin + '/health', timeout=2) as response:
                            data = json.load(response)
                        break
                    except OSError:
                        time.sleep(0.25)
                else:
                    raise TimeoutError('Core did not become ready')
                if data.get('version') != version or data.get('apiVersion') != 1 or data.get('status') != 'ok':
                    raise ValueError('Health version mismatch')
                with http.open(origin + '/', timeout=3) as page:
                    if page.status != 200 or b'<html' not in page.read().lower():
                        raise ValueError('Missing embedded web assets')
                try:
                    http.open(origin + '/api/machines/test/recovery', timeout=2)
                except urllib.error.HTTPError as error:
                    if error.code != 401:
                        raise
                else:
                    raise ValueError('Anonymous access to recovery endpoint')
                print(json.dumps(dict(boot=iteration, version=version, digest=digest, health='ok', web=200, anonymous=401)))
            finally:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=12)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait()
                        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('version')
    parser.add_argument('sha256')
    args = parser.parse_args()
    verify(args.binary.resolve(), args.version, args.sha256)
