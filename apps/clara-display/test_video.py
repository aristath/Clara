"""Exercise looping without opening a window or replacing the selected display."""

import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

try:
    from main import Display, Gst
except (ImportError, ValueError):
    Display = None


@unittest.skipUnless(Display, "Requires GTK/GStreamer imports, but no display server")
class VideoTests(unittest.TestCase):
    def setUp(self):
        self.app = Display.__new__(Display)
        self.app.ready = threading.Event()
        self.app.state = {}
        self.app.video_loops = 0
        self.app.video_position = None
        self.app.video_progress_at = time.monotonic()

    def test_stalled_final_frame_loops_without_an_eos_message(self):
        video = MagicMock()
        self.app.video = video
        self.app.video_position = 10 * Gst.SECOND
        self.app.video_progress_at = 20
        video.query_position.return_value = (True, 10 * Gst.SECOND)
        video.query_duration.return_value = (True, 10 * Gst.SECOND + 63_000_000)
        with patch("main.time.monotonic", return_value=21):
            self.app.monitor_video()
        video.seek_simple.assert_not_called()
        self.assertEqual(
            [call.args[0] for call in video.set_state.call_args_list],
            [Gst.State.READY, Gst.State.PLAYING],
        )
        self.assertEqual(self.app.video_loops, 1)

    def test_slow_playback_before_the_end_does_not_loop(self):
        video = MagicMock()
        self.app.video = video
        self.app.video_position = Gst.SECOND
        self.app.video_progress_at = 20
        video.query_position.return_value = (True, Gst.SECOND)
        video.query_duration.return_value = (True, 10 * Gst.SECOND)
        with patch("main.time.monotonic", return_value=25):
            self.app.monitor_video()
        video.seek_simple.assert_not_called()

    def test_advancing_final_frames_do_not_loop_prematurely(self):
        video = MagicMock()
        self.app.video = video
        self.app.video_position = 9_800_000_000
        self.app.video_progress_at = 20
        video.query_position.return_value = (True, 9_900_000_000)
        with patch("main.time.monotonic", return_value=21):
            self.app.monitor_video()
        video.seek_simple.assert_not_called()
        self.assertEqual(self.app.video_progress_at, 21)

    def test_failed_rewind_restarts_without_replacing_the_selected_video(self):
        video = MagicMock()
        video.seek_simple.return_value = False
        self.app.video = video
        self.app.video_message(video.get_bus(), MagicMock(type=Gst.MessageType.EOS))
        self.assertEqual(
            [call.args[0] for call in video.set_state.call_args_list],
            [Gst.State.READY, Gst.State.PLAYING],
        )
        self.assertIs(self.app.video, video)
        self.assertNotIn("error", self.app.state)

    def test_restart_failure_is_reported(self):
        video = MagicMock()
        video.seek_simple.return_value = False
        video.set_state.return_value = Gst.StateChangeReturn.FAILURE
        self.app.video = video
        self.app.video_message(video.get_bus(), MagicMock(type=Gst.MessageType.EOS))
        self.assertIn("Unable to restart", self.app.state["error"])
        self.assertTrue(self.app.ready.is_set())

    def test_message_from_replaced_video_cannot_restart_current_selection(self):
        video = MagicMock()
        self.app.video = video
        self.app.video_message(MagicMock(), MagicMock(type=Gst.MessageType.EOS))
        video.seek_simple.assert_not_called()
        video.set_state.assert_not_called()

    def check_real_playback(self, reject_seek, ignore_eos=False):
        for name in ("videotestsrc", "jpegenc", "avimux", "playbin", "fakesink"):
            if Gst.ElementFactory.find(name) is None:
                self.skipTest(f"Missing GStreamer element: {name}")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "loop.avi"
            generator = Gst.parse_launch(
                "videotestsrc num-buffers=6 ! "
                "video/x-raw,width=64,height=64,framerate=20/1 ! jpegenc ! avimux ! "
                f'filesink location="{path}"'
            )
            try:
                generator.set_state(Gst.State.PLAYING)
                message = generator.get_bus().timed_pop_filtered(
                    5 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR
                )
                self.assertIsNotNone(message, "Synthetic clip creation timed out")
                self.assertEqual(message.type, Gst.MessageType.EOS)
            finally:
                generator.set_state(Gst.State.NULL)
            player = Gst.ElementFactory.make("playbin")
            player.set_property("uri", path.as_uri())
            sink = Gst.ElementFactory.make("fakesink")
            sink.set_property("sync", True)
            player.set_property("video-sink", sink)
            player.set_property("audio-sink", Gst.ElementFactory.make("fakesink"))
            self.app.video = Mock(wraps=player) if reject_seek else player
            if reject_seek:
                self.app.video.seek_simple.return_value = False
            bus = player.get_bus()
            try:
                player.set_state(Gst.State.PLAYING)
                if ignore_eos:
                    deadline = time.monotonic() + 6
                    while self.app.video_loops < 3 and time.monotonic() < deadline:
                        message = bus.timed_pop_filtered(
                            Gst.SECOND // 20, Gst.MessageType.EOS | Gst.MessageType.ERROR
                        )
                        if message is not None:
                            self.assertEqual(message.type, Gst.MessageType.EOS)
                        self.app.monitor_video()
                    self.assertEqual(self.app.video_loops, 3)
                    return
                for cycle in range(3):
                    message = bus.timed_pop_filtered(
                        5 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR
                    )
                    self.assertIsNotNone(message, f"Playback stopped on cycle {cycle + 1}")
                    self.assertEqual(message.type, Gst.MessageType.EOS)
                    self.app.video_message(bus, message)
                self.assertNotIn("error", self.app.state)
            finally:
                player.set_state(Gst.State.NULL)

    def test_real_video_reaches_end_repeatedly_after_rewind(self):
        self.check_real_playback(reject_seek=False)

    def test_real_video_reaches_end_repeatedly_when_rewind_is_rejected(self):
        self.check_real_playback(reject_seek=True)

    def test_real_video_loops_even_when_eos_messages_are_lost(self):
        self.check_real_playback(reject_seek=False, ignore_eos=True)
