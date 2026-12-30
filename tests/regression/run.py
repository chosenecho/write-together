"""Standalone L0–L2 runner. Only the report and an explicit update touch the checkout."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

from compare import blockers, compare, manifest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BASELINE = HERE / "baseline.json"
REPORT = ROOT / ".regression/report.json"
NPM = "npm.cmd" if os.name == "nt" else "npm"
PYTHON = sys.executable
PACKAGE = "dsh-writing-together"


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf8", newline="\n")
    tmp.replace(path)


def copy_worktree(target):
    names = subprocess.check_output(
        ["git", "ls-files", "-co", "--exclude-standard", "-z"], cwd=ROOT)
    for name in names.split(b"\0"):
        if not name:
            continue
        rel = Path(os.fsdecode(name))
        source = ROOT / rel
        if source.is_symlink():
            raise ValueError(f"Refusing symlink in test inputs: {rel}")
        if source.is_file():
            dest = target / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)


def pack_record(output, pkg):
    """npm 11 emits an array, npm 12 keys each record by package name."""
    data = json.loads(output)
    name = pkg['name']
    if isinstance(data, list) and len(data) == 1:
        record = data[0]
    elif isinstance(data, dict) and list(data) == [name]:
        record = data[name]
    else:
        raise ValueError(f'npm pack must return exactly one record for {name}')
    if not isinstance(record, dict) or any(record.get(k) != pkg[k] for k in ('name', 'version')):
        raise ValueError('npm pack identity differs from the candidate')
    if record.get('filename') != f"{name}-{pkg['version']}.tgz" or not record.get('integrity'):
        raise ValueError('Unexpected npm pack filename or missing integrity')
    return record


def run(temp, report, args):
    from checks import artifacts, verify_package

    work = temp / "source"
    copy_worktree(work)
    kit = work / "tests/regression"
    pkg = json.loads((work / "package.json").read_text(encoding="utf8"))
    if pkg["name"] != PACKAGE:
        raise ValueError("Unexpected plugin identity")
    report.update(version=pkg["version"], node=subprocess.check_output(["node", "-v"], text=True).strip(),
                  python=sys.version.split()[0], platform=sys.platform)
    env = dict(os.environ, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1",
               npm_config_audit="false", npm_config_fund="false")

    def step(label, *command, cwd=work, capture=False, required=True):
        print(f"\n> {label}", flush=True)
        result = subprocess.run(command, cwd=cwd, env=env, timeout=300,
                                stdout=subprocess.PIPE if capture else None)
        report["steps"][label] = result.returncode
        if required and result.returncode:
            raise RuntimeError(f"{label} exited {result.returncode}")
        return result.stdout

    step("L0 package", NPM, "run", "check")
    step("Baseline negative controls", PYTHON, "-B", kit / "test_compare.py")
    original = artifacts(work)
    if not original:
        raise ValueError("Build outputs missing")
    step("Rebuild", NPM, "run", "build:editor")
    rebuilt = artifacts(work)
    changed = sorted(k for k in set(original) | set(rebuilt) if original.get(k) != rebuilt.get(k))
    report["build"] = dict(files=len(original), changed=changed)
    if changed:
        raise ValueError(f"Stale or missing build outputs: {changed[:10]}")
    # Use the same file selection as npm test. No text matching of TAP or console output.
    pattern = pkg["scripts"]["test"].split("node --test ")[-1].split()
    if pattern != ['*.test.mjs']:
        raise ValueError("Review npm test file selection before changing the baseline")
    events = temp / "events.jsonl"
    step("L1/L2 Node", "node", "--test", "--test-reporter=" + (kit / "reporter.mjs").as_uri(),
         "--test-reporter-destination=" + str(events), *pattern, required=False)
    cases = [json.loads(line) for line in events.read_text(encoding="utf8").splitlines()]
    if not cases:
        raise ValueError("No Node tests executed")
    controls = temp / "controls.json"
    step("Python runner controls", PYTHON, "-B", kit / "python_cases.py", controls, required=False)
    cases += json.loads(controls.read_text(encoding="utf8"))
    report["cases"] = sorted(cases, key=lambda c: (c["file"], c["name"]))
    candidate = manifest(work, PACKAGE, cases)
    expected = json.loads(BASELINE.read_text(encoding="utf8"))
    delta = report["delta"] = compare(expected, candidate, cases)
    for field, items in delta.items():
        if items:
            print(f"{field}: {len(items)}", *items[:12], sep="\n  ")
    for c in cases:
        if c["status"] != "PASS":
            print(c["status"], c["file"], c["name"], c["reason"])
    if any(report["steps"].values()):
        raise RuntimeError("Failed test process, see report")

    packed = pack_record(step("L2 npm pack", NPM, "pack", "--ignore-scripts", "--json",
                              "--pack-destination", temp, capture=True), pkg)
    report["packageIntegrity"] = packed["integrity"]
    tarball = temp / packed["filename"]
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode()
    if integrity != packed["integrity"]:
        raise ValueError("npm pack integrity mismatch")
    with tarfile.open(tarball) as archive:
        archive.extractall(temp / "staging", filter="data")
    installed = temp / "staging/package"
    if json.loads((installed / "package.json").read_text(encoding="utf8")) != pkg:
        raise ValueError("Packaged manifest differs from the candidate")
    expected_files = {"package.json", *pkg["files"]}
    actual_files = {p.relative_to(installed).as_posix() for p in installed.rglob("*") if p.is_file()}
    if actual_files != expected_files:
        raise ValueError(f"Unexpected or missing package files: {sorted(actual_files ^ expected_files)}")
    report["packageFiles"] = sorted(actual_files)
    verify_package(work, installed)
    report["steps"]["L2 package contents and locales"] = 0
    step("L2 client registration", "node", kit / "client.mjs", cwd=installed)
    step("L2 server registration", "node", kit / "server.mjs", cwd=installed)
    blocked = blockers(delta, args.update, args.allow_removal)
    if blocked:
        raise ValueError("Baseline review required: " + ", ".join(blocked))
    if args.update:
        write(BASELINE, candidate)
        report["updated"] = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--update", action="store_true", help="accept reviewed tests after a successful run")
    parser.add_argument("--allow-removal", action="store_true", help="also accept reviewed removals or renames")
    args = parser.parse_args()
    if args.allow_removal and not args.update:
        parser.error("--allow-removal requires --update")
    if args.update and (os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS")):
        parser.error("CI cannot update baselines")
    result = dict(package=PACKAGE, steps={}, status="FAIL", cases=[])
    try:
        with tempfile.TemporaryDirectory(prefix="plugin-check-") as folder:
            run(Path(folder), result, args)
        result["status"] = "PASS"
    except Exception as exc:
        result["error"] = str(exc)
        print(f"FAIL: {exc}", file=sys.stderr)
    finally:
        write(REPORT, result)
        passed = sum(c["status"] == "PASS" for c in result["cases"])
        skipped = sum(c["status"] == "SKIP" for c in result["cases"])
        summary = f"{PACKAGE} L0–L2 {result['status']} | passed {passed} | skipped {skipped}"
        print(summary, "\n", REPORT)
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as out:
                print("###", summary, file=out)
                for key, items in result.get("delta", {}).items():
                    print(f"- {key}: {len(items)}", file=out)
    return int(result["status"] != "PASS")


if __name__ == "__main__":
    sys.exit(main())
