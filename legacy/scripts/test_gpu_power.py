"""Focused tests for the privileged host power controller; no GPU access needed."""

import importlib.util
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location(
    "gpu_power", Path(__file__).with_name("clara-gpu-power.py")
)
gpu_power = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu_power)


class PowerTests(unittest.TestCase):
    def controller(self):
        calls = []
        state = {"watts": 275, "apply": True}

        def run(args, **kwargs):
            calls.append(args)
            self.assertTrue(kwargs["check"])
            self.assertEqual(kwargs["timeout"], 2)
            if "--query-gpu=uuid,pci.bus_id,name" in args:
                return SimpleNamespace(
                    stdout="GPU-test, 00000000:01:00.0, NVIDIA GeForce RTX 3090\n"
                )
            if "--power-limit" in args and state["apply"]:
                state["watts"] = int(args[-1])
            return SimpleNamespace(stdout=str(state["watts"]))

        return gpu_power.GpuPower(run), calls, state

    def test_limits_are_fixed_and_read_back(self):
        gpu, calls, state = self.controller()
        self.assertEqual(gpu.apply("turbo")["powerLimitWatts"], 350)
        self.assertEqual(gpu.apply("normal")["powerLimitWatts"], 275)
        self.assertEqual(gpu.apply("status")["gpuId"], "0000:01:00.0")
        self.assertTrue(all(call[0] == "/usr/bin/nvidia-smi" for call in calls))
        self.assertEqual(state["watts"], 275)

    def test_invalid_action_cannot_execute_a_command(self):
        gpu, calls, _ = self.controller()
        before = len(calls)
        with self.assertRaises(ValueError):
            gpu.apply("normal; touch /tmp/not-allowed")
        self.assertEqual(len(calls), before)

    def test_unchanged_limit_is_reported_as_failure(self):
        gpu, _, state = self.controller()
        state["apply"] = False
        with self.assertRaisesRegex(RuntimeError, "did not apply"):
            gpu.apply("turbo")

    def test_ambiguous_device_is_rejected(self):
        def run(*_, **__):
            return SimpleNamespace(
                stdout="GPU-a, 00000000:01:00.0, RTX 3090\nGPU-b, 00000000:02:00.0, RTX 3090\n"
            )

        with self.assertRaisesRegex(RuntimeError, "exactly one"):
            gpu_power.GpuPower(run)

    def test_driver_failure_is_not_reported_as_success(self):
        gpu, _, _ = self.controller()

        def fail(*_, **__):
            raise subprocess.CalledProcessError(1, "nvidia-smi")

        gpu.run = fail
        with self.assertRaises(subprocess.CalledProcessError):
            gpu.apply("normal")


if __name__ == "__main__":
    unittest.main()
