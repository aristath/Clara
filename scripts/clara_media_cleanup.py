"""Remove only a terminal render's strictly named directories and copied inputs."""

import re
import shutil
from pathlib import Path


def render_input_pattern(kind, job_id):
    prefix = re.escape(job_id)
    if kind == "image":
        return re.compile(prefix + r"-\d+\.(?:png|jpg|webp)")
    return re.compile(
        "tool-" + prefix + r"-(?:reference-(?:images|videos|audios)-\d+\.[a-z0-9]+"
        r"|video-\d+\.mkv|audio-\d+\.wav|(?:start|end)_frame\.(?:png|jpg|webp))"
    )


def remove_render_files(directories: list[Path], inputs: list[tuple[Path, re.Pattern]]) -> None:
    for path in [*directories, *(directory for directory, _ in inputs)]:
        for ancestor in [path, *path.parents]:
            if ancestor.is_symlink():
                raise ValueError("Render paths must not contain a symlink")
    files = []
    for directory, pattern in inputs:
        if directory.is_symlink():
            raise ValueError("Render input directory must not be a symlink")
        for path in directory.glob("*"):
            if not pattern.fullmatch(path.name):
                continue
            if path.is_symlink() or not path.is_file():
                raise ValueError("Render input must be a regular file")
            files.append(path)
    for directory in directories:
        if directory.parent.is_symlink() or directory.is_symlink():
            raise ValueError("Render directory must not be a symlink")
        if directory.exists() and not directory.is_dir():
            raise ValueError("Render output must be a directory")
    for path in files:
        path.unlink(missing_ok=True)
    for directory in directories:
        if directory.exists():
            shutil.rmtree(directory)
