"""Private mirror transport only. The immutable signed .tar.gz is the only output.

Patch the raw tar stream, not the executable and not gzip's unstable bitstream.
No tar extraction. The caller gets a failure on incompatible gzip/zstd and can
then send a full archive. Never install, execute or publish an unverified file.
"""
import argparse
import gzip
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import zlib

LIMIT = 256 * 1024 * 1024
MAGIC = b'BOTA1'


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as src:
        for block in iter(lambda: src.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def copy_bounded(src, dst):
    written = 0
    while block := src.read(1024 * 1024):
        written += len(block)
        if written > LIMIT:
            raise ValueError('oversize')
        dst.write(block)
    if not written:
        raise ValueError('empty')


def unpack(archive, raw):
    with gzip.open(archive, 'rb') as src, raw.open('xb') as dst:
        copy_bounded(src, dst)


def encode(raw, path, header, gnu):
    if gnu:
        with path.open('wb') as dst:
            subprocess.run(['gzip', '-n', '-6', '-c', str(raw)], stdout=dst, timeout=120, check=True)
    else:
        compressor = zlib.compressobj(6, zlib.DEFLATED, -15)
        with raw.open('rb') as src, path.open('wb') as dst:
            dst.write(header[:10])
            while block := src.read(1024 * 1024):
                dst.write(compressor.compress(block))
            dst.write(compressor.flush())
            dst.write(header[10:])
    with path.open('r+b') as dst:
        dst.write(header[:10])


def run(action, base, source, output, expected, base_digest):
    if base.is_symlink() or not base.is_file() or digest(base) != base_digest:
        raise ValueError('invalid base')
    if source.is_symlink() or not source.is_file() or not 0 < source.stat().st_size <= LIMIT:
        raise ValueError('invalid input')
    if output.is_symlink() or output.resolve() in (base.resolve(), source.resolve()):
        raise ValueError('invalid target')
    with tempfile.TemporaryDirectory(dir=output.parent, prefix='.delta-') as name:
        work = Path(name)
        old, new, result = work/'base', work/'target', work/'result'
        unpack(base, old)
        reference = '--patch-from=' + str(old)
        if action == 'make':
            if digest(source) != expected:
                raise ValueError('invalid target digest')
            unpack(source, new)
            with source.open('rb') as src, result.open('xb') as out:
                head = src.read(10)
                if head[:4] != b'\x1f\x8b\x08\x00':
                    raise ValueError('unsupported gzip flags')
                src.seek(-8, 2)
                out.write(MAGIC + head + src.read(8))
                out.flush()  # zstd inherits this descriptor and writes at its current offset
                subprocess.run(['zstd', '-q', '-9', '--long=28', reference, '-c', str(new)], stdout=out, timeout=150, check=True)
            if result.stat().st_size * 4 >= source.stat().st_size * 3:
                raise ValueError('use full package')
        else:
            with source.open('rb', buffering=0) as src, new.open('xb') as out:
                if src.read(len(MAGIC)) != MAGIC:
                    raise ValueError('patch format')
                header = src.read(18)
                if len(header) != 18 or header[:4] != b'\x1f\x8b\x08\x00':
                    raise ValueError('patch header')
                # A pipe on stdout bounds the actual bytes written, not only zstd's window.
                with subprocess.Popen(['zstd', '-q', '-d', '-M256MB', reference, '-c'], stdin=src, stdout=subprocess.PIPE) as proc:
                    try:
                        copy_bounded(proc.stdout, out)
                        if proc.wait(timeout=120):
                            raise ValueError('patch decoder')
                    finally:
                        if proc.poll() is None:
                            proc.kill()
            for gnu in (header[4:8] == bytes(4), header[4:8] != bytes(4)):
                encode(new, result, header, gnu)
                if digest(result) == expected:
                    break
            else:
                raise ValueError('reconstructed bytes differ')
        os.replace(result, output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['make', 'apply'])
    for arg in ('base', 'source', 'output'):
        parser.add_argument(arg, type=Path)
    parser.add_argument('expected')
    parser.add_argument('base_digest')
    run(**vars(parser.parse_args()))
