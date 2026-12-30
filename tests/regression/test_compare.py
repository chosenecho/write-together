import copy
import json
import unittest
from probes import verdict
from run import pack_record
from compare import blockers, compare, manifest
from checks import catalog
from pathlib import Path


class RunnerTests(unittest.TestCase):
    def test_single_candidate_in_both_pack_formats(self):
        pkg = dict(name='sample', version='1.2.3')
        item = dict(pkg, filename='sample-1.2.3.tgz', integrity='sha512-example')
        for data in ([item], {'sample': item}):
            self.assertEqual(pack_record(json.dumps(data), pkg), item)
        for data in ([], {}, [item, item], {'other': item}, {'sample': item, 'other': item},
                     [None], [dict(item, name='other')], [dict(item, version='1.2.4')],
                     [dict(item, filename='../file.tgz')], [dict(item, integrity=None)]):
            with self.subTest(data=data), self.assertRaises(ValueError):
                pack_record(json.dumps(data), pkg)

    def test_only_targeted_assertion_counts(self):
        case = dict(test='one.test.mjs', name='check')
        fail = dict(file=case['test'], name=case['name'], status='FAIL', assertion=True)
        self.assertEqual(verdict(case, 1, [fail]), 'ASSERTION')
        self.assertEqual(verdict(case, 0, [dict(fail, status='PASS')]), 'PASS')
        for rows in ([], [fail, fail], [dict(fail, name='other')], [dict(fail, status='SKIP')],
                     [dict(fail, assertion=False)], [dict(fail, file='other.test.mjs')]):
            self.assertEqual(verdict(case, 1, rows), 'ERROR')
        self.assertEqual(verdict(case, 2, [fail]), 'ERROR')


class BaselineTests(unittest.TestCase):
    def setUp(self):
        self.cases = [dict(file="test_compare.py", name=name, status="PASS") for name in ("one", "two")]
        self.current = manifest(Path(__file__).parent, "sample", self.cases)
        self.expected = copy.deepcopy(self.current)

    def diff(self):
        return compare(self.expected, self.current, self.cases, "linux")

    def test_order_irrelevant(self):
        self.cases.reverse()
        self.assertEqual(blockers(self.diff()), [])

    def test_same_count_cannot_hide_replacement(self):
        self.cases[0]["name"] = "three"
        self.assertEqual(set(blockers(self.diff())), {"added", "removed"})
        self.assertEqual(blockers(self.diff(), update=True), ["removed"])

    def test_repeated_name_or_incomplete_run(self):
        self.cases[1]["name"] = "one"
        self.assertIn("duplicates", blockers(self.diff(), update=True, allow_removal=True))
        self.cases.clear()
        self.assertIn("removed", blockers(self.diff()))

    def test_fail_skip_todo_cannot_be_accepted(self):
        for status in ("FAIL", "TODO", "SKIP", "ERROR"):
            self.cases[0]["status"] = status
            self.assertTrue(blockers(self.diff(), update=True, allow_removal=True))

    def test_removal_requires_explicit_review(self):
        self.cases.pop()
        self.assertEqual(blockers(self.diff(), allow_removal=True), ["removed"])
        self.assertEqual(blockers(self.diff(), update=True, allow_removal=True), [])

    def test_changed_assertion_file(self):
        self.expected["testSources"]["test_compare.py"] = "previous"
        self.assertEqual(blockers(self.diff()), ["changedSources"])

    def test_wrong_package_and_empty_baseline(self):
        self.expected["package"] = "different"
        with self.assertRaises(ValueError):
            self.diff()
        self.expected = dict(self.current, cases={})
        with self.assertRaises(ValueError):
            self.diff()

    def test_placeholder_or_translation_loss(self):
        self.assertNotEqual(catalog({"text": "{a} {b}"}), catalog({"text": "{a}"}))
        with self.assertRaises(ValueError):
            catalog({"text": " "})


if __name__ == "__main__":
    unittest.main()
