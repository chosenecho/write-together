"""Isolated DSH Web host on this machine: fresh profile, packed plugins, loopback-only network."""
import base64
import errno
import hashlib
import json
import os
import platform
import re
import socket
import subprocess
import tarfile
import time
from pathlib import Path

import runtime

KIT = Path(__file__).resolve().parent
ROOT = KIT.parents[1]
KEEP_ENV = {'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
            'SYSTEMDRIVE', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'LANG'}
TOKEN = re.compile(r'http://127\.0\.0\.1:(\d+)/\?token=([\w-]+)')


def free_port(first):
    for port in range(first, first + 200):
        with socket.socket() as s:
            try:
                s.bind(('127.0.0.1', port))
            except OSError as error:
                if error.errno not in (errno.EADDRINUSE, errno.EACCES, getattr(errno, 'WSAEACCES', errno.EACCES)):
                    raise
                continue
            return s.getsockname()[1]
    raise RuntimeError('no free port')


def pack(dest, env, cfg):
    """Install the plugin the way a package install would see it: npm pack, then extract."""
    out = dest.parent / '.packs'
    out.mkdir(exist_ok=True)
    done = subprocess.run([str(runtime.npm_bin(cfg)), 'pack', '--json', '--ignore-scripts', '--pack-destination', str(out)],
                          cwd=ROOT, capture_output=True, text=True, env=env, encoding='utf8', check=True)
    result = json.loads(done.stdout)
    info = result[0] if isinstance(result, list) else result[dest.name]
    archive = out / info['filename']
    digest = base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode('ascii')
    if info['integrity'] != 'sha512-' + digest:
        raise ValueError(f'package integrity mismatch: {archive.name}')
    with tarfile.open(archive) as t:
        for member in t.getmembers():
            member.name = member.name.split('/', 1)[1] if '/' in member.name else ''
        t.extractall(dest, members=[m for m in t.getmembers() if m.name], filter='data')
        for member in t.getmembers():
            if member.isfile() and t.extractfile(member).read() != (dest / member.name).read_bytes():
                raise ValueError(f'installed file differs from package: {member.name}')
    return info


def link_dir(link, target):
    if platform.system() == 'Windows':
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


class Host:
    def __init__(self, run_dir, model_url, cfg):
        self.dir = run_dir
        self.model_url = model_url
        self.cfg = cfg
        self.modules = runtime.dsh_dir(cfg) / 'node_modules' / '@deepseek-ai'
        self.home = self.dir / 'home'
        self.tmp = self.dir / 'tmp'
        # DSH Web creates and opens this folder as its default workspace.
        self.work = self.home / 'Documents' / 'deepseek-harness' / 'default-workspace'
        self.profile = self.home / '.dsh' / 'profiles' / 'web'
        self.log = self.dir / 'web.log'
        self.proc = None
        self.url = None

    def environment(self):
        env = {k: v for k, v in os.environ.items() if k.upper() in KEEP_ENV}
        home, tmp = str(self.home), str(self.tmp)
        env.update(HOME=home, USERPROFILE=home, APPDATA=home, LOCALAPPDATA=home, TEMP=tmp, TMP=tmp,
                   DSH_HOME=str(self.home / '.dsh'), TT_MODEL_KEY='tt-local', DSH_TELEMETRY_MODE='DISABLED',
                   # The isolated scripted host verifies DSH's real shell path without
                   # letting Windows ACL constraints mask the plugin scenario.
                   DSH_PERMISSION_MODE='danger-full-access',
                   NO_PROXY='*', PYTHONDONTWRITEBYTECODE='1')
        return runtime.node_env(self.cfg, env)

    def prepare(self):
        modules = self.profile / 'node_modules'
        modules.mkdir(parents=True)
        self.work.mkdir(parents=True)
        self.tmp.mkdir(parents=True)
        versions = {p: json.loads((self.modules / p / 'package.json').read_text(encoding='utf8'))['version']
                    for p in ('dsh', 'dsh-tools', 'dsh-web-app')}
        if set(versions.values()) != {self.cfg['runtime']['dsh']}:
            raise ValueError(f'DSH versions differ: {versions}')
        link_dir(modules / '@deepseek-ai', self.modules)
        link_dir(modules / 'zod', self.modules.parent / 'zod')
        info = pack(modules / 'dsh-writing-together', self.environment(), self.cfg)
        if info['version'] != json.loads((ROOT / 'package.json').read_text('utf8'))['version']:
            raise ValueError('packed writing version mismatch')
        self.builds = {'installation': 'isolated manual profile', 'dsh': versions['dsh'], 'writing': info['version'], 'integrity': info['integrity']}
        bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-writing-together']
        deps = {'dsh-writing-together': info['version']}
        (self.profile / 'package.json').write_text(json.dumps(
            {'name': 'tt-profile', 'private': True, 'dsh': {'profile': {'bundles': bundles}}, 'dependencies': deps},
            indent=2), encoding='utf8')
        preset = self.cfg.get('preset', 'ptc')
        if preset not in ('ptc', 'standard'):
            raise ValueError(f'unknown test preset: {preset}')
        self.builds['preset'] = preset
        # Leave the default unmodified so a change upstream breaks the PTC check.
        legacy = '''- id: agent-preset-registry
  config:
    default: standard
    legacyEnabled: true
''' if preset == 'standard' else ''
        (self.profile / 'cordis.patch.yml').write_text(legacy + f'''- id: agent-default-model
  config:
    provider: tt
    model: tt-model
- id: llm-pi-ai
  config:
    providers:
      tt:
        apiKeyEnv: TT_MODEL_KEY
        api: openai-completions
        baseURL: {self.model_url}
        models:
          - id: tt-model
            contextWindow: 262144
            maxTokens: 131072
            input: [text, image]
- id: working-directory-context
  disabled: true
- id: session-title-llm
  disabled: true
- id: llm-retry
  disabled: true
''', encoding='utf8')

    def start(self):
        # A restart must keep its browser origin (localStorage and sessionStorage).
        if not hasattr(self, 'port'):
            self.port = free_port(int(os.environ.get('TT_HOST_FIRST_PORT', '28360')))
        port = self.port
        env = self.environment()
        command = [str(runtime.node_bin(self.cfg)), '--require', str(KIT / 'loopback.cjs'),
                   str(self.modules / 'dsh/lib/bin.js'),
                   '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', str(port)]
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if platform.system() == 'Windows' else 0
        self.log_handle = self.log.open('w', encoding='utf8')
        self.proc = subprocess.Popen(command, cwd=self.work, env=env, stdout=self.log_handle,
                                     stderr=subprocess.STDOUT, creationflags=flags)
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            found = TOKEN.search(self.log.read_text(encoding='utf8', errors='replace'))
            if found and found.group(1) == str(port):
                self.url = found.group(0)
                return self.url
            if self.proc.poll() is not None:
                break
            time.sleep(0.5)
        self.stop()
        tail = self.log.read_text(encoding='utf8', errors='replace')[-3000:]
        raise RuntimeError('DSH Web did not start\n' + TOKEN.sub('<url>', tail))

    def stop(self):
        if self.proc and self.proc.poll() is None:
            if platform.system() == 'Windows':
                subprocess.run(['taskkill', '/T', '/F', '/PID', str(self.proc.pid)], capture_output=True)
            else:
                self.proc.terminate()
            self.proc.wait(timeout=20)
        if getattr(self, 'log_handle', None):
            self.log_handle.close()
            self.log_handle = None
