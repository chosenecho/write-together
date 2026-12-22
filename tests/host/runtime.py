"""Pinned Node and DSH runtime kept in this repository's test cache."""
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tarfile
import urllib.request
import zipfile
from pathlib import Path

DSH_PACKAGES = ['@deepseek-ai/dsh', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-tools']


def _node_dist(version):
    system = platform.system()
    if system == 'Windows':
        return f'node-v{version}-win-x64', '.zip'
    arch = 'arm64' if platform.machine().lower() in ('arm64', 'aarch64') else 'x64'
    return f'node-v{version}-{"darwin" if system == "Darwin" else "linux"}-{arch}', '.tar.xz'


def node_dir(cfg):
    name, _ = _node_dist(cfg['runtime']['node'])
    return Path(cfg['runtime']['cache']) / name


def node_bin(cfg):
    folder = node_dir(cfg)
    return folder / 'node.exe' if platform.system() == 'Windows' else folder / 'bin' / 'node'


def npm_bin(cfg):
    folder = node_dir(cfg)
    return folder / 'npm.cmd' if platform.system() == 'Windows' else folder / 'bin' / 'npm'


def dsh_dir(cfg):
    return Path(cfg['runtime']['cache']) / f'dsh-{cfg["runtime"]["dsh"]}'


def _ensure_node(cfg):
    if node_bin(cfg).exists():
        return
    version = cfg['runtime']['node']
    name, ext = _node_dist(version)
    cache = Path(cfg['runtime']['cache'])
    cache.mkdir(parents=True, exist_ok=True)
    base = f'https://nodejs.org/dist/v{version}/'
    archive = cache / (name + ext)
    print('downloading', base + name + ext, flush=True)
    urllib.request.urlretrieve(base + name + ext, archive)
    sums = urllib.request.urlopen(base + 'SHASUMS256.txt').read().decode()
    expected = next(line.split()[0] for line in sums.splitlines() if line.endswith(' ' + name + ext))
    if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        archive.unlink()
        raise SystemExit('Node archive checksum mismatch')
    if ext == '.zip':
        with zipfile.ZipFile(archive) as z:
            z.extractall(cache)
    else:
        with tarfile.open(archive) as t:
            t.extractall(cache, filter='tar')
    archive.unlink()


def _ensure_dsh(cfg):
    target = dsh_dir(cfg) / 'node_modules' / '@deepseek-ai' / 'dsh' / 'lib' / 'bin.js'
    if target.exists():
        return
    folder = dsh_dir(cfg)
    staging = folder.with_name(folder.name + '.partial')
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    (staging / 'package.json').write_text(json.dumps({'name': 'write-test-runtime', 'private': True}), encoding='utf8')
    version = cfg['runtime']['dsh']
    print('installing DSH', version, flush=True)
    subprocess.run([str(npm_bin(cfg)), 'install', '--no-audit', '--no-fund', '--ignore-scripts',
                    *[f'{p}@{version}' for p in DSH_PACKAGES]],
                   cwd=staging, check=True, env=node_env(cfg))
    staging.rename(folder)


def node_env(cfg, base=None):
    env = dict(os.environ if base is None else base)
    env['PATH'] = str(node_bin(cfg).parent) + os.pathsep + env.get('PATH', '')
    return env


def ensure(cfg):
    _ensure_node(cfg)
    actual = subprocess.check_output([str(node_bin(cfg)), '--version'], text=True, timeout=15).strip()
    if actual != 'v' + cfg['runtime']['node']:
        raise ValueError(f'unexpected Node version: {actual}')
    _ensure_dsh(cfg)
    for package in DSH_PACKAGES:
        path = dsh_dir(cfg) / 'node_modules' / package / 'package.json'
        if json.loads(path.read_text('utf8'))['version'] != cfg['runtime']['dsh']:
            raise ValueError(f'unexpected cached DSH version: {path}')
