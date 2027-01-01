import subprocess
import sys
import unittest
from pathlib import Path


class ChangelogCliTest(unittest.TestCase):
    def test_missing_base_prints_usage(self):
        script = Path(__file__).resolve().parents[1] / "scripts" / "check-changelog.py"
        result = subprocess.run([sys.executable, str(script)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("usage:", result.stderr.lower())
        self.assertNotIn("Traceback", result.stderr)
