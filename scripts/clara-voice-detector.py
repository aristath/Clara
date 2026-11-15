#!/usr/bin/env python3
"""Legacy caller supplies its configured wake models to the shared detector."""

import runpy
from pathlib import Path

from clara_config import CONFIG

implementation = runpy.run_path(
    str(
        Path(__file__).resolve().parents[1]
        / "packages/audio-transcription/host/helpers/voice_detector.py"
    )
)
if __name__ == "__main__":
    implementation["main"](Path.home() / CONFIG["audio"]["wakeRoot"])
