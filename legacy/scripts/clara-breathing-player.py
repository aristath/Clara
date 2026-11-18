#!/usr/bin/env python3
"""Command entry point for the shared audio loop player."""

import runpy
from pathlib import Path

globals().update(
    runpy.run_path(
        str(
            Path(__file__).resolve().parents[1]
            / "packages/audio-transcription/host/helpers/breathing_player.py"
        ),
        run_name=__name__,
    )
)
