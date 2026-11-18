"""Shared application configuration; edit data/runtime.json."""

import json
from pathlib import Path

CONFIG = json.loads((Path(__file__).resolve().parents[1] / "data/runtime.json").read_text())
