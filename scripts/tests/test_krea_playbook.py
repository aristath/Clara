"""The editable playbook preserves an explicit boolean through preparation."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).parents[2] / "data/playbooks/generate-clara-image/files.mjs"


class KreaPlaybookTests(unittest.TestCase):
    def prepare(self, flag):
        env = {
            key: value for key, value in os.environ.items() if key not in ("explicit", "entities")
        }
        env.update(
            OPERATION="prepare",
            prompt="An explicit description does not enable adapters.",
            entities="[]",
        )
        if flag is not None:
            env["explicit"] = flag
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run(
                ["node", str(SCRIPT)], cwd=directory, env=env, capture_output=True, text=True
            )
        return result

    def test_true_false_and_absent_are_distinct(self):
        for text, expected in [
            ("true", True),
            ("false", False),
            ("yes", True),
            ("1", True),
            ("False", False),
            (None, None),
        ]:
            with self.subTest(flag=text):
                result = self.prepare(text)
                self.assertEqual(result.returncode, 0, result.stderr)
                args = json.loads(result.stdout)["args"]
                if expected is None:
                    self.assertNotIn("explicit", args)
                else:
                    self.assertIs(args["explicit"], expected)

    def test_invalid_boolean_never_becomes_an_opt_in(self):
        for text in ("maybe", "[]", ""):
            with self.subTest(flag=text):
                result = self.prepare(text)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("explicit must be true or false", result.stderr)


if __name__ == "__main__":
    unittest.main()
