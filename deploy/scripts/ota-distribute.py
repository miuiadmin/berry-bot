"""Transport verified release files into the private staging area only.

The ordinary mirror verifier is still the sole publisher. A failed delta never
becomes a candidate. A fresh pass skips already delivered platform archives.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import time

SCRIPTS = Path(__file__).resolve().parent
REPO = 'miuiadmin/berry-bot'
PUBLIC = SCRIPTS.parents[1] / 'cli/src/runner/ota-public.pem'
ROOT = '/var/www/berry-ota'
PLATFORMS = ('darwin-arm64', 'linux-x64-baseline', 'darwin-x64', 'linux-arm64', 'windows-x64')
VERSION = re.compile(r'0\.2\.(?:0|[1-9][0-9]{0,3})')


def sha(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for data in iter(lambda: f.read(1024 * 1024), b''):
            h.update(data)
    return h.hexdigest()


def manifest(file):
    # This is a second verifier; the server authenticates again on promotion.
    js = """import {readFileSync as read} from 'node:fs';
    import {createPublicKey} from 'node:crypto';
    const {authenticate}=await import(process.argv[1]);
    console.log(JSON.stringify(authenticate(read(process.argv[2],'utf8'), createPublicKey(read(process.argv[3])))))"""
    return json.loads(subprocess.check_output(['node', '--input-type=module','-e',js,
        (SCRIPTS/'ota-format.mjs').as_uri(),file,PUBLIC], timeout=15))


def download(work, version, name, expected=None):
    path = work / name
    for _ in range(2):
        result = subprocess.run(['gh','release','download','v'+version,'-R',REPO,'--pattern',name,
            '--dir',str(work),'--clobber'], stderr=subprocess.DEVNULL, timeout=180)
        if result.returncode == 0 and (not expected or sha(path) == expected):
            return path
    raise ValueError('release asset incomplete: '+name)


class Mirror:
    def __init__(self, work):
        self.work = work
        user = os.getenv('BERRY_OTA_MIRROR_USER') or 'root'
        host = os.environ['BERRY_OTA_MIRROR_HOST']
        if not re.fullmatch('[a-z_][a-z0-9_-]*',user) or not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9.-]*',host):
            raise ValueError('invalid SSH destination')
        self.dest = user+'@'+host
        hostfile = work/'hosts'
        self.transport = ['ssh','-i',str(work/'key'),'-o','BatchMode=yes','-o','IdentitiesOnly=yes',
            '-o','ConnectTimeout=15','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
            '-o','UserKnownHostsFile='+str(hostfile),'-o','StrictHostKeyChecking='+('yes' if hostfile.exists() else 'accept-new')]
        self.prefix = ['runuser','-u','berry-ota','--'] if user == 'root' else []
        self.folder = ROOT+'/.transport-'+str(os.getpid())+'-'+os.urandom(8).hex()

    def run(self, args):
        return subprocess.check_output([*self.transport,self.dest,shlex.join(self.prefix+args)],timeout=200).decode().strip()

    def transfer(self, path, remote):
        # No -a: uid/gid 1001 from a hosted runner must not own the incoming folder.
        # Keep file transfers independent so a slow secondary cannot delay a primary.
        command = ['rsync','--timeout=90','--partial-dir=.rsync-partial','--chmod=F600','--perms',
            '--rsync-path='+shlex.join(self.prefix+['rsync']),'-e',shlex.join(self.transport),str(path),self.dest+':'+remote]
        for _ in range(2):
            if subprocess.run(command,timeout=600).returncode == 0:
                return
        raise RuntimeError('incomplete transfer')

    def current(self):
        return self.run(['python3','-c',"import json; print(json.loads(json.load(open('/var/www/berry-ota/latest/ota.json'))['payload'])['version'])"])

    def present(self, name, expected):
        code = '''import hashlib,sys,pathlib
for f in sys.argv[2:]:
 p=pathlib.Path(f)
 if not p.is_symlink() and p.is_file() and hashlib.sha256(p.read_bytes()).hexdigest()==sys.argv[1]:
  print('yes');break'''
        return self.run(['python3','-c',code,expected,ROOT+'/'+self.version+'/'+name,self.incoming+'/'+name])=='yes'

    def deliver(self, platform):
        name=f'berry-bot-{platform}-{self.version}.tar.gz'
        expected=self.signed['assets'][name]['sha256']
        if self.present(name,expected):
            return (platform, 'verified-cache', 0)
        file=download(self.work,self.version,name,expected)
        if self.base:
            try:
                old_name=f"berry-bot-{platform}-{self.base['version']}.tar.gz"
                old_hash=self.base['assets'][old_name]['sha256']
                old=download(self.work,self.base['version'],old_name,old_hash)
                patch=self.work/(platform+'.delta')
                subprocess.run(['python3',SCRIPTS/'ota-delta.py','make',old,file,patch,expected,old_hash],check=True,timeout=200)
                if self.present(name,expected):
                    return (platform,'verified-cache',0)
                remote=self.folder+'/'+patch.name
                self.transfer(patch,remote)
                self.run(['python3',self.folder+'/ota-delta.py','apply',ROOT+'/'+self.base['version']+'/'+old_name,
                    remote,self.incoming+'/'+name,expected,old_hash])
                return (platform,'delta',patch.stat().st_size)
            except (OSError,ValueError,subprocess.SubprocessError,RuntimeError):
                print(platform,'delta unavailable; verify cache then use full transfer',flush=True)
        if self.present(name,expected):
            return (platform,'verified-cache',0)
        self.transfer(file,self.incoming+'/'+name)
        if not self.present(name,expected):
            raise ValueError('remote digest mismatch: '+name)
        return (platform,'full',file.stat().st_size)

    def reconcile(self):
        release=json.loads(subprocess.check_output(['gh','api','repos/'+REPO+'/releases/latest'],timeout=30))
        self.version=release['tag_name'].removeprefix('v')
        if not VERSION.fullmatch(self.version) or release['draft'] or release['prerelease']:
            raise ValueError('expected stable release')
        file=download(self.work,self.version,'ota.json')
        self.signed=manifest(file)
        if self.signed['version']!=self.version:
            raise ValueError('manifest/version mismatch')
        old=self.current()
        if not VERSION.fullmatch(old) or int(old.split('.')[-1])>int(self.version.split('.')[-1]):
            raise ValueError('unexpected mirror or downgrade')
        self.base=None
        if old!=self.version:
            try:
                base_dir=self.work/'base';base_dir.mkdir()
                candidate=manifest(download(base_dir,old,'ota.json'))
                if candidate['version']==old:
                    self.base=candidate
            except (OSError,ValueError,subprocess.SubprocessError):
                print('No signed delta base; using full transport')
        self.incoming=ROOT+'/.incoming-'+self.version
        self.run(['python3','-c',"import os,pathlib,sys; p=pathlib.Path(sys.argv[1]);p.mkdir(mode=0o700,exist_ok=True);assert not p.is_symlink() and p.is_dir() and p.stat().st_uid==os.getuid();os.mkdir(sys.argv[2],0o700)",self.incoming,self.folder])
        try:
            if not self.present('ota.json',sha(file)):
                self.transfer(file,self.incoming+'/ota.json')
            if self.base:
                self.transfer(SCRIPTS/'ota-delta.py',self.folder+'/ota-delta.py')
            failed=[]
            with ThreadPoolExecutor(max_workers=2) as pool:
                for start,end in [(0,2),(2,5)]:
                    pending=[(target,pool.submit(self.deliver,target)) for target in PLATFORMS[start:end]]
                    for target,future in pending:
                        try:
                            result=future.result();print(*result,flush=True)
                            if os.getenv('GITHUB_STEP_SUMMARY'):
                                with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as out:
                                    print('-',*result,'bytes',file=out)
                        except Exception as error:
                            failed.append(target);print('::error::',target,type(error).__name__,flush=True)
            if failed:
                raise RuntimeError('mirror not fully staged: '+','.join(failed))
            print('Staging complete. Public promotion is owned by the signed verifier.')
        finally:
            self.run(['python3','-c','import shutil,sys;shutil.rmtree(sys.argv[1])',self.folder])


if __name__=='__main__':
    start=time.monotonic()
    Mirror(Path(sys.argv[1])).reconcile()
    print('Distribution elapsed seconds:',round(time.monotonic()-start,1))
