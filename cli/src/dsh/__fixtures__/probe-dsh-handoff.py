#!/usr/bin/env python3
"""Manual macOS acceptance probe for installed @deepseek-ai/dsh 0.2.2-rc.5.

    python3 -B probe-dsh-handoff.py
    python3 -B probe-dsh-handoff.py --node /path/to/node --dsh-js /path/to/dsh/lib/bin.js

No npm installs, network, actual models, credentials or real session data. The
only child working directories, HOME and DSH_HOME live in a fresh /tmp tree;
all children run under macOS sandbox-exec with network disabled. The Python
runner owns and cleans up the test processes and scratch files. This is a
same-installation process handoff test, not a cross-version migration test.
"""
import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import sys
import tempfile
import time


DEFAULT_DSH = '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js'
SANDBOX = '/usr/bin/sandbox-exec'
TIMEOUT = 15
FAKE_MODEL = Path(__file__).with_name('handoff-fake-model.mjs').read_text(encoding='utf-8')


def check(condition, detail):
    if not condition:
        raise RuntimeError(detail)


class Acp:
    def __init__(self, stack, name, node, entry, home, workspace, permission):
        self.name = name
        self.workspace = workspace
        self.stderr = home / (name + '.stderr')
        self.notifications = []
        self.buffer = b''
        self.request_id = 0
        env = {
            'PATH': '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
            'HOME': str(home / 'os-home'), 'DSH_HOME': str(home / 'dsh-home'),
            'TMPDIR': str(home / 'tmp'), 'DSH_TELEMETRY_DISABLED': '1',
            'DSH_PERMISSION_MODE': permission,
        }
        command = [SANDBOX, '-p', '(version 1)(allow default)(deny network*)',
                   str(node), str(entry), '--profile', 'acp']
        with self.stderr.open('wb') as stderr:
            self.proc = subprocess.Popen(command, env=env, cwd=workspace, stderr=stderr,
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        stack.callback(self.cleanup)

    def cleanup(self):
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(timeout=5)
        self.proc.stdin.close()
        self.proc.stdout.close()

    def eof(self):
        self.proc.stdin.close()
        code = self.proc.wait(timeout=TIMEOUT)
        check(code == 0, f'{self.name}: EOF exit {code}')

    def send(self, method, params):
        self.request_id += 1
        message = dict(jsonrpc='2.0', id=self.request_id, method=method, params=params)
        self.proc.stdin.write((json.dumps(message) + '\n').encode())
        return self.request_id

    def call(self, method, params):
        request_id = self.send(method, params)
        deadline = time.monotonic() + TIMEOUT
        with selectors.DefaultSelector() as selector:
            selector.register(self.proc.stdout, selectors.EVENT_READ)
            while True:
                while b'\n' not in self.buffer:
                    remaining = deadline - time.monotonic()
                    check(remaining > 0 and selector.select(remaining), f'{self.name}: timeout in {method}')
                    chunk = os.read(self.proc.stdout.fileno(), 8192)
                    check(chunk, f'{self.name}: unexpected EOF in {method} (exit {self.proc.poll()})')
                    self.buffer += chunk
                line, self.buffer = self.buffer.split(b'\n', 1)
                event = json.loads(line)
                if 'method' in event:
                    self.notifications.append(event)
                    # No test supplies MCP servers or executes tools. A request
                    # for a client-side action is unexpected, not approved.
                    check('id' not in event, f'{self.name}: unexpected server request {event}')
                elif event.get('id') == request_id:
                    return event

    def result(self, method, params):
        response = self.call(method, params)
        check('result' in response, f'{self.name} {method}: {response}')
        return response['result']

    def error(self, method, params, code, detail):
        response = self.call(method, params)
        error = response.get('error', {})
        check(error.get('code') == code and detail in json.dumps(error),
              f'{self.name} {method}: expected {code} {detail}; got {response}')

    def initialize(self):
        result = self.result('initialize', {'protocolVersion': 1, 'clientCapabilities': {}})
        caps = result['agentCapabilities']
        check(result['protocolVersion'] == 1 and not caps.get('loadSession')
              and {'list', 'resume', 'close'} <= caps['sessionCapabilities'].keys(),
              f'{self.name}: unexpected ACP capabilities: {caps}')

    def new(self):
        return self.result('session/new', {'cwd': str(self.workspace), 'mcpServers': []})


def patch_at(home, sessions, model):
    patch = home / 'dsh-home' / 'cordis.patch.yml'
    # JSON strings are valid YAML scalars. Replace atomically so a peer cannot
    # accidentally boot while the patch is half written.
    staged = patch.with_suffix('.tmp')
    staged.write_text(f'''- insert:
    - id: handoff-offline-fake
      name: {json.dumps(str(home / 'fake.mjs'))}
- id: acp
  config:
    provider: offline-fake
    model: {model}
- id: session-persistence-jsonl
  config:
    root: {json.dumps(str(sessions))}
    compression: none
''', encoding='utf-8')
    staged.replace(patch)


def model_of(result):
    value = next(option['currentValue'] for option in result['configOptions'] if option['id'] == 'model')
    return json.loads(value)


def prompt_params(session_id, text):
    return {'sessionId': session_id, 'prompt': [{'type': 'text', 'text': text}]}


def log_path(sessions, session_id):
    files = list(sessions.glob(f'*/{session_id}/session.v4.jsonl'))
    check(len(files) == 1, f'expected one materialized v4 log for {session_id}: {files}')
    return files[0]


def read_records(path):
    return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]


def run_probe(stack, node, entry, home):
    for child in ('work', 'os-home', 'dsh-home', 'tmp'):
        (home / child).mkdir()
    (home / 'fake.mjs').write_text(FAKE_MODEL, encoding='utf-8')
    workspace = home / 'work'
    sessions = home / 'dsh-home' / 'sessions'

    def start(name, permission):
        client = Acp(stack, name, node, entry, home, workspace, permission)
        client.initialize()
        return client

    patch_at(home, sessions, 'v1')
    old = start('old', 'workspace-write')
    original = old.new()
    sid = original['sessionId']
    restore = {'sessionId': sid, 'cwd': str(workspace), 'mcpServers': []}
    check(model_of(original) == ['offline-fake', 'v1'], original)
    artifact = log_path(sessions, sid)
    check(artifact.with_name('session.lock').is_file(), 'new reply did not materialize POSIX write lease')
    old.error('session/resume', restore, -32602, 'already active')
    result = old.result('session/prompt', prompt_params(sid, 'turn-one-probe'))
    check(result['stopReason'] == 'end_turn', result)

    patch_at(home, sessions, 'v2')
    new = start('new', 'read-only')
    listed = new.result('session/list', {'cwd': str(workspace)})['sessions']
    check(any(row['sessionId'] == sid for row in listed), 'foreign writer session not listed')
    new.error('session/load', restore, -32601, 'session/load')
    new.error('session/resume', dict(restore, cwd=str(home)), -32602, 'session cwd does not match')
    new.error('session/resume', restore, -32603, 'already owned by an active write handle')
    print('PASS: new reply materializes session; foreign list works while write-resume is locked; no session/load')

    fresh = new.new()
    check(model_of(fresh) == ['offline-fake', 'v2'], fresh)
    stale = old.new()
    check(model_of(stale) == ['offline-fake', 'v1'], stale)
    print('PASS: new process uses edited patch; original process still uses startup patch (default ACP HMR off)')

    old.result('session/close', {'sessionId': sid})
    before = artifact.read_text(encoding='utf-8')
    check('fake:v1:first' in before and 'turn/end' in before, 'close did not durably flush first turn')
    offset = len(new.notifications)
    resumed = new.result('session/resume', restore)
    check(model_of(resumed) == ['offline-fake', 'v1'], resumed)
    check(len(new.notifications) == offset, 'resume unexpectedly replayed history updates')
    old.error('session/resume', restore, -32603, 'already owned by an active write handle')
    result = new.result('session/prompt', prompt_params(sid, 'turn-two-probe'))
    check(result['stopReason'] == 'end_turn', result)
    output = [message['params']['update'].get('content', {}).get('text')
              for message in new.notifications[offset:]
              if message.get('method') == 'session/update' and message['params']['sessionId'] == sid]
    check(output == ['fake:v1:second:first=true:reply=true'], output)
    new.result('session/close', {'sessionId': sid})
    records = read_records(artifact)
    permissions = [r['data']['mode'] for r in records if r.get('type') == 'sandbox/mode']
    fresh_permissions = [r['data']['mode'] for r in read_records(log_path(sessions, fresh['sessionId']))
                         if r.get('type') == 'sandbox/mode']
    check(permissions == ['workspace-write'] and fresh_permissions == ['read-only'], (permissions, fresh_permissions))
    print('PASS: close→resume same ID, existing mode/model preserved; no historical updates; next model call sees history')

    # Crash a different isolated session at a controlled model-dispatch fence.
    crash_id = stale['sessionId']
    crash_log = log_path(sessions, crash_id)
    old.send('session/prompt', prompt_params(crash_id, 'inflight-probe'))
    deadline = time.monotonic() + TIMEOUT
    while not (workspace / 'fake-inflight-marker').exists():
        check(time.monotonic() < deadline and old.proc.poll() is None, 'fake model did not reach crash fence')
        time.sleep(0.01)
    old.proc.kill()
    old.proc.wait(timeout=5)
    prefix = read_records(crash_log)
    check(any(r.get('type') == 'turn/start' for r in prefix)
          and not any(r.get('type') == 'turn/end' for r in prefix)
          and 'uncommitted-inflight-delta' not in crash_log.read_text(encoding='utf-8'),
          'unexpected data in crash prefix')
    new.result('session/resume', dict(restore, sessionId=crash_id))
    repaired = read_records(crash_log)
    check(repaired[:len(prefix)] == prefix and any(
        r.get('type') == 'turn/end' and r['data']['reason'] == {'kind': 'interrupted'}
        for r in repaired[len(prefix):]), 'resume did not append a durable interrupted turn closer')
    new.eof()
    successor = start('successor', 'read-only')
    successor.result('session/resume', dict(restore, sessionId=crash_id))
    successor.eof()
    print('PASS: process death releases lease; resume durably repairs interrupted turn; EOF releases lease again')


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--node', default=shutil.which('node'), help='Node executable (default: node from PATH)')
    parser.add_argument('--dsh-js', default=DEFAULT_DSH, help='Installed DSH JavaScript CLI entry')
    args = parser.parse_args()
    if sys.platform != 'darwin' or not os.access(SANDBOX, os.X_OK):
        parser.error('macOS sandbox-exec is required; refusing to run without an offline sandbox')
    if args.node is None or not os.access(args.node, os.X_OK):
        parser.error('provide the Node executable with --node')
    node = Path(args.node).resolve(strict=True)
    entry = Path(args.dsh_js).resolve(strict=True)
    manifest = json.loads((entry.parent.parent / 'package.json').read_text(encoding='utf-8'))
    check(manifest.get('name') == '@deepseek-ai/dsh', f'{entry} is not an installed DSH CLI')
    print(f'Probing {manifest["name"]} {manifest["version"]} ({entry})', flush=True)

    with tempfile.TemporaryDirectory(prefix='probe-dsh-handoff-', dir='/tmp') as tmp:
        home = Path(tmp).resolve(strict=True)
        try:
            with ExitStack() as stack:
                run_probe(stack, node, entry, home)
        except Exception:
            for path in home.glob('*.stderr'):
                stderr = path.read_text(encoding='utf-8', errors='replace')
                if stderr:
                    print(f'{path.name}:\n{stderr[-8000:]}', file=sys.stderr)
            raise


if __name__ == '__main__':
    main()
