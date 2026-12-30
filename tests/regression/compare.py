"""Compare case identities and the tests that define their assertions."""
from collections import Counter
from hashlib import sha256
import sys


def identity(case):
    return (case["file"], case["name"])


def permitted_skip(case, platform):
    return False


def digest(path):
    return sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def manifest(root, package, cases):
    grouped = {}
    for file, name in sorted(map(identity, cases)):
        grouped.setdefault(file, []).append(name)
    paths = {root / file for file in grouped}
    paths.add(root / "tests/regression/mutations.json")
    paths.update((root / "tests/product").rglob("*"))
    paths.update((root / "tests").glob("*.mjs"))
    paths.update((root / "tests/helpers").rglob("*.mjs"))
    paths.update((root / "tests/regression").glob("*.py"))
    paths.update((root / "tests/regression").glob("*.mjs"))
    return {
        "schema": 1,
        "package": package,
        "cases": grouped,
        "testSources": {p.relative_to(root).as_posix(): digest(p)
                        for p in sorted(paths) if p.is_file()},
    }


def compare(expected, current, cases, platform=sys.platform):
    if expected["schema"] != 1 or expected["package"] != current["package"]:
        raise ValueError("Wrong package or unsupported baseline version")

    def keys(record):
        items = [(file, name) for file, names in record["cases"].items() for name in names]
        if not items or len(items) != len(set(items)):
            raise ValueError("Empty or duplicate baseline entries")
        return set(items)

    counts = Counter(map(identity, cases))
    before, after = keys(expected), set(counts)
    old, new = expected["testSources"], current["testSources"]
    return {
        "added": sorted(after - before),
        "removed": sorted(before - after),
        "changedSources": sorted(p for p in set(old) | set(new) if old.get(p) != new.get(p)),
        "duplicates": sorted(k for k, n in counts.items() if n > 1),
        "failures": sorted(identity(c) for c in cases if c["status"] not in ("PASS", "SKIP")),
        "unexpectedSkips": sorted(identity(c) for c in cases
                                  if c["status"] == "SKIP" and not permitted_skip(c, platform)),
    }


def blockers(delta, update=False, allow_removal=False):
    allowed = set()
    if update:
        allowed.update(("added", "changedSources"))
        if allow_removal:
            allowed.add("removed")
    return [field for field, items in delta.items() if items and field not in allowed]
