"""Current build/update behavior with disposable repositories and inert tools."""

import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[2]
BINARIES = {
    "core",
    "clara-configure",
    "clara-soul",
    "audio-transcribe",
    "calendar",
    "playbook-runtime",
    "songya-mcp",
    "songya-query",
    "songya-web",
}
ENTRIES = {
    "client",
    "editor",
    "terminal",
    "shell",
    "desktop",
    "notifications",
    "firebase-messaging-sw",
}


class ProductionBuildTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name)
        self.root = self.home / "clara"
        self.root.mkdir()
        (self.root / "scripts").mkdir()
        for name in ["build.sh", "ui-assets.mjs", "clarabox-self-update.sh"]:
            shutil.copy2(REPOSITORY / "scripts" / name, self.root / "scripts" / name)
        (self.root / "apps/clara-ui/web").mkdir(parents=True)
        (self.root / "apps/clara-ui/web/index.html").write_text(
            "<main>Current browser fixture</main>"
        )
        (self.root / ".gitignore").write_text(
            ".bin/\napps/clara-ui/web/generated/\napps/clara-ui/web/.build-assets/\napps/*/target/\n"
        )
        self.tools = self.home / "tools"
        self.tools.mkdir()
        self.log = self.home / "tools.jsonl"
        self.env = {
            **os.environ,
            "HOME": str(self.home),
            "PATH": str(self.tools) + ":/usr/bin:/bin",
            "TOOL_LOG": str(self.log),
        }
        tool = (
            "#!"
            + sys.executable
            + "\n"
            + r"""
import json, os, pathlib, subprocess, sys
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
with open(os.environ["TOOL_LOG"], "a") as log:
    log.write(json.dumps({"name": name, "args": args}) + "\n")
if name == "go":
    output = pathlib.Path(args[args.index("-o") + 1])
    if output.name == os.environ.get("FAIL_BINARY"): sys.exit(7)
    output.write_text("#!/bin/sh\n# new " + output.name + "\n")
    output.chmod(0o755)
elif name == "node":
    if "--watch" in args: sys.exit(0)
    output = pathlib.Path(args[args.index("--out-dir") + 1])
    (output / "partial.js").write_text("partial")
    if os.environ.get("FAIL_ASSETS"): sys.exit(8)
    for entry in ["client", "editor", "terminal", "shell", "desktop",
                  "notifications", "firebase-messaging-sw"]:
        (output / (entry + ".min.js")).write_text("new " + entry)
elif name == "npm":
    if os.environ.get("FAIL_NPM"): sys.exit(9)
elif name == "cargo":
    target = pathlib.Path(args[args.index("--target-dir") + 1]) / "release"
    target.mkdir(parents=True, exist_ok=True)
    (target / "clara-url-summarizer").write_text("new summarizer")
elif name == "podman":
    if args[:1] == ["start"] or "root" in args: sys.exit(0)
    command = args[-1]
    if "cd ~/clara" not in command:
        print("unchanged-independent-component")
        sys.exit(0)
    sys.exit(subprocess.run(["/usr/bin/bash", "-c", command], env=os.environ).returncode)
elif name != "toolbox":
    raise RuntimeError("Unexpected controlled tool: " + name)
"""
        )
        for name in ["go", "node", "npm", "cargo", "podman", "toolbox"]:
            path = self.tools / name
            path.write_text(tool)
            path.chmod(0o755)
        self.seed(self.root)

    def seed(self, root):
        (root / ".bin").mkdir(exist_ok=True)
        for name in BINARIES | {"core-test-owner"}:
            path = root / ".bin" / name
            path.write_text("#!/bin/sh\n# old " + name + "\n")
            path.chmod(0o755)
        generated = root / "apps/clara-ui/web/generated"
        generated.mkdir(parents=True, exist_ok=True)
        for entry in ENTRIES:
            (generated / (entry + ".min.js")).write_text("old " + entry)
        (generated / "old-chunk.js").write_text("still served until publication")

    def build(self, *args, **changes):
        return subprocess.run(
            ["/usr/bin/bash", "scripts/build.sh", *args],
            cwd=self.root,
            env={**self.env, **changes},
            text=True,
            capture_output=True,
            timeout=20,
        )

    def assert_old(self):
        self.assertIn("old core", (self.root / ".bin/core").read_text())
        self.assertEqual(
            (self.root / "apps/clara-ui/web/generated/client.min.js").read_text(), "old client"
        )
        self.assertFalse((self.root / ".bin/.build").exists())
        self.assertFalse((self.root / "apps/clara-ui/web/.build-assets").exists())

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_native_build_needs_no_node_and_keeps_existing_helper_location(self):
        inode = (self.root / ".bin").stat().st_ino
        result = self.build("native")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual({row["name"] for row in self.calls()}, {"go"})
        self.assertEqual(len(self.calls()), 9)
        for name in BINARIES:
            self.assertIn("new " + name, (self.root / ".bin" / name).read_text())
        self.assertIn("old core-test-owner", (self.root / ".bin/core-test-owner").read_text())
        self.assertEqual((self.root / ".bin").stat().st_ino, inode)
        self.assertTrue((self.root / "apps/clara-ui/web/generated/old-chunk.js").exists())

    def test_last_native_build_failure_preserves_all_published_outputs(self):
        result = self.build("all", FAIL_BINARY="core")
        self.assertNotEqual(result.returncode, 0)
        self.assert_old()
        for name in BINARIES:
            self.assertIn("old " + name, (self.root / ".bin" / name).read_text())

    def test_builder_waits_for_publication_lock_before_clearing_scratch(self):
        scratch = self.root / ".bin/.build"
        scratch.mkdir()
        marker = scratch / "other-builder-output"
        marker.write_text("still building")
        reached = self.home / "waiting-for-lock"
        wrapper = self.tools / "flock"
        wrapper.write_text(
            '#!/bin/bash\ntouch "$HOME/waiting-for-lock"\nexec /usr/bin/flock "$@"\n'
        )
        wrapper.chmod(0o755)
        with (self.root / ".bin/.build.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            process = subprocess.Popen(
                ["/usr/bin/bash", "scripts/build.sh", "native"],
                cwd=self.root,
                env=self.env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                deadline = time.monotonic() + 3
                while not reached.exists() and time.monotonic() < deadline:
                    time.sleep(0.005)
                self.assertTrue(reached.exists(), "builder did not reach the lock")
                with self.assertRaises(subprocess.TimeoutExpired):
                    process.communicate(timeout=0.1)
                self.assertEqual(marker.read_text(), "still building")
                self.assertFalse(self.log.exists())
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
                try:
                    _, stderr = process.communicate(timeout=20)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.communicate()
                    raise
            self.assertEqual(process.returncode, 0, stderr)
        self.assertFalse(scratch.exists())
        self.assertIn("new core", (self.root / ".bin/core").read_text())

    def test_partial_asset_failure_preserves_native_and_browser_release(self):
        result = self.build("all", FAIL_ASSETS="1")
        self.assertNotEqual(result.returncode, 0)
        self.assert_old()

    def test_complete_build_publishes_all_entries_and_removes_replaced_chunks(self):
        for directory in [self.root / ".bin/.build", self.root / "apps/clara-ui/web/.build-assets"]:
            directory.mkdir()
            (directory / "interrupted-output").write_text("not a completed build")
        result = self.build("all")
        self.assertEqual(result.returncode, 0, result.stderr)
        for entry in ENTRIES:
            self.assertEqual(
                (self.root / f"apps/clara-ui/web/generated/{entry}.min.js").read_text(),
                "new " + entry,
            )
        self.assertFalse((self.root / "apps/clara-ui/web/generated/old-chunk.js").exists())
        self.assertIn("new core", (self.root / ".bin/core").read_text())
        self.assertFalse((self.root / ".bin/.build").exists())
        self.assertFalse((self.root / "apps/clara-ui/web/.build-assets").exists())

    def test_install_requires_complete_artifacts_and_uses_no_build_tools(self):
        source = self.home / "built"
        source.mkdir()
        self.seed(source)
        (source / ".bin/core").unlink()
        result = self.build("install", str(source))
        self.assertNotEqual(result.returncode, 0)
        self.assert_old()
        (source / ".bin/core").write_text("#!/bin/sh\n# installed core\n")
        (source / ".bin/core").chmod(0o755)
        result = self.build("install", str(source))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.log.exists())
        self.assertIn("installed core", (self.root / ".bin/core").read_text())

    def git(self, *args, cwd=None):
        result = subprocess.run(
            [
                "git",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "user.name=Build fixture",
                "-c",
                "user.email=fixture@invalid",
                *args,
            ],
            cwd=cwd or self.root,
            env=self.env,
            text=True,
            capture_output=True,
            check=True,
        )
        return result.stdout.strip()

    def prepare_update(self):
        self.git("init", "-b", "main")
        (self.root / "release.txt").write_text("original")
        self.git("add", ".")
        self.git("commit", "-m", "initial fixture")
        original = self.git("rev-parse", "HEAD")
        remote = self.home / "remote.git"
        self.git("clone", "--bare", str(self.root), str(remote))
        self.git("remote", "add", "origin", str(remote))
        author = self.home / "author"
        self.git("clone", str(remote), str(author))
        (author / "release.txt").write_text("published")
        self.git("commit", "-am", "published fixture", cwd=author)
        self.git("push", "origin", "main", cwd=author)
        published = self.git("rev-parse", "HEAD", cwd=author)
        (self.home / ".clara-url-summarizer/bin").mkdir(parents=True)
        return original, published

    def update(self, **changes):
        result = subprocess.run(
            ["/usr/bin/bash", "scripts/clarabox-self-update.sh"],
            cwd=self.root,
            env={**self.env, **changes},
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return (self.home / "self-update.log").read_text()

    def test_updater_keeps_release_after_failure_and_retries_same_source(self):
        original, published = self.prepare_update()
        self.assertIn("FAILED", self.update(FAIL_ASSETS="1"))
        self.assertIn("node", {row["name"] for row in self.calls()})
        self.assertEqual(self.git("rev-parse", "HEAD"), original)
        self.assert_old()
        self.assertIn("build/install OK", self.update())
        self.assertEqual(self.git("rev-parse", "HEAD"), published)
        self.assertIn("new core", (self.root / ".bin/core").read_text())
        (self.root / ".bin/core").unlink()
        self.update()
        self.assertTrue((self.root / ".bin/core").exists())
        self.assertEqual(self.git("rev-parse", "HEAD"), published)
        self.assertEqual(len(self.git("worktree", "list", "--porcelain").split("worktree ")) - 1, 1)
        self.assertEqual(
            (self.home / ".clara-url-summarizer/bin/clara-url-summarizer").read_text(),
            "new summarizer",
        )

    def test_updater_preserves_unrelated_tracked_edits_and_branch(self):
        original, _ = self.prepare_update()
        (self.root / "release.txt").write_text("user edit")
        self.update()
        self.assertEqual((self.root / "release.txt").read_text(), "user edit")
        self.assertEqual(self.git("rev-parse", "HEAD"), original)
        self.git("checkout", "-b", "user-branch")
        self.update()
        self.assertEqual(self.git("branch", "--show-current"), "user-branch")
        self.assert_old()


if __name__ == "__main__":
    unittest.main()
