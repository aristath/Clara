#!/usr/bin/env python3
"""Native GTK display and a small authenticated API on the dedicated USB link."""

import argparse
import base64
import hmac
import json
import logging
import math
import os
import shutil
import signal
import socket
import tempfile
import threading
import time
import urllib.request
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("GdkPixbuf", "2.0")
gi.require_version("Gst", "1.0")
from face import Face  # noqa: E402
from gallery import Gallery, cover_geometry  # noqa: E402
from gi.repository import Gdk, GdkPixbuf, GLib, Gst, Gtk, Pango  # noqa: E402
from protocol import atomic_json, attention_command, body_chunks, display_command  # noqa: E402

Gst.init(None)
LOG = logging.getLogger("clara-display")


class Audio:
    def __init__(self, app):
        self.app = app
        self.done = threading.Event()
        self.error = None
        self.connection = None
        self.bytes = 0
        self.carry = b""
        self.refill_at = 0
        self.started = False
        self.eof = False
        device = app.speaker
        self.pipeline = Gst.parse_launch(
            "appsrc name=input format=time is-live=false block=true max-bytes=144000 "
            "! queue name=buffer max-size-time=3000000000 max-size-bytes=0 max-size-buffers=0 "
            "! audioconvert ! audioresample ! volume name=level "
            "! level name=meter interval=100000000 "
            f'! pulsesink device="{device}"'
        )
        self.pipeline.get_by_name("level").set_property("volume", app.volume)
        self.source = self.pipeline.get_by_name("input")
        self.source.set_property(
            "caps",
            Gst.Caps.from_string(
                "audio/x-raw,format=S16LE,layout=interleaved,rate=24000,channels=1"
            ),
        )
        self.watch_id = None
        self.bus = None
        self.pipeline.get_by_name("buffer").connect(
            "underrun", lambda *_: GLib.idle_add(self.refill)
        )
        self.bus = self.pipeline.get_bus()
        self.bus.add_signal_watch()
        self.watch_id = self.bus.connect("message", self.message)
        self.pipeline.set_state(Gst.State.PAUSED)

    def message(self, _bus, message):
        if message.type == Gst.MessageType.ERROR:
            self.error = message.parse_error()[0].message
            self.done.set()
        elif message.type == Gst.MessageType.EOS:
            self.done.set()
        elif message.type == Gst.MessageType.ELEMENT:
            structure = message.get_structure()
            if structure and structure.get_name() == "level":
                peaks = structure.get_value("peak")
                if peaks:
                    self.app.level = min(1.0, 10 ** (max(peaks) / 20) * 2)

    def refill(self):
        if self.started and not self.eof and not self.done.is_set():
            self.started = False
            self.refill_at = self.bytes
            self.pipeline.set_state(Gst.State.PAUSED)
        return False

    def push(self, data):
        if self.done.is_set():
            raise ValueError(self.error or "Playback stopped")
        data = self.carry + data
        self.carry = data[len(data) - len(data) % 2 :]
        data = data[: len(data) - len(data) % 2]
        if not data:
            return
        buffer = Gst.Buffer.new_allocate(None, len(data), None)
        buffer.fill(0, data)
        buffer.pts = self.bytes * Gst.SECOND // 48000
        buffer.duration = len(data) * Gst.SECOND // 48000
        if self.source.emit("push-buffer", buffer) != Gst.FlowReturn.OK:
            raise ValueError("Phone audio stopped accepting PCM")
        self.bytes += len(data)
        if not self.started and self.bytes - self.refill_at >= 72000:
            self.started = True
            self.pipeline.set_state(Gst.State.PLAYING)

    def finish(self):
        if self.carry or not self.bytes:
            raise ValueError("Incomplete phone speech stream")
        self.eof = True
        self.source.emit("end-of-stream")
        self.pipeline.set_state(Gst.State.PLAYING)
        if not self.done.wait(900):
            raise ValueError("Phone audio completion timed out")
        if self.error:
            raise ValueError(self.error)

    def stop(self):
        self.error = self.error or "Playback stopped"
        self.pipeline.set_state(Gst.State.NULL)
        if self.watch_id is not None:
            self.bus.disconnect(self.watch_id)
            self.bus.remove_signal_watch()
            self.watch_id = None
        self.done.set()


class Display:
    def __init__(self, config):
        self.config = config
        self.directory = Path(
            config.get("state_directory", Path.home() / ".local/state/clara-display")
        )
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.state_file = self.directory / "state.json"
        self.state = {
            "online": True,
            "mode": "gallery",
            "expression": "calm",
            "text": "",
            "brightness": 0.35,
            "availability": "available",
            "attention": None,
            "audio_playing": False,
        }
        try:
            saved = json.loads(self.state_file.read_text())
            self.state.update(saved)
        except (OSError, ValueError):
            pass
        if self.state["mode"] != "rest":
            self.state.update(mode="gallery", text="")
        self.gallery_frames = []
        self.gallery_index = 0
        self.next_slide = time.monotonic() + 10
        self.attention_until = 0
        self.hint_until = 0
        self.long_pressed = False
        self.closed = threading.Event()
        self.state["online"] = True
        self.state["audio_playing"] = False
        self.state.pop("error", None)
        self.state.pop("loop", None)
        self.media = None
        self.pixbuf = None
        self.video = None
        self.video_loops = 0
        self.video_position = None
        self.video_progress_at = time.monotonic()
        self.audio = None
        self.level = 0
        self.revealed = False
        self.ready = threading.Event()
        self.ready.set()
        self.mutation = threading.Lock()
        self.speaker = "alsa_output.platform-c051000.sound-card.HiFi__Speaker__sink"
        self.volume = float(saved.get("volume", 0.45)) if "saved" in locals() else 0.45
        self.face = Face()
        self.window = Gtk.Window(title="Clara")
        self.window.set_default_size(360, 640)
        self.window.set_decorated(False)
        self.window.connect("destroy", lambda *_: self.quit())
        self.window.fullscreen()
        css = Gtk.CssProvider()
        css.load_from_data(
            b"window { background: #211f2e; color: #eee5ed; } "
            b"label.caption { font: 28px 'DejaVu Serif'; } "
            b"label.notice { background:rgba(16,14,22,0.8); padding:12px; "
            b"border-radius:12px; color:#eee5ed; }"
        )
        Gtk.StyleContext.add_provider_for_screen(
            Gdk.Screen.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )
        root = Gtk.EventBox()
        root.set_above_child(True)
        root.add_events(
            Gdk.EventMask.BUTTON_PRESS_MASK
            | Gdk.EventMask.BUTTON_RELEASE_MASK
            | Gdk.EventMask.TOUCH_MASK
        )
        root.connect("button-release-event", self.touch)
        self.window.add(root)
        self.press = Gtk.GestureLongPress.new(root)
        self.press.connect("pressed", self.long_press)
        overlay = Gtk.Overlay()
        root.add(overlay)
        self.stage = Gtk.Stack()
        self.stage.set_hexpand(True)
        self.stage.set_vexpand(True)
        overlay.add(self.stage)
        self.canvas = Gtk.DrawingArea()
        self.canvas.connect("draw", self.draw)
        self.stage.add_named(self.canvas, "canvas")
        self.video_box = Gtk.Box()
        self.stage.add_named(self.video_box, "video")
        self.reveal = Gtk.Label(label="Tap to reveal")
        self.stage.add_named(self.reveal, "reveal")
        self.caption = Gtk.Label()
        self.caption.get_style_context().add_class("caption")
        self.caption.get_style_context().add_class("notice")
        self.caption.set_line_wrap(True)
        self.caption.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR)
        self.caption.set_max_width_chars(32)
        self.caption.set_justify(Gtk.Justification.CENTER)
        self.caption.set_halign(Gtk.Align.CENTER)
        self.caption.set_valign(Gtk.Align.END)
        self.caption.set_margin_bottom(24)
        overlay.add_overlay(self.caption)
        overlay.set_overlay_pass_through(self.caption, True)
        self.attention_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.attention_box.set_halign(Gtk.Align.CENTER)
        self.attention_box.set_valign(Gtk.Align.START)
        self.attention_box.set_margin_top(24)
        self.attention_label = Gtk.Label()
        self.attention_label.get_style_context().add_class("notice")
        self.attention_label.set_line_wrap(True)
        self.attention_label.set_max_width_chars(36)
        self.attention_label.set_justify(Gtk.Justification.CENTER)
        self.attention_box.add(self.attention_label)
        overlay.add_overlay(self.attention_box)
        overlay.set_overlay_pass_through(self.attention_box, True)
        self.window.show_all()
        self.window.fullscreen()
        self.refresh_labels()
        # One selected asset is retained, never a growing transport or thought log.
        cache = self.directory / "current-media"
        if cache.is_file() and self.state["mode"] == "media":
            self.media = cache
        elif self.state["mode"] == "media":
            self.state["mode"] = "face"
        try:
            self.render()
        except Exception as error:
            self.state.update(mode="face", error=str(error))
            self.pixbuf = None
            self.render()
        self.window.present()
        GLib.timeout_add(100, self.tick)
        if "core_url" in config:
            threading.Thread(target=self.gallery_loop, daemon=True).start()
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, self.quit)

    def snapshot(self):
        return {
            **self.state,
            "volume": self.volume,
            "video_loops": self.video_loops,
            "video_position_seconds": (
                self.video_position / Gst.SECOND if self.video_position is not None else None
            ),
        }

    def persist(self):
        atomic_json(self.state_file, self.snapshot())

    def invoke(self, function):
        done = threading.Event()
        box = {}

        def call():
            try:
                box["value"] = function()
            except Exception as error:
                box["error"] = error
            done.set()
            return False

        GLib.idle_add(call)
        if not done.wait(20):
            raise ValueError("The phone display did not respond")
        if "error" in box:
            raise box["error"]
        return box.get("value")

    def apply(self, command, media=None):
        self.ready.clear()
        self.state.pop("error", None)
        previous_mode = self.state["mode"]
        self.state.update(command)
        self.state["revision"] = uuid4().hex
        self.revealed = False
        self.media = media
        self.pixbuf = None
        if previous_mode == "rest" and self.state["mode"] != "rest" and "brightness" not in command:
            self.state["brightness"] = 0.35
        try:
            self.render()
        except Exception as error:
            self.state.update(mode="face", error=str(error))
            self.pixbuf = None
            self.render()
            self.ready.set()
        self.persist()
        if (
            command["mode"] != "media"
            or command.get("nsfw")
            or not command.get("mime", "").startswith("video/")
        ):
            GLib.timeout_add(60, lambda: (self.ready.set(), False)[1])
        return self.snapshot()

    def render(self):
        self.video_loops = 0
        self.video_position = None
        self.video_progress_at = time.monotonic()
        if self.video:
            self.video.get_bus().remove_signal_watch()
            self.video.set_state(Gst.State.NULL)
            self.video = None
        for child in self.video_box.get_children():
            self.video_box.remove(child)
        mode = self.state["mode"]
        self.caption.set_text(self.state.get("text", "") if mode != "rest" else "")
        self.window.get_child().set_opacity(0.0 if mode == "rest" else 1.0)
        self.hardware_brightness(0 if mode == "rest" else self.state["brightness"])
        self.stage.set_visible_child_name("canvas")
        if mode == "gallery":
            self.next_slide = time.monotonic() + 10
            self.load_gallery_frame()
        if mode == "media" and self.media:
            if self.state.get("nsfw") and not self.revealed:
                self.stage.set_visible_child_name("reveal")
                self.caption.set_text("NSFW · tap to reveal")
            elif self.state["mime"].startswith("image/"):
                self.pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                    str(self.media), 1080, 1920, True
                )
            else:
                sink = Gst.ElementFactory.make("gtksink")
                if sink is None:
                    raise ValueError("Phone video support is unavailable")
                self.video_box.add(sink.get_property("widget"))
                self.video_box.show_all()
                self.stage.set_visible_child_name("video")
                self.video = Gst.ElementFactory.make("playbin")
                self.video.set_property("uri", self.media.as_uri())
                self.video.set_property("video-sink", sink)
                audio_sink = Gst.ElementFactory.make("pulsesink")
                audio_sink.set_property("device", self.speaker)
                self.video.set_property("audio-sink", audio_sink)
                self.video.set_property(
                    "volume", 0 if self.state["availability"] == "quiet" else self.volume
                )
                bus = self.video.get_bus()
                bus.add_signal_watch()
                bus.connect("message", self.video_message)
                self.video.set_state(Gst.State.PLAYING)
        self.refresh_labels()
        self.canvas.queue_draw()

    def video_message(self, _bus, message):
        if not self.video or _bus != self.video.get_bus():
            return
        if message.type == Gst.MessageType.ASYNC_DONE:
            self.ready.set()
        elif message.type == Gst.MessageType.ERROR:
            self.state["error"] = message.parse_error()[0].message
            self.ready.set()
        elif message.type == Gst.MessageType.EOS:
            self.loop_video()

    def loop_video(self, restart=False):
        if restart or not self.video.seek_simple(
            Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT, 0
        ):
            # Some demuxers/decoders cannot seek after EOS. Reopen the
            # current URI instead of leaving the display on its last frame.
            LOG.debug("Restarting the selected media")
            for state in (Gst.State.READY, Gst.State.PLAYING):
                if self.video.set_state(state) == Gst.StateChangeReturn.FAILURE:
                    self.state["error"] = "Unable to restart the selected video"
                    self.ready.set()
                    return
        self.video_loops += 1
        self.video_position = None
        self.video_progress_at = time.monotonic()

    def monitor_video(self):
        if not self.video or self.state.get("error"):
            return
        known, position = self.video.query_position(Gst.Format.TIME)
        if not known:
            return
        now = time.monotonic()
        if position != self.video_position:
            self.video_position = position
            self.video_progress_at = now
            return
        known, duration = self.video.query_duration(Gst.Format.TIME)
        # The phone's decoder can stop on the final frame without posting EOS.
        # Only recover a stalled tail; slow decoding elsewhere is not an ending.
        if (
            known
            and duration > 0
            and duration - Gst.SECOND // 4 <= position <= duration
            and now - self.video_progress_at >= 0.75
        ):
            # Seeking can block inside the hardware decoder when EOS is lost.
            self.loop_video(restart=True)

    def draw(self, area, cr):
        mode = self.state["mode"]
        self.face.draw(area, cr, self.state["expression"], mode != "face", self.level)
        if mode == "gallery" and self.pixbuf is None:
            cr.set_source_rgb(0, 0, 0)
            cr.paint()
        if self.pixbuf is not None and mode in ("media", "gallery"):
            w, h = area.get_allocated_width(), area.get_allocated_height()
            pw, ph = self.pixbuf.get_width(), self.pixbuf.get_height()
            scale, x, y = cover_geometry(w, h, pw, ph, time.monotonic() * 0.04)
            cr.translate(x, y)
            cr.scale(scale, scale)
            Gdk.cairo_set_source_pixbuf(cr, self.pixbuf, 0, 0)
            cr.paint()
        return False

    def gallery_loop(self):
        gallery = Gallery(self.config, self.directory)
        while not self.closed.is_set():
            try:
                frames, error = gallery.sync(), None
            except Exception as cause:
                # Fail closed rather than showing an indefinitely stale/now-NSFW cache.
                frames, error = [], str(cause)
            GLib.idle_add(self.update_gallery, frames, error)
            self.closed.wait(10)

    def update_gallery(self, frames, error=None):
        if self.closed.is_set():
            return False
        current = self.state.get("gallery_current_id")
        self.gallery_frames = frames
        self.state["gallery_ids"] = [frame["id"] for frame in frames]
        self.state["gallery_error"] = error
        if not any(frame["id"] == current for frame in frames):
            self.next_slide = time.monotonic() + 10
        self.gallery_index = next(
            (i for i, frame in enumerate(frames) if frame["id"] == current), 0
        )
        if self.state["mode"] == "gallery":
            self.load_gallery_frame()
        return False

    def load_gallery_frame(self):
        for field in ("asset_id", "mime", "nsfw"):
            self.state.pop(field, None)
        if not self.gallery_frames:
            self.pixbuf = None
            self.state["gallery_current_id"] = None
            return
        frame = self.gallery_frames[self.gallery_index]
        try:
            self.pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                str(frame["path"]), 1920, 1920, True
            )
            self.state["gallery_current_id"] = frame["id"]
        except Exception as error:
            self.pixbuf = None
            self.state["gallery_error"] = str(error)
            self.state["gallery_current_id"] = None

    def tick(self):
        self.monitor_video()
        if self.closed.is_set():
            return False
        now = time.monotonic()
        self.level *= 0.8
        if self.state["mode"] == "gallery" and now >= self.next_slide:
            self.next_slide = now + 10
            if self.gallery_frames:
                self.gallery_index = (self.gallery_index + 1) % len(self.gallery_frames)
                self.load_gallery_frame()
        # Keep deliberately chosen words/reveal prompts moving as well as artwork.
        dx = round(24 * math.sin(now * 0.04))
        dy = round(20 * math.cos(now * 0.028))
        for label in (self.caption, self.reveal):
            label.set_margin_start(32 + dx)
            label.set_margin_end(32 - dx)
        self.caption.set_margin_bottom(40 + dy)
        self.reveal.set_margin_top(40 + dy)
        self.reveal.set_margin_bottom(40 - dy)
        self.refresh_labels()
        if self.state["mode"] in ("face", "media", "gallery") and self.window.is_active():
            self.canvas.queue_draw()
        return True

    def long_press(self, *_args):
        self.long_pressed = True
        self.cycle_availability()

    def touch(self, *_args):
        if self.long_pressed:
            self.long_pressed = False
            return True
        if self.state["mode"] == "rest" or self.state["brightness"] < 0.05:
            self.state.update(mode="gallery", brightness=0.35, text="")
            self.render()
            self.persist()
        elif self.state["mode"] == "media" and self.state.get("nsfw") and not self.revealed:
            self.reveal_media()
        else:
            if self.audio:
                self.stop_audio()
            notice = self.state.get("attention")
            if notice and not notice.get("acknowledged"):
                if notice.get("link_id") and time.monotonic() < self.attention_until:
                    self.open_conversation()
                else:
                    self.acknowledge("acknowledged")
        return True

    def reveal_media(self):
        self.revealed = True
        self.render()

    def hardware_brightness(self, value):
        path = Path("/sys/class/backlight/backlight")
        if path.exists():
            maximum = int((path / "max_brightness").read_text())
            (path / "brightness").write_text(str(round(maximum * value)))

    def refresh_labels(self):
        now = time.monotonic()
        self.caption.set_visible(bool(self.caption.get_text()) and self.state["mode"] != "rest")
        notice = self.state.get("attention")
        active = bool(notice and not notice.get("acknowledged"))
        visible = active and now < self.attention_until and self.state["mode"] != "rest"
        if notice:
            notice["displayed"] = bool(visible)
        hint = now < self.hint_until
        self.attention_box.set_visible((visible or hint) and self.state["mode"] != "rest")
        if hint:
            self.attention_label.set_text(self.state["availability"].capitalize())
        elif notice:
            suffix = " · tap to open on Clara" if notice.get("link_id") else " · tap to acknowledge"
            self.attention_label.set_text(notice["message"] + suffix)

    def acknowledge(self, response):
        if self.state.get("attention"):
            self.state["attention"].update(acknowledged=True, response=response)
            if response == "later":
                self.state["availability"] = "busy"
            self.refresh_labels()
            self.persist()

    def cycle_availability(self, *_args):
        values = ["available", "busy", "quiet"]
        self.state["availability"] = values[(values.index(self.state["availability"]) + 1) % 3]
        if self.state["availability"] == "quiet":
            self.stop_audio()
            if self.video:
                self.video.set_property("volume", 0)
        elif self.video:
            self.video.set_property("volume", self.volume)
        self.hint_until = time.monotonic() + 3
        self.refresh_labels()
        self.persist()

    def cue(self, command):
        self.attention_until = time.monotonic() + 15
        self.state["attention"] = {
            "id": uuid4().hex,
            "message": command["message"],
            "acknowledged": False,
            "link_id": command.get("link_id"),
        }
        quiet = self.state["availability"] == "quiet"
        if self.state["mode"] == "rest" and not quiet:
            self.state.update(mode="gallery", brightness=0.35)
            self.render()
        errors = []
        if not quiet:
            if command["light"]:
                try:
                    led = Path("/sys/class/leds/white:indicator")
                    (led / "brightness").write_text((led / "max_brightness").read_text().strip())
                    GLib.timeout_add(1200, lambda: ((led / "brightness").write_text("0"), False)[1])
                except OSError as error:
                    errors.append("Indicator: " + str(error))
            if command["vibrate"]:
                try:
                    import evdev
                    from evdev import ecodes, ff

                    for path in evdev.list_devices():
                        device = evdev.InputDevice(path)
                        if "spmi_haptics" not in device.name:
                            device.close()
                            continue
                        effect = ff.Effect(
                            ecodes.FF_RUMBLE,
                            -1,
                            0,
                            ff.Trigger(0, 0),
                            ff.Replay(180, 0),
                            ff.EffectType(
                                ff_rumble_effect=ff.Rumble(
                                    strong_magnitude=0x4000, weak_magnitude=0
                                )
                            ),
                        )
                        effect_id = device.upload_effect(effect)
                        device.write(ecodes.EV_FF, effect_id, 1)

                        def release(device=device, effect_id=effect_id):
                            device.erase_effect(effect_id)
                            device.close()
                            return False

                        GLib.timeout_add(300, release)
                        break
                    else:
                        errors.append("Haptics device unavailable")
                except Exception as error:
                    errors.append("Haptics: " + str(error))
            if command["sound"]:
                sound = next(
                    (
                        path
                        for path in (
                            Path("/usr/share/sounds/phosh/stereo/message-new-instant.oga"),
                            Path("/usr/share/sounds/freedesktop/stereo/message-new-instant.oga"),
                        )
                        if path.is_file()
                    ),
                    None,
                )
                if sound is None:
                    errors.append("Message shown; notification sound is not installed")
                else:
                    self.play_notification(sound, errors)
        self.state["attention"].update(
            cues_suppressed=quiet, cue_errors=errors, displayed=self.state["mode"] != "rest"
        )
        self.refresh_labels()
        self.persist()
        if errors:
            raise ValueError("Message shown; " + "; ".join(errors))
        return self.snapshot()

    def play_notification(self, sound, errors):
        tone = Gst.ElementFactory.make("playbin")
        sink = Gst.ElementFactory.make("pulsesink")
        sink.set_property("device", self.speaker)
        tone.set_property("audio-sink", sink)
        tone.set_property("uri", sound.as_uri())
        tone.set_property("volume", 0.7)
        bus = tone.get_bus()
        bus.add_signal_watch()

        def finish_tone(bus, message):
            if message.type in (Gst.MessageType.EOS, Gst.MessageType.ERROR):
                if message.type == Gst.MessageType.ERROR:
                    errors.append("Notification: " + message.parse_error()[0].message)
                    self.persist()
                tone.set_state(Gst.State.NULL)
                bus.remove_signal_watch()

        bus.connect("message", finish_tone)
        tone.set_state(Gst.State.PLAYING)

    def open_conversation(self):
        notice = self.state.get("attention")
        if not notice or not notice.get("link_id"):
            return

        def send():
            try:
                request = urllib.request.Request(
                    self.config.get("core_url", "http://172.16.42.2:3000") + "/api/display/open",
                    data=json.dumps({"link_id": notice["link_id"]}).encode(),
                    headers={
                        "content-type": "application/json",
                        "authorization": "Bearer " + self.config["token"],
                    },
                )
                with urllib.request.urlopen(request, timeout=15) as response:
                    if not json.load(response).get("ok"):
                        raise ValueError("Could not open the conversation")
                GLib.idle_add(lambda: self.acknowledge("opened_on_clara"))
            except Exception:
                GLib.idle_add(
                    lambda: self.attention_label.set_text(
                        "Could not open the conversation on Clara. Try again."
                    )
                )

        threading.Thread(target=send, daemon=True).start()

    def begin_audio(self):
        if self.state["availability"] == "quiet":
            raise ValueError("The phone is set to Quiet")
        if self.audio is not None:
            raise ValueError("Phone audio is already playing")
        if self.state["mode"] == "rest":
            self.state.update(mode="gallery", brightness=0.35)
            self.render()
        self.audio = Audio(self)
        self.state["audio_playing"] = True
        return self.audio

    def stop_audio(self):
        if self.audio:
            self.audio.stop()
            if self.audio.connection:
                with suppress(OSError):
                    self.audio.connection.shutdown(socket.SHUT_RDWR)

    def end_audio(self, audio):
        audio.stop()
        if self.audio is audio:
            self.audio = None
            self.state["audio_playing"] = False
            self.level = 0

    def quit(self):
        self.closed.set()
        self.stop_audio()
        if self.video:
            self.video.set_state(Gst.State.NULL)
        if Gtk.main_level() > 0:
            Gtk.main_quit()
        return False


def handler_type(app, token):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):
            pass

        def reply(self, status, value):
            data = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
            self.close_connection = True

        def authorized(self):
            if not hmac.compare_digest(
                self.headers.get("Authorization", "").encode(), ("Bearer " + token).encode()
            ):
                self.reply(401, {"error": "Phone authentication required"})
                return False
            return True

        def do_GET(self):
            if not self.authorized():
                return
            if self.path != "/status":
                self.reply(404, {"error": "Unknown phone operation"})
                return
            self.reply(200, app.invoke(app.snapshot))

        def do_POST(self):
            if not self.authorized():
                return
            temporary = None
            audio = None
            try:
                if self.path == "/audio":
                    if self.headers.get("X-Sample-Rate") != "24000":
                        raise ValueError("Phone speech requires 24 kHz PCM")
                    audio = app.invoke(app.begin_audio)
                    audio.connection = self.connection
                    for chunk in body_chunks(self.rfile, self.headers):
                        audio.push(chunk)
                    audio.finish()
                    app.invoke(lambda: app.end_audio(audio))
                    self.reply(200, app.invoke(app.snapshot))
                    return
                if self.path not in ("/display", "/attention"):
                    self.reply(404, {"error": "Unknown phone operation"})
                    return
                with app.mutation:
                    length = int(self.headers.get("Content-Length", "0"))
                    metadata = self.headers.get("X-Clara-Display")
                    if metadata:
                        command = display_command(
                            json.loads(base64.b64decode(metadata, validate=True))
                        )
                        if (
                            command["mode"] != "media"
                            or self.headers.get("Content-Type") != command["mime"]
                        ):
                            raise ValueError("Media metadata mismatch")
                        if (
                            length <= 0
                            or length > shutil.disk_usage(app.directory).free - 64 * 1024 * 1024
                        ):
                            raise ValueError("Not enough phone storage for this media")
                        fd, name = tempfile.mkstemp(prefix=".media-", dir=app.directory)
                        temporary = Path(name)
                        with os.fdopen(fd, "wb") as stream:
                            for chunk in body_chunks(self.rfile, self.headers):
                                stream.write(chunk)
                        destination = app.directory / "current-media"
                        os.replace(temporary, destination)
                        temporary = None
                        app.invoke(lambda: app.apply(command, destination))
                    else:
                        if length <= 0 or length > 65536:
                            raise ValueError("Phone command must fit in 64 KiB")
                        value = json.loads(self.rfile.read(length))
                        if self.path == "/attention":
                            self.reply(200, app.invoke(lambda: app.cue(attention_command(value))))
                            return
                        command = display_command(value)
                        if command["mode"] == "media":
                            raise ValueError("Media bytes are required")
                        app.invoke(lambda: app.apply(command))
                    if not app.ready.wait(20):
                        raise ValueError(
                            "Media was sent, but rendering was not confirmed; "
                            "read display_status before retrying"
                        )
                    state = app.invoke(app.snapshot)
                    if state.get("error"):
                        raise ValueError(state["error"])
                    self.reply(200, state)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as error:
                with suppress(OSError):
                    self.reply(422, {"error": str(error)})
            finally:
                if temporary:
                    temporary.unlink(missing_ok=True)
                if audio:
                    app.invoke(lambda: app.end_audio(audio))

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--config", type=Path, default=Path.home() / ".config/clara-display/device.json"
    )
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    if not isinstance(config.get("token"), str) or len(config["token"]) < 32:
        raise ValueError("A dedicated phone token is required")
    if not Gtk.init_check()[0]:
        raise RuntimeError("The phone Wayland session is not ready")
    app = Display(config)
    server = ThreadingHTTPServer(
        (config.get("listen", "172.16.42.1"), config.get("port", 8789)),
        handler_type(app, config["token"]),
    )
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        Gtk.main()
    finally:
        server.shutdown()
        app.quit()


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    main()
