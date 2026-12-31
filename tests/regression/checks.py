"""Build and package invariants independent of a running DSH instance."""
import hashlib
import json
from pathlib import Path
import re

import yaml


def catalog(value, path=""):
    if isinstance(value, dict):
        return {key: item for k, v in value.items()
                for key, item in catalog(v, f"{path}.{k}").items()}
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Missing translation at {path}")
    return {path: sorted(re.findall(r"\{[\w.]+\}", value))}


def verify_package(source, installed):
    pkg = json.loads((installed / "package.json").read_text(encoding="utf8"))
    exports = pkg["exports"]
    patch = pkg["dsh"]["bundle"]["patch"]
    registrations = [(entry['name'], entry['id']) for group in yaml.safe_load((installed / patch).read_bytes())
                     for entry in group.get('insert', [])]
    if registrations != [('dsh-writing-together', 'ka-writing')]:
        raise ValueError(f"Incorrect host registrations: {registrations}")
    bundle = (installed / 'bundle.js').read_text(encoding='utf8')
    if '"ka-writing"' not in bundle or 'settings/document-updated' not in bundle or 'plugins.bundle.config' not in bundle:
        raise ValueError('Client settings registration missing from the bundle')
    if 'settings.section' in bundle:
        raise ValueError('Writing settings must stay on the plugin page')
    for target in [*exports.values(), patch, pkg["icon"], *pkg["files"]]:
        path = installed / target
        if not path.resolve().is_relative_to(installed.resolve()) or not path.exists():
            raise ValueError(f"Missing or invalid packaged target: {target}")
        original = source / target
        for f in ([original] if original.is_file() else original.rglob("*")):
            if f.is_file():
                relative = f.relative_to(source)
                if (installed / relative).read_bytes() != f.read_bytes():
                    raise ValueError(f"Modified packaged file: {relative}")
    for path in installed.rglob("*"):
        rel = path.relative_to(installed)
        if rel.parts[0] in ("tests", "testkit", ".github", ".regression") or (
                rel.parts[0] != "node_modules" and path.name.endswith(".test.mjs")):
            raise ValueError(f"Test files leaked into package: {rel}")
    en = catalog(json.loads((installed / "locale/en.json").read_text(encoding="utf8")))
    for lang in ("zh", "en", "ja", "es", "fr", "de", "ru", "pt"):
        path = f"./locale/{lang}.json"
        current = catalog(json.loads((installed / path).read_text(encoding="utf8")))
        if pkg["exports"].get(path) != path or current != en or not {".meta.title", ".meta.description"} <= current.keys():
            raise ValueError(f"Invalid locale export, keys or placeholders: {lang}")
    licenses = (installed / "bundle.js").read_text(encoding="utf8").split("\n*/", 1)[0]
    if "\nzod\nMIT License" not in licenses:
        raise ValueError("Missing zod notice in editor bundle")


def artifacts(root):
    result = {}
    for rel in ['bundle.js']:
        path = root / rel
        for file in ([path] if path.is_file() else path.rglob("*")):
            if file.is_file():
                result[file.relative_to(root).as_posix()] = hashlib.sha256(file.read_bytes()).hexdigest()
    return result
