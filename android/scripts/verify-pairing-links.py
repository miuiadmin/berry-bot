#!/usr/bin/env python3
"""Black-box check of the installed APK on a fresh English Android emulator.

ANDROID_SERIAL must explicitly select an unpaired test instance. Does not install,
clear, grant permissions, confirm pairing, or require credentials or a live Hub.
"""
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET

PACKAGE = 'com.berry.bot'
SERIAL = os.environ['ANDROID_SERIAL']
ORIGIN = 'https://pairing-check.invalid'


def shell(*args):
    return subprocess.check_output(['adb', '-s', SERIAL, 'shell', *args], timeout=20, text=True).strip()


def link(scheme, number):
    url = f'{scheme}://bind?hub=https%3A%2F%2Fpairing-check.invalid&code=fixture-{number}'
    shell('am', 'start', '-W', '-f', '0x20000000', '-a', 'android.intent.action.VIEW', '-d', f"'{url}'", PACKAGE)


def screen(required, absent=()):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        path = f'/data/local/tmp/berry-pairing-{os.getpid()}.xml'
        try:
            shell('uiautomator', 'dump', path)
            raw = shell('cat', path)
        finally:
            shell('rm', '-f', path)
        if '</hierarchy>' not in raw:
            continue
        nodes = ET.fromstring(raw.split('</hierarchy>')[0] + '</hierarchy>')
        visible = {n.get('text'): n for n in nodes.iter('node') if n.get('package') == PACKAGE}
        if all(s in visible for s in required) and not any(s in visible for s in absent):
            return visible
    raise RuntimeError(f'Expected {required}, without {absent}')


def cancel():
    nodes = screen([ORIGIN, 'Pair now', 'Cancel'])
    a, b, c, d = map(int, re.findall(r'\d+', nodes['Cancel'].get('bounds')))
    shell('input', 'tap', str((a + c) // 2), str((b + d) // 2))
    screen(['Enter manually'], [ORIGIN, 'Pair now'])


if __name__ == '__main__':
    if not SERIAL or shell('getprop', 'ro.kernel.qemu') != '1':
        raise SystemExit('Select a disposable emulator with ANDROID_SERIAL')
    if shell('pidof com.berry.bot || true'):
        raise SystemExit('Start with a stopped app on an unpaired test emulator')
    link('berrybot', 1)
    cancel()
    link('berrycompanion', 2)
    cancel()
    link('berrybot', 3)
    screen([ORIGIN, 'Pair now'])
    error = 'That pairing link is invalid, incomplete, or does not use HTTPS.'
    shell('am', 'start', '-W', '-f', '0x20000000', '-a', 'android.intent.action.VIEW', '-d',
          "'berrycompanion://bind?hub=https%3A%2F%2Freplacement.invalid'", PACKAGE)
    screen([error, 'Enter manually'], [ORIGIN, 'Pair now', 'Cancel'])
    link('berrybot', 4)
    screen([ORIGIN, 'Pair now'], [error])
    cancel()
    print('PASS: cold bind, warm legacy bind, warm bind, invalid replacement, recovery, cancellation')
