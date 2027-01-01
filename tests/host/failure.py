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
STOP = '上次操作失败，请停止并报告'
DENIED = '写作编辑器未确认。停止并报告，禁止用代码或其他工具代写文稿。'


def create(path):
    return {'tool': 'writing_editor', 'args': {'action': 'create', 'path': path, 'text': DRAFT, 'separate': True}}


def scenario(ptc):
    first, later = create(ORIGINAL), create('later.md')
    if ptc:
        # Catch each attempt separately so even a thrown error leaves a receipt.
        code = ['const results = []']
        for label, step in [('collision', first), ('retry', create('retry.md')),
                            ('native', {'tool': 'write', 'args': {'file_path': 'native.md', 'content': DRAFT}})]:
            invoke = f'tools.{step["tool"]}({json.dumps(step["args"])})'
            code.append(f'try {{ results.push(["{label}", true, await {invoke}]) }} '
                        f'catch (e) {{ results.push(["{label}", false, String(e)]) }}')
        code.append('inspect(JSON.stringify(results))')
        first = {'tool': 'run_code', 'args': {'description': 'Check collision and both fallbacks', 'code': '\n'.join(code)}}
        later = {'tool': 'run_code', 'args': program_call(later['tool'], later['args'])}
        expected = [{'name': 'run_code'}, {'name': 'run_code', 'error_contains': [DENIED]}]
    else:
        expected = [{'name': 'writing_editor', 'error_contains': ['文件已存在']},
                    {'name': 'writing_editor', 'result_contains': [STOP]}]
    absent = {path: {'exists': False} for path in ('retry.md', 'native.md', 'later.md')}
    return {'id': 'w10-failure', 'title': '失败后停止代写', 'covers': ['W10'], 'steps': [
        {'say': '检查同名创建失败后本轮的写入保护', 'script': [first, later],
         'expect': {'tools': expected, 'unchanged': [ORIGINAL], 'files': {**absent, 'next.md': {'exists': False}}}},
        {'say': '下一轮新建文稿', 'script': [create('next.md')],
         'expect': {'tools': [{'name': 'writing_editor'}], 'unchanged': [ORIGINAL],
                    'files': {**absent, 'next.md': {'equals': DRAFT}}}},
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
            if calls[1]['result'].strip() != STOP:
                raise StepFailed('missing same-turn refusal')
        else:
            # The host may append a sandbox notice after the inspected value.
            results, _ = json.JSONDecoder().raw_decode(text.lstrip())
            if [item[:2] for item in results] != [['collision', True], ['retry', True], ['native', False]]:
                raise StepFailed('missing or unexpected inner calls')
            check_collision(results[0][2])
            if results[1][2] != STOP or results[2][2] != 'ToolCallError: ' + DENIED:
                raise StepFailed('missing editor or native write refusal')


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
