#!/usr/bin/env python3
"""Run the local wrapper fixture only on an explicitly selected disposable emulator."""

import argparse
import json
import os
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--serial", required=True, help="Disposable emulator serial, e.g. emulator-5582"
)
parser.add_argument("--adb-server-port", required=True, type=int)
parser.add_argument(
    "--fixture-directory",
    required=True,
    type=Path,
    help="Directory mounted into the emulator; its back camera must use camera-qr.png",
)
args = parser.parse_args()
if not args.serial.startswith("emulator-"):
    parser.error("Only a disposable emulator is supported; physical devices are forbidden")
root = Path(__file__).resolve().parents[3]
sdk = Path(os.environ["ANDROID_HOME"])
adb = [str(sdk / "platform-tools/adb"), "-P", str(args.adb_server_port), "-s", args.serial]
if subprocess.check_output([*adb, "shell", "getprop", "ro.kernel.qemu"], text=True).strip() != "1":
    parser.error("The selected serial is not an Android emulator")
fixture = args.fixture_directory.resolve()
fixture.mkdir(parents=True, exist_ok=True)
ready, stop = fixture / "ready.json", fixture / "stop"
if ready.exists():
    parser.error("Fixture directory is already in use; stop the previous fixture first")
stop.unlink(missing_ok=True)
log_path = fixture / "server.log"
with log_path.open("w") as log:
    server = subprocess.Popen(
        [
            "npx",
            "vitest",
            "run",
            "--config",
            "vitest.e2e.config.ts",
            "src/server/mobile-web.e2e.ts",
        ],
        cwd=root,
        env={**os.environ, "CLARA_WRAPPER_FIXTURE_DIRECTORY": str(fixture)},
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    try:
        deadline = time.monotonic() + 120
        while not ready.exists():
            if server.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError(f"Local fixture did not start; inspect {log_path}")
            time.sleep(0.25)
        origin = json.loads(ready.read_text())["origin"]
        port = urlsplit(origin).port
        if origin != f"https://localhost:{port}":
            raise RuntimeError("Fixture must be loopback HTTPS")
        subprocess.run([*adb, "reverse", f"tcp:{port}", f"tcp:{port}"], check=True)
        for apk in ["debug/app-debug.apk", "androidTest/debug/app-debug-androidTest.apk"]:
            subprocess.run(
                [*adb, "install", "-r", str(root / "apps/clara-app/app/build/outputs/apk" / apk)],
                check=True,
            )
        for method in [
            "clara.app.DeviceVaultTest",
            "clara.app.WrapperAcceptanceTest#a_scanPairingThroughCamera",
            "clara.app.WrapperAcceptanceTest#b_processPersistenceExpiryAndConnectionRecovery",
            "clara.app.WrapperAcceptanceTest#c_selectedUploadsHttpAndBlobDownloadsThenLogout",
            "clara.app.WrapperAcceptanceTest#d_serverRevocationAndExplicitNativeUnpair",
            "clara.app.WrapperAcceptanceTest#e_nativeTlsHandoffWithoutCameraFixture",
            "clara.app.WrapperAcceptanceTest#f_webHistoryAndRotationKeepThePairedOrigin",
        ]:
            if "#b_" in method:
                subprocess.run([*adb, "shell", "am", "force-stop", "clara.app"], check=True)
                subprocess.run(
                    [*adb, "shell", "am", "start", "-n", "clara.app/.MainActivity"], check=True
                )
            result = subprocess.run(
                [
                    *adb,
                    "shell",
                    "am",
                    "instrument",
                    "-w",
                    "-e",
                    "fixtureOrigin",
                    origin,
                    "-e",
                    "class",
                    method,
                    "clara.app.test/androidx.test.runner.AndroidJUnitRunner",
                ],
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
            (fixture / (method.replace("#", "-") + ".log")).write_text(result.stdout)
            if (
                result.returncode
                or "OK (" not in result.stdout
                or "FAILURES" in result.stdout
                or "INSTRUMENTATION_FAILED" in result.stdout
            ):
                raise RuntimeError(result.stdout)
            print(f"Passed: {method}", flush=True)
    finally:
        stop.touch()
        try:
            server.wait(timeout=20)
        except subprocess.TimeoutExpired:
            server.terminate()
            server.wait(timeout=10)
        ready.unlink(missing_ok=True)
        if "port" in locals():
            subprocess.run([*adb, "reverse", "--remove", f"tcp:{port}"], check=False)
if server.returncode:
    raise RuntimeError(f"Browser fixture failed; inspect {log_path}")
print("Local browser and disposable-emulator acceptance passed.")
