import os
import tomllib
from pathlib import Path

KIT = Path(__file__).resolve().parent
ROOT = KIT.parents[1]


def load():
    cfg = tomllib.loads((KIT / 'env.toml').read_text(encoding='utf8'))
    for section, values in cfg.items():
        for key, value in values.items():
            override = os.environ.get(f'TT_{section}_{key}'.upper().replace('-', '_'))
            if override is not None:
                values[key] = type(value)(override)
    if not cfg['runtime']['cache']:
        base = os.environ.get('LOCALAPPDATA') or Path.home() / '.cache'
        cfg['runtime']['cache'] = str(Path(base) / 'write-together-testkit')
    return cfg
