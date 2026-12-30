"""Local OpenAI-compatible scripted model for DSH Web. No upstream provider."""
import json
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

MODEL_ID = 'tt-model'
FINAL_TEXT = '好的，已完成。'


def failed(call):
    text = (call.get('result') or '').strip()
    if call.get('is_error') or not text:
        return True
    try:
        data = json.loads(text)
    except ValueError:
        return bool(re.search(r'^(?:<tool_use_error>|(?:tool )?error\b|failed\b|permission denied|错误[：:]|失败[：:]|未写入)|\bexit code[: ]+[1-9]\d*', text, re.I))
    # A successful state query reports a prior UI error separately.
    if (call.get('name') == 'writing_editor' and call.get('args', {}).get('action') == 'state'
            and isinstance(data, dict) and data.get('success') is True and data.get('error') is True
            and 'status' in data and isinstance(data.get('dirty'), bool)):
        data = {**data, 'error': False}
    return isinstance(data, dict) and (
        bool(data.get('error') or data.get('isError') or data.get('is_error'))
        or data.get('success') is False or data.get('ok') is False
        or data.get('status') in ('failed', 'failure', 'error')
        or bool(data.get('exit_code', data.get('exitCode', 0))))


def read_matches(calls, rule):
    if not calls:
        return False
    last = calls[-1]
    if last['name'] != 'read' or last['args'].get('file_path') != rule['path'] or failed(last):
        return False
    rest = last['result']
    for part in rule['contains']:
        _, found, rest = rest.partition(part)
        if not found:
            return False
    return True


def message_text(value):
    if isinstance(value, list):
        return '\n'.join(p.get('text', '') for p in value if isinstance(p, dict))
    return str(value)


def has_quote(user, quote):
    # DSH serializes the selected lines as a Markdown block quote.
    quoted = '\n'.join('> ' + line for line in quote.split('\n'))
    if user.startswith('> 《'):
        user = re.sub(r'^> 《[^\n]+?》 · ', '> ', user, count=1)
    return user.startswith(quoted + '\n> （写作引用，原文位置 ') or user.startswith(quoted + '\n> [写作引用 ') or user.startswith(quoted + '\n\n') or user.startswith(quote + '\n\n')


def program_call(name, args):
    # Transport the tool value losslessly, even if DSH appends a sandbox notice.
    invoke = 'tools[' + json.dumps(name) + '](' + json.dumps(args, ensure_ascii=False) + ')'
    code = ('try { inspect(JSON.stringify({ok:true,value:await ' + invoke + '})) } '
            'catch(e) { inspect(JSON.stringify({ok:false,value:String(e)})) }')
    return {'description': 'Check writing operation ' + name, 'code': code}


def unpack_program(call):
    call['program_result'] = call['result']
    try:
        data, _ = json.JSONDecoder().raw_decode(call['result'].lstrip())
        if not isinstance(data, dict) or type(data.get('ok')) is not bool or 'value' not in data:
            raise ValueError('missing inner outcome')
    except ValueError:
        call['is_error'] = True
        return
    call['is_error'] |= not data['ok']
    value = data['value']
    call['result'] = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))


class ModelServer:
    def __init__(self, preset=None):
        self.preset = preset
        self.lock = threading.Lock()
        self.turn = 0
        self.pending = []
        self.calls = []
        self.finished = set()
        self.errors = []
        self.input_ready = threading.Event()
        self.read_ready = threading.Event()
        self.resume = threading.Event()
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                server._handle(self)

        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    @property
    def base_url(self):
        return f'http://127.0.0.1:{self.port}/v1'

    def close(self):
        self.resume.set()
        self.httpd.shutdown()
        self.httpd.server_close()

    def begin_turn(self, script, reply=FINAL_TEXT, quote=None, *, message):
        with self.lock:
            self.turn += 1
            self.pending = list(script)
            self.reply = reply
            self.quote = quote
            self.message = message
            self.read_ready.clear()
            self.resume.clear()

    def turn_calls(self, turn=None):
        turn = self.turn if turn is None else turn
        return [c for c in self.calls if c['turn'] == turn]

    def _attach_results(self, messages):
        by_id = {c['id']: c for c in self.calls}
        for m in messages:
            if m.get('role') == 'tool' and m.get('tool_call_id') in by_id:
                content = m.get('content')
                if isinstance(content, list):
                    content = ' '.join(p.get('text', '[' + p.get('type', '?') + ']') for p in content if isinstance(p, dict))
                by_id[m['tool_call_id']]['result'] = str(content) if content is not None else ''
                call = by_id[m['tool_call_id']]
                call['is_error'] = bool(m.get('is_error') or m.get('isError') or m.get('status') == 'error'
                                        or (isinstance(m.get('content'), list) and any(
                                             isinstance(p, dict) and p.get('type') == 'error' for p in m['content'])))
                if 'program' in call:
                    unpack_program(call)

    def _handle(self, h):
        if urlsplit(h.path).path != '/v1/chat/completions':
            h.send_error(404)
            return
        body = json.loads(h.rfile.read(int(h.headers.get('Content-Length') or 0)) or b'{}')
        with self.lock:
            self._attach_results(body.get('messages', []))
            offered = {t['function']['name'] for t in body.get('tools') or []}
            turn = self.turn
            step = self.pending.pop(0) if offered and self.pending else None
            if offered and getattr(self, 'quote', None):
                # DSH may append a system reminder with the user role.
                user = next((message_text(m['content']) for m in reversed(body['messages'])
                             if m['role'] == 'user' and self.message in message_text(m['content'])), '')
                if not has_quote(user, self.quote):
                    self.errors.append('full quote missing from this turn’s user message')
        if step and step.get('pause_for_input'):
            self.resume.clear()
            self.input_ready.set()
            if not self.resume.wait(30):
                self.errors.append('timed out waiting for input')
        if step and step.get('pause_after_read'):
            calls = self.turn_calls(turn)
            if not read_matches(calls, step['pause_after_read']):
                if calls and failed(calls[-1]):
                    self.errors.append('native read failed before intervention')
                self.pending.clear()
                step = None
            else:
                self.read_ready.set()
                if not self.resume.wait(30):
                    self.errors.append('timed out waiting for manual edits')
        ptc = 'run_code' in offered
        if step and self.preset and ptc != (self.preset == 'ptc'):
            self.errors.append(f'expected {self.preset}, observed {sorted(offered)}')
            step = None
        if step and not ptc and step['tool'] not in offered:
            self.errors.append(f'scripted tool {step["tool"]} not offered by host')
            step = None
        if step:
            call = {'turn': turn, 'id': 'call_' + uuid.uuid4().hex[:12], 'name': step['tool'],
                    'args': step['args'], 'result': None}
            name, args = call['name'], call['args']
            if ptc and name != 'run_code':
                name, args = 'run_code', program_call(name, args)
                call['program'] = args
            self.calls.append(call)
            delta = {'role': 'assistant', 'content': None, 'tool_calls': [{
                'index': 0, 'id': call['id'], 'type': 'function',
                'function': {'name': name, 'arguments': json.dumps(args, ensure_ascii=False)}}]}
            finish = 'tool_calls'
        else:
            content = getattr(self, 'reply', FINAL_TEXT) if offered else FINAL_TEXT
            delta, finish = {'role': 'assistant', 'content': content}, 'stop'
            if offered:
                self.finished.add(turn)
        usage = {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0}
        chunks = [{'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]},
                  {'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}]},
                  {'choices': [], 'usage': usage}]
        if not body.get('stream'):
            message = {k: v for k, v in delta.items() if v is not None}
            self._json(h, {'id': 'chatcmpl-tt', 'object': 'chat.completion', 'created': int(time.time()), 'model': MODEL_ID,
                           'choices': [{'index': 0, 'message': message, 'finish_reason': finish}], 'usage': usage})
            return
        h.send_response(200)
        h.send_header('Content-Type', 'text/event-stream')
        h.end_headers()
        for chunk in chunks:
            event = {'id': 'chatcmpl-tt', 'object': 'chat.completion.chunk', 'created': int(time.time()), 'model': MODEL_ID, **chunk}
            h.wfile.write(b'data: ' + json.dumps(event, ensure_ascii=False).encode() + b'\n\n')
        h.wfile.write(b'data: [DONE]\n\n')

    def _json(self, h, value):
        data = json.dumps(value, ensure_ascii=False).encode()
        h.send_response(200)
        h.send_header('Content-Type', 'application/json')
        h.send_header('Content-Length', str(len(data)))
        h.end_headers()
        h.wfile.write(data)
