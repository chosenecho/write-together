"""Negative controls for the scripted Web runner. No DSH or browser required."""
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import os

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'host'))
import run
import model


def call(result, **extra):
    return dict(name='read', args={}, result=result, **extra)


class Controls(unittest.TestCase):
    def test_ptc_requires_inner_result(self):
        import json
        for raw in ['ok', '{}', '{"ok":false,"value":"denied"}', '{"ok":true,"value":{"success":false}}']:
            inner = call(raw, is_error=False)
            model.unpack_program(inner)
            self.assertTrue(model.failed(inner), raw)
        value = '两行\n第二行 "test"'
        raw = json.dumps({'ok': True, 'value': value}) + '\n\nHost note'
        inner = call(raw, is_error=False)
        model.unpack_program(inner)
        self.assertEqual(inner['program_result'], raw)
        self.assertEqual(inner['result'], value)
        self.assertFalse(model.failed(inner))
        outer_error = call(raw, is_error=True)
        model.unpack_program(outer_error)
        self.assertTrue(model.failed(outer_error))

    def test_busy_file_is_retried_not_accepted(self):
        from unittest.mock import Mock
        p = Mock()
        p.exists.return_value = True
        p.read_bytes.side_effect = PermissionError('sharing violation')
        self.assertTrue(run.file_problem(p, {'equals':'ok'}))


    def test_status_reporting_old_error_is_success_only_on_explicit_state(self):
        c = dict(name='writing_editor', args={'action':'state'},
                 result='{"error":true,"success":true,"saved":true,"dirty":false,"status":"重名"}')
        self.assertFalse(model.failed(c))
        self.assertTrue(model.failed({**c,'args':{'action':'copy'}}))
        self.assertTrue(model.failed({**c,'result':'{"error":true,"success":false}'}))


    def test_multiline_quote_preserves_all_lines(self):
        self.assertTrue(model.has_quote('> 甲\n> 乙\n\n问题', '甲\n乙'))
        for text in ('> 甲…\n\n问题', '> 乙\n> 甲', '> 甲\n> 丙\n> 乙'):
            self.assertFalse(model.has_quote(text, '甲\n乙'))


    def check_calls(self, calls, tools):
        run.Session({}, None, None)._check(None, None, {'tool_calls': calls}, {'tools': tools}, {})

    def test_extra(self):
        with self.assertRaises(run.StepFailed):
            self.check_calls([call('ok'), call('ok')], [{'name':'read'}])

    def test_error(self):
        for value in ['Error: denied', '{"success":false}', '{"status":"failed"}', '', '错误：拒绝访问']:
            with self.subTest(value=value), self.assertRaises(run.StepFailed):
                self.check_calls([call(value)], [{'name':'read'}])

    def test_benign(self):
        for value in ['{"error": null}', '1: example "error": "quoted"']:
            self.check_calls([call(value)], [{'name':'read'}])

    def test_scoped_error(self):
        rule = {'name':'read', 'error_contains':['denied']}
        for calls in [[call('ok'), call('ok')], [call('Error: denied'), call('Error: other')]]:
            with self.subTest(calls=calls), self.assertRaises(run.StepFailed):
                self.check_calls(calls, [rule, {'name':'read'}])
        self.check_calls([call('Error: denied'), call('ok')], [rule, {'name':'read'}])

    def test_full_result(self):
        obj = SimpleNamespace(calls=[{'id':'x'}])
        value = 'x'*4100+'end'
        model.ModelServer._attach_results(obj,[dict(role='tool', tool_call_id='x', content=value, is_error=True)])
        self.assertEqual(len(obj.calls[0]['result']), len(value))
        self.assertTrue(obj.calls[0]['is_error'])

    def test_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'a'
            for data, expected in [(b'a\r\n','a\n'), (b'\xff','�')]:
                path.write_bytes(data)
                with self.subTest(data=data):
                    self.assertTrue(run.file_problem(path, {'equals':expected}))

    def test_schema(self):
        for steps in [[], [{'do':[{'wait':1}]}], [{'do':[{'wait':1}], 'expect':{'ui':[]}}],
                      [{'do':[{'wait':1}], 'expect':{'files':{'a':{'equal':'x'}}}}]]:
            with self.subTest(steps=steps), self.assertRaises(ValueError):
                run.validate(dict(id='x', title='x', covers=['W01'], plugins=['writing'], steps=steps))

    def test_manifest(self):
        with self.assertRaises(ValueError):
            run.discover(ROOT, '')
        for path in run.discover(ROOT/'scenarios', ''):
            run.load_scenario(path)

    def test_pause(self):
        rule = {'path':'x', 'contains':['first','last']}
        for result in ['Error: first last','first','last first']:
            self.assertFalse(model.read_matches([call(result, path='x')], rule))
        self.assertFalse(model.read_matches([dict(call('first last'),args={'file_path':'y'})], rule))
        self.assertTrue(model.read_matches([dict(call('first last'),args={'file_path':'x'})], rule))

    def test_long_fixture(self):
        sc = run.load_scenario(ROOT/'scenarios'/'w06-range.yaml')
        text = sc['steps'][1]['expect']['files']['长篇.txt']['equals']
        self.assertEqual(text.splitlines()[2199:], ['第2200行','暗号尾部🌊汉字'])

    def test_rewrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'x'
            path.write_text('same')
            old = run.digest(path)
            path.write_text('same')
            os.utime(path, ns=(old[0],old[0]+1000000000))
            with self.assertRaises(run.StepFailed):
                run.Session({},None,None)._check(None,SimpleNamespace(work=path.parent),
                                                {'tool_calls':[]},{},{'x':old})

    def test_save_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            session = run.Session({},work,None)
            session._do = lambda page, action: (work/'x').write_text('saved')
            result = session._step(SimpleNamespace(screenshot=lambda **k:None),
                                   SimpleNamespace(work=work),None,1,
                                   {'do':[{}],'expect':{'saves':['x']}})
            self.assertEqual(result['status'],'pass',result['reason'])
            self.assertEqual(result['events'],[{'action':'save','path':'x'}])
        for want in [{'no_save':['x']},{'saves':[]},{'saves':['x','x']}]:
            with self.subTest(want=want), self.assertRaises(run.StepFailed):
                session._check(None,None,{'tool_calls':[], 'events':session.events},want,{})

    def test_wrong_pause_path_and_flag(self):
        rule = {'path':'x','contains':['first','last']}
        for result in ['Error: first last','last first','first','last']:
            self.assertFalse(model.read_matches([dict(call(result),args={'file_path':'x'})],rule))
        with self.assertRaises(run.StepFailed):
            self.check_calls([call('ok',is_error=True)],[{'name':'read'}])

    def test_wrong_error_and_order(self):
        with self.assertRaises(run.StepFailed):
            self.check_calls([call('Error: other')],[{'name':'read','error_contains':['denied']}])
        with self.assertRaises(run.StepFailed):
            self.check_calls([call('ok'),dict(call('ok'),name='edit')],[{'name':'edit'},{'name':'read'}])

    def test_unverified(self):
        session = run.Session({},ROOT,None)
        def miss(*args):
            raise run.Unverified('read not reached')
        session._say = miss
        fake = SimpleNamespace(begin_turn=lambda *a,**k:None, resume=SimpleNamespace(set=lambda:None),turn_calls=lambda:[])
        result = session._step(SimpleNamespace(screenshot=lambda **k:None), SimpleNamespace(work=ROOT), fake, 1,
                               dict(say='test',script=[],expect={'quote':'test'}))
        self.assertEqual(result['status'],'unverified')


if __name__ == '__main__':
    unittest.main()
