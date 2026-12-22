"""Replay writing scenarios against a fresh DSH Web profile per case."""
import argparse
from datetime import datetime, timezone
import tempfile
import hashlib
import json
import re
import time
import traceback
from pathlib import Path

import yaml
from playwright.sync_api import TimeoutError as PlaywrightTimeout, expect, sync_playwright

import config
from host import Host
from model import FINAL_TEXT, ModelServer
import runtime
from model import failed as tool_failed
from schema import validate, discover

TURN_TIMEOUT = 90
FAILED_TURN = re.compile('本轮失败|This turn failed|请求失败')


class Unverified(Exception):
    pass


class StepFailed(AssertionError):
    pass


def subset(expected, actual):
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(k in actual and subset(v, actual[k]) for k, v in expected.items())
    return expected == actual


def match_in_order(expected, calls):
    if len(expected) != len(calls):
        return {'expected': len(expected), 'actual': len(calls)}
    for want, call in zip(expected, calls):
        result = call['result'] or ''
        if want['name'] != call['name'] or not subset(want.get('args', {}), call['args']):
            return want
        if not all(piece in result for piece in want.get('result_contains', [])):
            return want
        if 'error_contains' in want:
            if not all(piece in result for piece in want['error_contains']):
                return want
            if not tool_failed(call) and '未写入' not in result:
                return want
        elif tool_failed(call) or (call['name'] == 'edit' and '未写入' in result):
            return want
    return None


def with_workspace(value, workspace):
    if isinstance(value, str):
        return value.replace('$WORKSPACE', str(workspace))
    if isinstance(value, list):
        return [with_workspace(item, workspace) for item in value]
    if isinstance(value, dict):
        return {key: with_workspace(item, workspace) for key, item in value.items()}
    return value


def digest(path):
    if path.exists():
        stat = path.stat()
        return (stat.st_mtime_ns, stat.st_ino, hashlib.sha256(path.read_bytes()).hexdigest())
    return None


def file_problem(path, rule):
    if rule.get('exists', True) != path.exists():
        return f'exists={path.exists()}'
    try:
        text = path.read_bytes().decode('utf8') if path.exists() else ''
    except PermissionError:
        # A DSH save can still hold an exclusive handle on Windows. The
        # existing bounded file polling loop will retry and fail if it persists.
        return 'file is locked or unreadable'
    except UnicodeDecodeError:
        return 'invalid UTF-8'
    for piece in rule.get('contains', []):
        if piece not in text:
            return f'does not contain {piece!r}'
    for piece in rule.get('absent', []):
        if piece in text:
            return f'still contains {piece!r}'
    if 'equals' in rule and text != rule['equals']:
        return 'content differs from expected'
    return None


def role_locator(page, spec):
    if spec.get('scope') == 'footer':
        page = page.locator('.kw-pane footer')
    elif spec.get('scope') == 'composer':
        page = page.get_by_role('textbox', name=re.compile('描述你想要构建|发消息或创建任务'))
        if 'text' in spec:
            return page.filter(has_text=spec['text'])
    elif spec.get('scope') == 'main':
        # DSH renders dialogue as chat flow items and has no <main>.
        page = page.locator('[data-chat-flow] [data-chat-group-part="response"]').last
    elif spec.get('scope') == 'dialog':
        page = page.get_by_role(spec['scope'])
    exact = spec.get('exact', True)
    if 'label' in spec:
        return page.get_by_label(spec['label'], exact=exact)
    if 'text' in spec:
        return page.get_by_text(spec['text'], exact=exact)
    if 'name' in spec:
        return page.get_by_role(spec['role'], name=spec['name'], exact=exact)
    return page.get_by_role(spec['role'])


class Session:
    def __init__(self, scenario, out, cfg):
        self.scenario, self.out, self.cfg = scenario, out, cfg
        self.last_input = None

    def run(self):
        sc = self.scenario
        result = {'id': sc['id'], 'title': sc['title'], 'covers': sc['covers'], 'host': 'Web',
                  'mocked': True, 'status': 'pass', 'reason': None, 'steps': [], 'pageerrors': []}
        self.out.mkdir()
        model = ModelServer()
        host = Host(self.out / 'host', model.base_url, self.cfg)
        try:
            host.prepare()
            host.start()
            result['builds'] = host.builds
            with sync_playwright() as pw:
                browser = pw.chromium.launch(env=host.environment())
                context = browser.new_context(locale='zh-CN', viewport={'width': 1440, 'height': 900})
                context.route('**/*', lambda r: r.continue_() if r.request.url.startswith('http://127.0.0.1:') or
                              r.request.url.startswith('data:') or r.request.url.startswith('blob:') else r.abort())
                page = context.new_page()
                page.on('pageerror', lambda e: result['pageerrors'].append(str(e)))
                try:
                    if any('clock' in a for step in sc['steps'] for a in step.get('do', [])):
                        page.clock.install()
                    context.grant_permissions(['clipboard-read', 'clipboard-write'])
                    self._open(page, host)
                    self.events = []
                    self.work = host.work
                    page.on('request', self._observe)
                    for index, step in enumerate(sc['steps'], 1):
                        record = self._step(page, host, model, index, step)
                        result['steps'].append(record)
                        if record['status'] != 'pass':
                            result['status'], result['reason'] = record['status'], f'step {index}: {record["reason"]}'
                            break
                finally:
                    browser.close()
            if result['status'] != 'fail' and result['pageerrors']:
                result['status'], result['reason'] = 'fail', 'page errors: ' + result['pageerrors'][0][:300]
            if result['status'] != 'fail' and model.errors:
                result['status'], result['reason'] = 'fail', 'model server: ' + model.errors[0]
        except Exception as error:
            result['status'], result['reason'] = 'fail', f'{type(error).__name__}: {error}'
            (self.out / 'error.txt').write_text(traceback.format_exc(), encoding='utf8')
        finally:
            host.stop()
            model.close()
        result['model_errors'] = model.errors
        result['cases'] = {}
        for i, step in enumerate(sc['steps']):
            case = step.get('case', sc['id'])
            group = result['cases'].setdefault(case, {'status':'pass', 'steps':[]})
            if i < len(result['steps']):
                group['steps'].append(i+1)
                group['status'] = result['steps'][i]['status']
            elif group['status'] == 'pass':
                group.update(status='unverified', blocked_by=result['reason'])
        return result

    def _observe(self, request):
        if request.url.endswith('/ka-writing') and request.method == 'POST':
            data = request.post_data_json
            if data['action'] in ('save','create','claim','ack'):
                event = {k:data[k] for k in ('action','path','dirty','current','result') if k in data}
                if self.last_input is not None:
                    event['since_input_ms'] = round(1000*(time.monotonic()-self.last_input))
                self.events.append(event)

    def _open(self, page, host):
        page.goto(host.url, wait_until='domcontentloaded')
        notice = page.get_by_role('button', name='继续', exact=True).first
        workspace = page.get_by_role('button', name='选择工作区').filter(has_text='默认工作区').first
        composer = page.get_by_role('textbox', name=re.compile('描述你想要构建|发消息或创建任务'))
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if notice.is_visible():
                try:
                    notice.click(timeout=5000)
                except PlaywrightTimeout:
                    # First-run prompts may remount while the workspace loads.
                    continue
            elif workspace.is_visible() and composer.is_visible() and composer.is_editable():
                return
            page.wait_for_timeout(300)
        raise StepFailed('host page did not reach a session with the default workspace')

    def _step(self, page, host, model, index, step):
        start = time.monotonic()
        record = {'index': index, 'say': step.get('say'), 'do': step.get('do'), 'status': 'pass', 'reason': None,
                  'tool_calls': []}
        self.events = record['events'] = []
        self.dirty = step.get('during_claim')
        self.claims = 0
        self.trigger_error = None
        self.last_input = None
        expect_ = step['expect']
        before = {name: digest(host.work / name) for name in expect_.get('unchanged', [])}
        try:
            if 'say' in step:
                # Expand Windows 8.3 temp paths so the sandbox ACL sees the
                # same workspace spelling that DSH reports to tools.
                script = with_workspace(step['script'], host.work.resolve())
                model.begin_turn(script, step.get('reply', FINAL_TEXT), expect_.get('quote'), message=step['say'])
                try:
                    if self.dirty:
                        page.route('**/ka-writing', self._claim)
                    self._say(page, model, step['say'], step.get('after_read'), step.get('before_send'))
                finally:
                    if self.dirty:
                        page.unroute('**/ka-writing', self._claim)
                    model.resume.set()
                    record['tool_calls'] = model.turn_calls()
            for action in step.get('do', []):
                self._do(page, action)
            self._check(page, host, record, expect_, before)
        except Unverified as error:
            record['status'], record['reason'] = 'unverified', str(error)
        except StepFailed as error:
            record['status'], record['reason'] = 'fail', str(error)
        except Exception as error:
            record['status'], record['reason'] = 'fail', f'{type(error).__name__}: {' '.join(str(error).splitlines())[:450]}'
        shot = self.out / f'{index:02d}.png'
        page.screenshot(path=str(shot))
        record['screenshot'] = shot.name
        record['assertions_declared'] = sum(len(v) if isinstance(v,(list,dict)) else 1 for v in expect_.values())
        record['seconds'] = round(time.monotonic() - start, 1)
        return record

    def _claim(self, route):
        # Let the real request through unchanged after typing at claim time.
        try:
            req = route.request
            if req.method == 'POST' and req.post_data_json['action'] == 'claim' and self.claims < 2:
                self.claims += 1
                page = req.frame.page
                self._type_dirty(page, self.dirty['text'] if self.claims == 2 else self.dirty['text'][:-1])
                self._dirty_check(page, self.dirty)
        except Exception as error:
            self.trigger_error = error
        finally:
            route.continue_()

    def _type_dirty(self, page, text):
        editor = page.get_by_role('textbox', name='写作正文')
        editor.press('Control+a', timeout=3000)
        self.last_input = time.monotonic()
        page.keyboard.insert_text(text)

    def _dirty_check(self, page, spec):
        status = page.locator('.kw-pane footer [role=status]').inner_text(timeout=2000)
        disk = digest(self.work / spec['path'])
        self.events.append({'action':'checkpoint', 'status':status, 'disk':disk})
        if status != '未保存' or file_problem(self.work / spec['path'], {'equals':spec['disk']}):
            if any(e['action']=='save' and e.get('since_input_ms',0) >= 550 for e in self.events):
                raise Unverified('autosave preceded the dirty checkpoint')
            raise StepFailed(f'expected dirty editor and original disk version, saw {status}')

    def _say(self, page, model, text, after_read, before_send=None):
        editor = page.get_by_role('textbox', name=re.compile('描述你想要构建|发消息或创建任务'))
        # Preserve DSH's inline quote when adding the user's message.
        editor.press('Control+End')
        page.keyboard.insert_text(text)
        for action in before_send or []:
            self._do(page, action, settle=False)
        page.get_by_role('button', name='发送消息', exact=True).click()
        send = page.get_by_role('button', name='发送消息', exact=True)
        deadline = time.monotonic() + TURN_TIMEOUT
        while time.monotonic() < deadline:
            page.wait_for_timeout(120 if self.dirty else 400)
            if self.trigger_error:
                raise self.trigger_error
            if self.dirty and self.claims == 1:
                # Continue typing during the gap between state and copy polls.
                self.last_input = time.monotonic()
                page.keyboard.insert_text('续')
            if model.errors:
                raise StepFailed('model server: ' + model.errors[0])
            if after_read and model.read_ready.is_set():
                for action in after_read:
                    self._do(page, action)
                after_read = None
                model.resume.set()
            if FAILED_TURN.search(page.locator('main').inner_text() if page.locator('main').count() else ''):
                raise StepFailed('host reported a failed turn')
            if model.turn in model.finished and send.count() and send.first.is_visible():
                if self.dirty and self.claims != 2:
                    raise StepFailed('missing state/copy claims')
                if after_read:
                    raise Unverified('read did not match before edit')
                page.wait_for_timeout(500)
                return
        raise StepFailed(f'turn did not finish within {TURN_TIMEOUT}s')

    def _do(self, page, action, settle=True):
        if 'select_source' in action:
            # Short Markdown fixtures in source mode. Drive CodeMirror through the keyboard.
            editor = page.get_by_role('textbox', name='写作正文')
            editor.click()
            source = '\n'.join(editor.locator('.cm-line').all_text_contents())
            target = action['select_source']
            start = [m.start() for m in re.finditer(re.escape(target), source)][action.get('occurrence', 1) - 1]
            page.keyboard.press('Control+Home')
            for _ in range(start):
                page.keyboard.press('ArrowRight')
            for _ in target:
                page.keyboard.press('Shift+ArrowRight')
            actual = editor.evaluate(r'''el => {
                const sel = getSelection(), range = sel.getRangeAt(0)
                const lines = [...el.querySelectorAll('.cm-line')]
                function offset(node, pos) {
                    const i = lines.findIndex(line => line.contains(node))
                    if(i < 0) return -1
                    const prefix = document.createRange()
                    prefix.setStart(lines[i], 0)
                    prefix.setEnd(node, pos)
                    return lines.slice(0,i).reduce((n,l)=>n+l.textContent.length+1,0)+prefix.toString().length
                }
                return [sel.toString(), offset(range.startContainer,range.startOffset),
                        offset(range.endContainer,range.endOffset)]
            }''')
            if actual != [target, start, start+len(target)]:
                raise StepFailed(f'failed to select {target!r}')
            if 'replace_with' in action:
                page.keyboard.insert_text(action['replace_with'])
                expect(editor).to_contain_text(action['replace_with'])
        elif 'clock' in action:
            tick = action['clock']
            if tick == 'pause':
                now = page.evaluate('Date.now()')
                page.clock.pause_at(datetime.fromtimestamp((now+1500)/1000, timezone.utc))
            elif tick == 'resume':
                page.clock.resume()
            else:
                page.clock.run_for(tick)
            return
        elif 'clipboard' in action or 'copy_selection' in action:
            if 'copy_selection' in action:
                page.get_by_role('textbox', name='写作正文').focus()
            page.evaluate("navigator.clipboard.writeText('sentinel')")
            page.keyboard.press('Control+c')
            page.wait_for_function('text => navigator.clipboard.readText().then(t=>t===text)', arg=action.get('clipboard',action.get('copy_selection')), timeout=3000)
        elif 'dirty_check' in action:
            self._dirty_check(page, action['dirty_check'])
        elif 'click' in action:
            role_locator(page, action['click']).click()
        elif 'press' in action:
            page.keyboard.press(action['press'])
        elif 'fill' in action:
            spec = action['fill']
            if 'prefill' in action:
                expect(role_locator(page, spec)).to_have_value(action['prefill'])
            self.last_input = time.monotonic()
            role_locator(page, spec).fill(action.get('value', ''))
        elif 'wait' in action:
            page.wait_for_timeout(int(action['wait']))
        elif 'sequence' in action:
            for nested in action['sequence']:
                self._do(page, nested, settle=False)
        else:
            raise StepFailed(f'unknown action {action}')
        if settle:
            page.wait_for_timeout(300)

    def _highlight(self, page, rule):
        mark = page.locator('.kw-pane .wm-hit')
        expect(mark).to_have_text(rule['text'], timeout=2500)
        expect(mark).to_be_in_viewport(ratio=0.95)
        actual = mark.evaluate('''el=>{
            const line=el.closest('.cm-line'), r=document.createRange(), box=el.getBoundingClientRect()
            r.setStart(line,0); r.setEndBefore(el)
            const top=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)
            return [r.toString().length,el.contains(top),getComputedStyle(el).backgroundColor]
        }''')
        if actual[:2] != [rule['column'],True] or actual[2] in ('transparent','rgba(0, 0, 0, 0)'):
            raise StepFailed(f'highlight offset, occlusion or color: {actual}')
        expect(page.get_by_role('textbox', name=re.compile('描述你想要构建|发消息或创建任务'))).to_be_focused()
        expect(mark).to_be_hidden(timeout=8000)

    def _check(self, page, host, record, want, before):
        calls = record['tool_calls']
        for call in calls:
            if call['result'] is None:
                raise StepFailed(f'no result for {call["name"]}')
        if calls or want.get('tools'):
            want = {'tools': [], **want}
            missing = match_in_order(want['tools'], calls)
            if missing:
                seen = [(c['name'], c['args']) for c in calls]
                raise StepFailed(f'expected tool call {missing} in order; saw {seen}')
        if 'highlight' in want:
            line = want['highlight']['line']
            if not any(re.search(rf'"startLine":\s*{line}\b', c['result']) for c in calls):
                raise StepFailed('wrong highlighted line')
            self._highlight(page, want['highlight'])
        for spec in want.get('ui', []):
            locator = role_locator(page, spec)
            if spec.get('state', 'visible') == 'visible':
                expect(locator).to_be_visible(timeout=15000)
            else:
                expect(locator).to_be_hidden(timeout=15000)
            if 'contains' in spec:
                expect(locator).to_contain_text(str(spec['contains']), timeout=15000)
            if 'value' in spec:
                expect(locator).to_have_value(str(spec['value']), timeout=15000)
        saves = [e['path'] for e in record.get('events', []) if e['action'] == 'save']
        if set(saves).intersection(want.get('no_save', [])) or ('saves' in want and saves != want['saves']):
            raise StepFailed(f'unexpected save requests: {saves}')
        for name, old in before.items():
            if old is None:
                raise StepFailed(f'{name} absent before step')
            if digest(host.work / name) != old:
                raise StepFailed(f'{name} changed but should not')
        for name, rule in want.get('files', {}).items():
            problem = file_problem(host.work / name, rule)
            deadline = time.monotonic() + 10
            while problem and time.monotonic() < deadline:
                page.wait_for_timeout(500)
                problem = file_problem(host.work / name, rule)
            if problem:
                raise StepFailed(f'{name}: {problem}')


def load_scenario(path):
    raw = path.read_text('utf8')
    if '$LONG_BODY' in raw:
        body = ''.join(f'第{i}行\\n' for i in range(1, 2201))
        raw = raw.replace('$LONG_BODY', body)
    sc = yaml.safe_load(raw)
    validate(sc)
    return sc


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('prefix', nargs='?', default='', help='scenario filename prefix, e.g. w03')
    prefix = parser.parse_args().prefix.lower()
    folder = Path(__file__).resolve().parents[1] / 'scenarios'
    paths = discover(folder, prefix)
    hashes = {p: digest(p)[2] for p in paths}
    runner = {p.name:digest(p)[2] for p in Path(__file__).parent.glob('*.py')}
    scenarios = {p: load_scenario(p) for p in paths}
    if len({sc['id'] for sc in scenarios.values()}) != len(paths):
        parser.error('duplicate scenario id')
    if not paths:
        parser.error('no matching scenarios')
    cfg = config.load()
    runtime.ensure(cfg)
    run = Path(tempfile.mkdtemp(prefix='writing-web-'))
    print(f'DSH Web (scripted model) evidence: {run}', flush=True)
    failed = False
    for path in paths:
        out = run / path.stem
        result = Session(scenarios[path], out, cfg).run()
        result['scenario_sha256'] = hashes[path]
        result['runner_sha256'] = runner
        (out / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
        print(result['status'].upper(), result['id'], result['reason'] or '', flush=True)
        failed |= result['status'] != 'pass'
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
