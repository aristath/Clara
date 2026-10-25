# Clara native phone display

GTK3/Cairo face and text, GStreamer image/video/audio, and an authenticated HTTP API over the phone's dedicated USB link. Verified on Xiaomi Mi A1, postmarketOS v25.12, Phosh/systemd, with PipeWire and `spmi_haptics`. The phone renders deliberate outward choices; it never reads private conversations or presence files.

Clara's complete usage guide is [phone-display.md](../../docs/phone-display.md). Two recipes, `<display>` and `<attention>`, ship in `data/shortcodes` and should be installed additively in `~/.clara/shortcodes`.

## Provision from the workstation

```sh
python3 scripts/provision-clara-display.py --host USER@CLARA_HOST --user PHONE_USER
```

The default USB addresses are phone `172.16.42.1` and Core `172.16.42.2`. The workstation needs SSH; Clara needs Python, `sshpass` and `pexpect` for phone administration. The password is prompted once, sent over SSH stdin and never saved. `--password-stdin` accepts it from a secret provider; do not put passwords in argv. `--skip-packages` skips APK installation when dependencies already exist.

The phone needs Python GI/GTK3/GStreamer, Cairo, evdev, `gst-plugins-good-gtk`, `sound-theme-freedesktop`, H.264 decoding and PulseAudio support. Installation temporarily proxies APK traffic through Clara's USB interface; the proxy closes when installation completes. The installer does not alter models, SOUL or chats and creates no backups.

Files:

- Core `~/.clara/shared/phone-display.json`: endpoint and dedicated token, mode 600.
- Phone `~/.config/clara-display/device.json`: token, listen address, Core callback URL, mode 600.
- Phone `~/.local/share/clara-display`: native source.
- Phone `~/.config/systemd/user/clara-display.service`: user unit, enabled at login.
- Phone `~/.local/state/clara-display`: one current state JSON, optional `current-media`, and `gallery/` with at most the current five safe images; no history.
- `/etc/udev/rules.d/99-clara-display.rules`: group-video write access only to backlight and white indicator brightness.

The service restarts on failure. Inspect `systemctl --user status clara-display` and `journalctl --user -u clara-display`; these logs do not include request content or tokens. Phosh must be logged in with `wayland-0`; this installation disables automatic screen idle/lock where those settings are writable. A display permanently powered on should have sensible brightness and ventilation.

## API and boundaries

The phone API listens only on its USB IP, port 8789. All routes require `Authorization: Bearer TOKEN` and return no-store JSON. `GET /status`; `POST /display`, `/attention`, `/audio`. The phone pulls `/api/display/gallery` from Core using its dedicated token; only the current five safe generated images and their exact bytes are accessible through this route. No arbitrary command, filesystem, URL-fetch or acknowledgement endpoint is exposed. Media bytes come from Core's ownership-aware asset resolver; The default slideshow excludes NSFW entirely; deliberately selected NSFW media requires a local tap to reveal on every selection/restart. Cues respect locally selected Quiet mode.

Core `/api/display` is an authenticated operator API (`GET` status; `POST` with action `display` or `attention`). `/api/display/open` accepts only the dedicated device token and the most recently approved opaque link ID. It launches a fixed local chat URL through `xdg-open` (flatpak-spawn host bridge under Toolbox); the service needs access to the user's desktop session. Private, archived or system sessions are rejected. The phone never receives the conversation contents.

Speech accepts only 24 kHz mono S16LE PCM, Content-Length or strictly framed chunked input. Bounded queues and a 1.5 second buffer prevent whole-clip accumulation. The response waits for actual GStreamer EOS. Local Stop closes the stream; failed or partial generation does not receive a successful playback receipt.

## Checks

```sh
python3 -m unittest discover -s apps/clara-display -p 'test_*.py'
ruff check apps/clara-display scripts/provision-clara-display.py
```

Hardware checks should use synthetic media and brief speech/cues. Never inspect private thought content to test the display. A healthy service alone does not establish rendering/playback: check its status, screen and completion receipts.

The default is a full-screen slideshow, cycling the five latest non-NSFW generated images every 10 seconds with cover cropping and a subtle pan. Chosen faces, text and media remain until explicitly replaced; they have no expiration. Videos always loop, without a loop option. Images use an 8–18% smoothly varying zoom and a slow irregular pan across both axes; words and faces drift gently too. The slideshow is the startup fallback, while attention overlays still disappear after 15 seconds. No control buttons remain on screen. Tap to acknowledge a visible notice/open its public chat, stop speech or wake the screen; long press cycles availability. Rest stays dark. Offline or an empty safe list yields a dark screen, without retaining stale images indefinitely.
