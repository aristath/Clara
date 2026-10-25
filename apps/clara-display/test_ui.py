"""Run on the phone: actual native widgets and API, without private content."""

import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

try:
    from main import Display, handler_type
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
        self.assertEqual(self.app.state["mode"], "face")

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
            self.assertEqual(self.app.state["mode"], "face")
            self.assertFalse(self.app.state_file.exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
