"""Capture unittest outcomes without parsing localized console output."""
import json
from pathlib import Path
import sys
import unittest

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "tests"))
import test_regressions


class Cases(unittest.TextTestResult):
    def record(self, test, status, reason=""):
        cases.append(dict(file="tests/test_regressions.py",
                          name=test.id().removeprefix("test_regressions."),
                          status=status, reason=reason))

    def addSuccess(self, test):
        super().addSuccess(test)
        self.record(test, "PASS")

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.record(test, "SKIP", reason)

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.record(test, "FAIL")

    def addError(self, test, err):
        super().addError(test, err)
        self.record(test, "ERROR")


cases = []
suite = unittest.defaultTestLoader.loadTestsFromModule(test_regressions)
result = unittest.TextTestRunner(resultclass=Cases).run(suite)
Path(sys.argv[1]).write_text(json.dumps(cases, ensure_ascii=False), encoding="utf8")
sys.exit(0 if result.wasSuccessful() and result.testsRun == len(cases) > 0 else 1)
