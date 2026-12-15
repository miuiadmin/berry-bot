import gzip
import hashlib
import importlib.util
from pathlib import Path
import random
import tempfile
import unittest
from unittest.mock import patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name+'.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


delta = load('ota-delta')
distribute = load('ota-distribute')


class TestDelta(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.base, self.new, self.out, self.diff = [self.dir/n for n in ('base','new','result','patch')]
        raw = random.Random(17).randbytes(2*1024*1024)
        self.base.write_bytes(gzip.compress(raw, compresslevel=6,mtime=17))
        self.new.write_bytes(gzip.compress(raw[:23000]+b'updated build'+raw[23012:],compresslevel=6,mtime=42))
        self.pins = (delta.digest(self.new),delta.digest(self.base))
        delta.run('make',self.base,self.new,self.diff,*self.pins)

    def test_exact(self):
        self.assertLess(self.diff.stat().st_size,self.new.stat().st_size//10)
        delta.run('apply',self.base,self.diff,self.out,*self.pins)
        self.assertEqual(self.new.read_bytes(),self.out.read_bytes())

    def test_corruption_preserves_prior_copy(self):
        self.out.write_bytes(b'prior')
        for target,base in [('0'*64,self.pins[1]),(self.pins[0],'0'*64)]:
            with self.assertRaises(ValueError):
                delta.run('apply',self.base,self.diff,self.out,target,base)
            self.assertEqual(self.out.read_bytes(),b'prior')
        self.diff.write_bytes(b'truncated')
        with self.assertRaises(ValueError):
            delta.run('apply',self.base,self.diff,self.out,*self.pins)
        self.assertEqual(self.out.read_bytes(),b'prior')
        self.assertFalse(list(self.dir.glob('.delta-*')))

    def test_no_delta_for_unrelated_content(self):
        self.new.write_bytes(gzip.compress(random.Random(11).randbytes(1024*1024)))
        with self.assertRaisesRegex(ValueError,'full package'):
            delta.run('make',self.base,self.new,self.diff,delta.digest(self.new),self.pins[1])

    def test_skip_or_fallback(self):
        with patch.dict('os.environ',BERRY_OTA_MIRROR_HOST='test.local'):
            target=distribute.Mirror(self.dir)
        target.version='0.2.7';target.incoming='/private'
        target.signed={'assets':{'berry-bot-darwin-arm64-0.2.7.tar.gz':{'sha256':self.pins[0]}}}
        target.base={'version':'0.2.6','assets':{'berry-bot-darwin-arm64-0.2.6.tar.gz':{'sha256':self.pins[1]}}}
        with patch.object(target,'present',return_value=True),patch.object(distribute,'download') as fetch:
            self.assertEqual(target.deliver('darwin-arm64')[2],0)
            fetch.assert_not_called()
        with patch.object(target,'present',side_effect=[False,False,True]),patch.object(distribute,'download',side_effect=[self.new,ValueError()]),patch.object(target,'transfer') as send:
            self.assertEqual(target.deliver('darwin-arm64')[1],'full')
            self.assertEqual(send.call_count,1)


if __name__=='__main__':
    unittest.main()
