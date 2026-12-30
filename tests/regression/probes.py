"""Run seeded properties or single-edit mutation checks in a disposable checkout."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from run import NPM, PACKAGE, ROOT, copy_worktree, write

PROPERTY_FILES = ['product-regression.test.mjs']


def events(work, files, pattern):
    reporter = (work / 'tests/regression/reporter.mjs').as_uri()
    output = work.parent / 'cases.jsonl'
    output.write_bytes(b'')
    proc = subprocess.run(['node', '--test', '--test-name-pattern=' + pattern,
                           '--test-reporter=' + reporter, '--test-reporter-destination=' + str(output),
                           *files], cwd=work, timeout=90, stderr=None if pattern == '^Property ' else subprocess.DEVNULL)
    rows = [json.loads(line) for line in output.read_text(encoding='utf8').splitlines()]
    return proc.returncode, rows


def verdict(case, code, rows):
    # A crash, skip, unrelated failure or empty selection never kills a mutant.
    if len(rows) != 1 or (rows[0]['file'], rows[0]['name']) != (case['test'], case['name']):
        return 'ERROR'
    row = rows[0]
    if code == 0 and row['status'] == 'PASS':
        return 'PASS'
    if code == 1 and row['status'] == 'FAIL' and row.get('assertion') is True:
        return 'ASSERTION'
    return 'ERROR'


def mutate(work, case, result):
    for field in ('file', 'test'):
        path = (work / case[field]).resolve()
        if not path.is_relative_to(work) or not path.is_file() or path.relative_to(work).as_posix() != case[field]:
            raise ValueError(f'Invalid {field} path')
    path = work / case['file']
    if (path.suffix not in ('.mjs', '.js', '.ts') or 'tests' in path.relative_to(work).parts
            or '.test.' in path.name or case['file'] == case['test']):
        raise ValueError('Expected a product source file')
    original = path.read_bytes()
    text = original.decode('utf8').replace('\r\n', '\n')
    if text.count(case['before']) != 1 or case['before'] == case['after']:
        raise ValueError('Mutation must change exactly one matching source fragment')

    def probe():
        return verdict(case, *events(work, [case['test']], '^' + re.escape(case['name']) + '$'))

    result['control'] = probe()
    if result['control'] != 'PASS':
        raise ValueError('Original test did not pass exactly once')
    try:
        path.write_text(text.replace(case['before'], case['after']), encoding='utf8', newline='\n')
        outcome = probe()
        result['status'] = {'ASSERTION': 'KILLED', 'PASS': 'SURVIVED', 'ERROR': 'ERROR'}[outcome]
    finally:
        path.write_bytes(original)


def run(work, report):
    copy_worktree(work)
    subprocess.run([NPM, 'ci', '--prefer-offline', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund'],
                   cwd=work / 'markdown', check=True, timeout=300)
    if report['mode'] == 'property':
        code, rows = events(work, PROPERTY_FILES, '^Property ')
        report['cases'] = rows
        if code or not rows or any(r['status'] != 'PASS' or not r['name'].startswith('Property ') for r in rows):
            raise ValueError('Property check failed or missing. Replay with the same TEST_SEED and npm run test:property')
        return
    cases = json.loads((work / 'tests/regression/mutations.json').read_text(encoding='utf8'))
    if not isinstance(cases, list) or not cases:
        raise ValueError('Expected a nonempty mutation list')
    seen = set()
    for case in cases:
        if (set(case) != {'id', 'file', 'before', 'after', 'test', 'name'} or
                not all(isinstance(v, str) and (k == 'after' or v) for k, v in case.items()) or case['id'] in seen):
            raise ValueError('Malformed mutation or duplicate id')
        seen.add(case['id'])
        result = {k: case[k] for k in ('id', 'file', 'test', 'name')}
        report['cases'].append(result)
        try:
            mutate(work, case, result)
        except (ValueError, subprocess.SubprocessError, OSError) as error:
            result.update(status='ERROR', error=str(error))
        print(case['id'], result['status'], result.get('error', ''))
    if any(r['status'] != 'KILLED' for r in report['cases']):
        raise ValueError('Not all mutants were killed by their expected assertion')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['property', 'mutation'])
    mode = parser.parse_args().mode
    seed = os.environ.get('TEST_SEED')
    report = dict(package=PACKAGE, mode=mode, seed=seed, status='FAIL', cases=[])
    try:
        if seed is not None and (not re.fullmatch('0|[1-9][0-9]{0,9}', seed) or int(seed) >= 2**32):
            raise ValueError('TEST_SEED must be a decimal uint32')
        with tempfile.TemporaryDirectory(prefix='plugin-probes-') as folder:
            run(Path(folder).resolve() / 'source', report)
        report['status'] = 'PASS'
    except Exception as error:
        report['error'] = str(error)
        print('FAIL:', error)
    write(ROOT / '.regression' / f'{mode}.json', report)
    print(PACKAGE, mode, report['status'], len(report['cases']), 'seed', seed if seed is not None else 'default')
    return int(report['status'] != 'PASS')


if __name__ == '__main__':
    raise SystemExit(main())
