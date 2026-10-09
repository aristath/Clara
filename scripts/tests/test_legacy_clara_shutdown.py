"""Exercise migration failure paths without signalling any real Clara process."""

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/stop-legacy-clara.sh"

FAKE_COMMAND = """
import json
import os
import subprocess
import sys
from pathlib import Path

path = Path(os.environ['CLARA_STOP_TEST_STATE'])
state = json.loads(path.read_text())
name = Path(sys.argv[0]).name
args = sys.argv[1:]
state['calls'].append([name, *args])
status = 0
if name == 'pkill':
    signal = args[0]
    if state['mode'] == 'signal_error' or (state['mode'] == 'kill_error' and signal == '-KILL'):
        status = 2
    elif not state['alive']:
        status = 1
    elif state['mode'] == 'graceful' or (signal == '-KILL' and state['mode'] != 'stubborn'):
        state['alive'] = False
elif name == 'pgrep':
    if state['mode'] == 'delayed':
        state['queries'] = state.get('queries', 0) + 1
        if state['queries'] == 3:
            state['alive'] = False
    status = 2 if state['mode'] == 'query_error' else (0 if state['alive'] else 1)
elif name == 'timeout' and state['alive'] and state['mode'] in ('forced', 'stubborn', 'kill_error'):
    status = 124
path.write_text(json.dumps(state))
if name == 'timeout' and status == 0:
    status = subprocess.run(args[1:]).returncode
sys.exit(status)
"""


class LegacyClaraShutdownTests(unittest.TestCase):
    def run_cleanup(self, mode, alive=True):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            state_path = directory / "state.json"
            state_path.write_text(json.dumps({"mode": mode, "alive": alive, "calls": []}))
            for name in ("pkill", "pgrep", "timeout"):
                command = directory / name
                command.write_text(f"#!{sys.executable}\n" + FAKE_COMMAND)
                command.chmod(0o755)
            result = subprocess.run(
                ["bash", str(SCRIPT)],
                env=dict(
                    os.environ,
                    PATH=str(directory) + os.pathsep + os.environ["PATH"],
                    CLARA_STOP_TEST_STATE=str(state_path),
                ),
                capture_output=True,
                text=True,
                timeout=5,
            )
            return result, json.loads(state_path.read_text())

    def test_graceful_exit_is_confirmed_and_only_targets_legacy_node(self):
        result, state = self.run_cleanup("graceful")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(state["alive"])
        signals = [call for call in state["calls"] if call[0] == "pkill"]
        self.assertEqual([call[1] for call in signals], ["-TERM"])
        self.assertTrue(any(call[0] == "pgrep" for call in state["calls"]))
        pattern = signals[0][-1]
        self.assertIsNotNone(re.search(pattern, "node build/tui.js"))
        self.assertIsNotNone(
            re.search(pattern, "/usr/bin/node /var/home/aristath/clara/build/tui.js")
        )
        self.assertIsNone(re.search(pattern, "node build/index.js"))
        self.assertIsNone(re.search(pattern, "bash -c 'node build/tui.js'"))

    def test_already_stopped_is_successful(self):
        result, _ = self.run_cleanup("graceful", alive=False)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_waits_for_delayed_graceful_exit_without_escalation(self):
        result, state = self.run_cleanup("delayed")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(state["queries"], 3)
        self.assertEqual([call[1] for call in state["calls"] if call[0] == "pkill"], ["-TERM"])

    def test_graceful_timeout_escalates_then_confirms_exit(self):
        result, state = self.run_cleanup("forced")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(state["alive"])
        self.assertEqual(
            [call[1] for call in state["calls"] if call[0] == "pkill"], ["-TERM", "-KILL"]
        )
        self.assertEqual(
            [call[1] for call in state["calls"] if call[0] == "timeout"], ["25s", "5s"]
        )
        self.assertTrue(any(call[0] == "pgrep" for call in state["calls"]))

    def test_unconfirmed_shutdown_is_a_failure(self):
        result, state = self.run_cleanup("stubborn")
        self.assertEqual(result.returncode, 124)
        self.assertTrue(state["alive"])
        self.assertIn("do not start Core", result.stderr)

    def test_signal_failure_is_not_treated_as_already_stopped(self):
        result, state = self.run_cleanup("signal_error")
        self.assertEqual(result.returncode, 2)
        self.assertFalse(any(call[0] == "timeout" for call in state["calls"]))

    def test_process_query_failure_is_not_treated_as_exit(self):
        result, _ = self.run_cleanup("query_error", alive=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn("Cannot verify", result.stderr)

    def test_force_signal_failure_is_a_failure(self):
        result, _ = self.run_cleanup("kill_error")
        self.assertEqual(result.returncode, 2)
        self.assertIn("Cannot signal", result.stderr)


if __name__ == "__main__":
    unittest.main()
