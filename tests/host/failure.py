"""W10 on a packaged DSH Web host with two scripted user messages."""
import argparse
import json
import tempfile
from pathlib import Path

import config
import runtime
from model import program_call
from run import Session, StepFailed

ORIGINAL = 'story.md'
DRAFT = 'synthetic new manuscript'


def create(path):
    return {'tool': 'writing_editor', 'args': {'action': 'create', 'path': path, 'text': DRAFT, 'separate': True}}


def scenario(ptc):
    first, later = create(ORIGINAL), create('later.md')
    if ptc:
        # Catch each attempt separately so even a thrown error leaves a receipt.
        code = ['const results = []']
        for label, step in [('collision', first), ('independent', create('other.md')),
                            ('native', {'tool': 'write', 'args': {'file_path': 'native.md', 'content': DRAFT}})]:
            invoke = f'tools.{step["tool"]}({json.dumps(step["args"])})'
            code.append(f'try {{ results.push(["{label}", true, await {invoke}]) }} '
                        f'catch (e) {{ results.push(["{label}", false, String(e)]) }}')
        code.append('inspect(JSON.stringify(results))')
        first = {'tool': 'run_code', 'args': {'description': 'Check collision and independent files', 'code': '\n'.join(code)}}
        later = {'tool': 'run_code', 'args': program_call(later['tool'], later['args'])}
        expected = [{'name': 'run_code'}, {'name': 'run_code'}]
    else:
        expected = [{'name': 'writing_editor', 'error_contains': ['文件已存在']},
                    {'name': 'writing_editor'}]
    saved = {path: {'equals': DRAFT} for path in (['other.md', 'native.md', 'later.md'] if ptc else ['later.md'])}
    return {'id': 'w10-failure', 'title': '失败不影响其他文件', 'covers': ['W10'], 'steps': [
        {'say': '同名创建失败后本轮继续处理独立文件', 'script': [first, later],
         'expect': {'tools': expected, 'unchanged': [ORIGINAL], 'files': {**saved, 'next.md': {'exists': False}}}},
        {'say': '下一轮新建文稿', 'script': [create('next.md')],
         'expect': {'tools': [{'name': 'writing_editor'}], 'unchanged': [ORIGINAL],
                    'files': {**saved, 'next.md': {'equals': DRAFT}}}},
    ]}


def check_collision(text):
    value = json.loads(text)
    if value.get('success') is not False or value.get('saved') is not False or '文件已存在' not in value.get('error', ''):
        raise StepFailed('expected an unsaved name collision')


class FailureSession(Session):
    def _open(self, page, host):
        (host.work / ORIGINAL).write_bytes(b'synthetic original\r\n')
        super()._open(page, host)

    def _check(self, page, host, record, want, before):
        super()._check(page, host, record, want, before)
        calls = record['tool_calls']
        text = calls[0]['result']
        if record['index'] == 2:
            saved = json.loads(text)
            if saved.get('success') is not True or saved.get('saved') is not True or saved.get('path') != 'next.md':
                raise StepFailed('new manuscript not confirmed on the next turn')
        elif self.cfg['preset'] == 'standard':
            check_collision(text)
            if not json.loads(calls[1]['result']).get('saved'):
                raise StepFailed('missing independent save')
        else:
            # The host may append a sandbox notice after the inspected value.
            results, _ = json.JSONDecoder().raw_decode(text.lstrip())
            if [item[:2] for item in results] != [['collision', True], ['independent', True], ['native', True]]:
                raise StepFailed('missing or unexpected inner calls')
            check_collision(results[0][2])
            if not json.loads(results[1][2]).get('saved'):
                raise StepFailed('missing independent editor save')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--preset', choices=['ptc', 'standard'], default='standard')
    cfg = config.load()
    cfg['preset'] = parser.parse_args().preset
    runtime.ensure(cfg)
    out = Path(tempfile.mkdtemp(prefix='writing-web-')) / 'w10-failure'
    print(f'W10 evidence: {out}', flush=True)
    result = FailureSession(scenario(cfg['preset'] == 'ptc'), out, cfg).run()
    (out / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
    print(result['status'].upper(), cfg['preset'], result['reason'] or '')
    return int(result['status'] != 'pass')


if __name__ == '__main__':
    raise SystemExit(main())
