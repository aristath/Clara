"""Run on the phone: actual native widgets and API, without private content."""

import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

try:
    from main import Display, GdkPixbuf, handler_type
except ImportError:
    Display = None


@unittest.skipUnless(Display, "Requires the phone's native GTK/GStreamer environment")
class NativeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.app = Display({"state_directory": self.directory, "token": "test" * 10})
        self.app.window.hide()

    def tearDown(self):
        self.app.quit()
        self.app.window.destroy()
        self.temp.cleanup()

    def test_nsfw_requires_local_reveal_and_resets_on_each_selection(self):
        path = self.directory / "image.png"
        image = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, 40, 40)
        image.fill(0x88AA99FF)
        image.savev(str(path), "png", [], [])
        command = {
            "mode": "media",
            "expression": "calm",
            "text": "",
            "mime": "image/png",
            "asset_id": "synthetic",
            "nsfw": True,
        }
        self.app.apply(command, path)
        self.assertEqual(self.app.stage.get_visible_child_name(), "reveal")
        self.assertIsNone(self.app.pixbuf)
        self.app.touch()
        self.assertIsNotNone(self.app.pixbuf)
        self.app.apply(command, path)
        self.assertIsNone(self.app.pixbuf)
        self.assertFalse(self.app.revealed)

    def test_quiet_rest_does_not_wake_and_acknowledgement_is_local(self):
        self.app.state.update(availability="quiet", mode="rest")
        self.app.render()
        value = self.app.cue(
            {"message": "Synthetic test", "light": True, "vibrate": True, "sound": True}
        )
        self.assertEqual(value["mode"], "rest")
        self.assertTrue(value["attention"]["cues_suppressed"])
        self.assertFalse(value["attention"]["displayed"])
        self.assertFalse(value["attention"]["acknowledged"])
        with self.assertRaises(ValueError):
            self.app.begin_audio()
        self.app.acknowledge("later")
        self.assertEqual(self.app.state["availability"], "busy")
        self.assertEqual(self.app.state["attention"]["response"], "later")
        self.app.touch()
        self.assertEqual(self.app.state["mode"], "gallery")

    def test_no_persistent_buttons_and_manual_content_expires_to_gallery(self):
        def children(widget):
            yield widget
            if hasattr(widget, "get_children"):
                for child in widget.get_children():
                    yield from children(child)

        self.assertFalse(
            any(
                widget.__class__.__name__.endswith("Button") for widget in children(self.app.window)
            )
        )
        self.app.apply({"mode": "text", "expression": "calm", "text": "temporary"})
        self.app.override_until = 1
        self.app.tick()
        self.assertEqual(self.app.state["mode"], "gallery")
        self.assertFalse(self.app.caption.get_visible())

    def test_attention_overlay_expires_without_claiming_acknowledgement(self):
        self.app.cue({"message": "Temporary", "sound": False, "vibrate": False, "light": False})
        self.app.attention_until = 0
        self.app.tick()
        self.assertFalse(self.app.attention_box.get_visible())
        self.assertFalse(self.app.state["attention"]["acknowledged"])

    def test_slideshow_changes_on_the_ten_second_deadline(self):
        self.app.gallery_frames = [
            {"id": "one", "path": self.directory / "absent"},
            {"id": "two", "path": self.directory / "absent"},
        ]
        self.app.next_slide = 0
        self.app.tick()
        self.assertEqual(self.app.gallery_index, 1)
        next_deadline = self.app.next_slide
        self.app.tick()
        self.assertEqual(self.app.gallery_index, 1)
        self.assertEqual(self.app.next_slide, next_deadline)

    def test_device_api_authenticates_before_any_action(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler_type(self.app, "test" * 10))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            with self.assertRaises(urllib.error.HTTPError) as denied:
                urllib.request.urlopen(url + "/status")
            self.assertEqual(denied.exception.code, 401)
            request = urllib.request.Request(
                url + "/arbitrary-command",
                data=b"{}",
                headers={"Authorization": "Bearer " + "test" * 10},
            )
            with self.assertRaises(urllib.error.HTTPError) as absent:
                urllib.request.urlopen(request)
            self.assertEqual(absent.exception.code, 404)
            self.assertEqual(self.app.state["mode"], "gallery")
            self.assertFalse(self.app.state_file.exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
