import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "audit_media", Path(__file__).parents[1] / "audit-media-orphans.py"
)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class OrphanTests(unittest.TestCase):
    def test_removes_only_unowned_outputs_and_preserves_owned_media(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            assets = home / ".clara/users/user-1/assets"
            assets.mkdir(parents=True)
            (assets / "owned.png").write_bytes(b"image")
            (assets / "owned.meta.json").write_text(
                json.dumps(
                    {
                        "id": "owned",
                        "storageKey": "owned.png",
                        "provenance": {"backend_job_id": "a" * 32},
                    }
                )
            )
            (assets / "orphan.png").write_bytes(b"orphan")
            (assets / "broken.meta.json").write_text(
                json.dumps({"id": "broken", "storageKey": "missing.png"})
            )
            for job_id in ["a" * 32, "b" * 32]:
                folder = home / "clara-media-cuda/image/jobs" / job_id
                folder.mkdir(parents=True)
                (folder / "job.json").write_text(json.dumps({"id": job_id, "status": "completed"}))
                output = home / "clara-media-cuda/krea/output" / job_id
                output.mkdir(parents=True)
                (output / "image.png").write_bytes(b"render")
            plan = audit.inventory(home)
            self.assertEqual(len(plan["files"]), 4)
            result = audit.apply(plan)
            self.assertEqual(result["deleted_files"], 4)
            self.assertTrue((assets / "owned.png").exists())
            self.assertTrue(
                (home / "clara-media-cuda/image/jobs" / ("a" * 32) / "job.json").exists()
            )
            self.assertEqual(audit.inventory(home)["summary"]["files"], 0)

    def test_rejects_a_plan_when_new_references_appear(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            assets = home / ".clara/users/user-1/assets"
            assets.mkdir(parents=True)
            (assets / "orphan.png").write_bytes(b"keep")
            plan = audit.inventory(home)
            (assets.parent / "settings.json").write_text(
                json.dumps({"image": str(assets / "orphan.png")})
            )
            with self.assertRaises(AssertionError):
                audit.apply(plan)
            self.assertTrue((assets / "orphan.png").exists())

    def test_never_follows_a_symlink_outside_a_render(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            output = home / "clara-media-cuda/krea/output" / ("c" * 32)
            output.mkdir(parents=True)
            outside = home / "keep.png"
            outside.write_bytes(b"keep")
            (output / "image.png").symlink_to(outside)
            with self.assertRaises(ValueError):
                audit.inventory(home)
            self.assertEqual(outside.read_bytes(), b"keep")
