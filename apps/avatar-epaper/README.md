# Clara Avatar E-Paper

Clone of `apps/avatar-kiosk` for the Waveshare 4.26-inch e-Paper HAT on the
RPi at `192.168.1.21`.

The HTTP API intentionally matches the LCD avatar service:

- `GET /health`
- `GET /expressions`
- `GET /status`
- `POST /expression`
- `GET /text`
- `POST /text`
- `POST /text/clear`

The app also listens to Clara Core on `192.168.1.229:3000`: the activity stream
feeds the token stream panel, and `avatar.expression.changed` events keep the
e-paper expression in sync with the LCD avatar. On stream reconnect, it refreshes
the current expression through `GET /api/avatar/status`.

The rendering model is different. The app renders its own browser view
headlessly at `800x480`, captures a screenshot every `5s`, quantizes it to
4-gray pixels, compares it with the framebuffer last sent to the panel, and
sends changed rectangles to the e-paper worker. The worker dithers those rects
to the panel's partial black/white path, writes only the dirty rectangles into
panel RAM, and uses the panel partial activation path for the update.
Chromium capture is bounded to `4s`, so a stuck screenshot attempt cannot pin
the loop indefinitely. Panel updates are also bounded: the Node worker call
times out after `20s`, and the vendored Waveshare busy wait times out after
`15s`.

There are no manually defined display zones. Dirty rectangles are derived from
actual framebuffer differences and aligned to the panel byte layout.

## Run

```bash
node server.mjs
```

Default config:

- HTTP bind: `0.0.0.0:2747`
- Clara activity: `http://192.168.1.229:3000/api/activity/stream`
- Clara avatar status: `http://192.168.1.229:3000/api/avatar/status`
- local headless browser URL: `http://127.0.0.1:2747/`
- display worker: `python3 apps/avatar-epaper/epd4in26-worker.py`
- panel: Waveshare `epd4in26`, `800x480`, partial black/white updates

On startup, the first screenshot is sent once as the panel baseline because the
physical panel state is otherwise unknown. After that, updates are calculated
only from actual screenshot differences. The Python display worker starts only
when a dirty update must be sent. The e-paper browser renders only Clara's
avatar and the token stream. LCD-style expression transitions, drift, glitch
effects, heartbeat pulses, status labels, and token-grid animation are disabled
by removing those paths from the renderer and config. The app does not call the
driver's full-refresh display helpers.

## Dependencies On The Pi

The Pi needs:

- Chromium at `/usr/bin/chromium` or configured in `config.json`
- Python `Pillow`, `spidev`, and GPIO support

The current `config.json` keeps all runtime settings local to the app.
The Waveshare `epd4in26` driver is vendored under `vendor/waveshare_epd`.
