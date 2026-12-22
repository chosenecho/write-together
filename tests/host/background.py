"""WC-02. Release the scripted model only after the last Web page has closed."""
import json
import re
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright
import config
from host import Host
from model import ModelServer
import runtime
from run import Session, digest, match_in_order


def main():
    cfg = config.load()
    runtime.ensure(cfg)
    out = Path(tempfile.mkdtemp(prefix='writing-background-'))
    print(out, flush=True)
    model = ModelServer()
    host = Host(out / 'host', model.base_url, cfg)
    evidence = {'status': 'FAIL', 'mocked': True}
    try:
        host.prepare()
        host.start()
        evidence['builds'] = host.builds
        path = '后台.md'
        draft = host.work / path
        script = [
            {'tool': 'writing_editor', 'args': {'action': 'create', 'path': path, 'text': '首段\n旧句'},
             'pause_for_input': True},
            {'tool': 'writing_editor', 'args': {'action': 'state'}},
            {'tool': 'read', 'args': {'file_path': path}},
            {'tool': 'edit', 'args': {'file_path': path, 'old_string': '旧句', 'new_string': '新句'}},
            {'tool': 'writing_editor', 'args': {'action': 'undo'}},
            {'tool': 'read', 'args': {'file_path': path}},
            {'tool': 'writing_editor', 'args': {'action': 'redo'}},
            {'tool': 'writing_editor', 'args': {'action': 'state'}},
        ]
        with sync_playwright() as pw:
            browser = pw.chromium.launch(env=host.environment())
            try:
                context = browser.new_context(locale='zh-CN')
                context.route('**/*', lambda r: r.continue_() if r.request.url.startswith(
                    ('http://127.0.0.1:', 'data:', 'blob:')) else r.abort())
                page = context.new_page()
                Session({}, out, cfg)._open(page, host)
                message = '新建后台.md，修改第二段后撤销、重做并核对。'
                model.begin_turn(script, message=message)
                composer = page.get_by_role('textbox', name=re.compile('描述你想要构建|发消息或创建任务'))
                composer.press('Control+End')
                page.keyboard.insert_text(message)
                page.get_by_role('button', name='发送消息', exact=True).click()
                deadline = time.monotonic() + 25
                while not model.input_ready.is_set() and time.monotonic() < deadline:
                    page.wait_for_timeout(100)
                assert model.input_ready.is_set() and not draft.exists() and not model.turn_calls()
                page.close()
                assert not context.pages
                evidence['closed'] = time.time()
            finally:
                browser.close()
        evidence['released'] = time.time()
        model.resume.set()
        deadline = time.monotonic() + 29
        while model.turn not in model.finished and time.monotonic() < deadline:
            time.sleep(.1)
        evidence.update(finished=time.time(), calls=model.turn_calls(), digest=digest(draft), errors=model.errors)
        assert model.turn in model.finished and not model.errors, evidence
        checks = [
            ['"saved":true', '"visible":false'], ['"selectionAvailable":false'], ['旧句'], [],
            ['"canRedo":true'], ['旧句'], ['"canUndo":true'], ['"saved":true', '"visible":false'],
        ]
        expected = [{'name': step['tool'], 'result_contains': pieces} for step, pieces in zip(script, checks)]
        mismatch = match_in_order(expected, evidence['calls'])
        assert not mismatch, mismatch
        assert draft.read_text('utf8') == '首段\n新句'
        evidence['status'] = 'PASS'
        print('PASS WC-02 no browser', round(evidence['finished'] - evidence['released'], 2), 's')
    finally:
        (out / 'result.json').write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding='utf8')
        model.resume.set()
        host.stop()
        model.close()


if __name__ == '__main__':
    main()
