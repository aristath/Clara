# Avatar Kiosk

Clara owns the avatar kiosk app in `apps/avatar-kiosk`, but the kiosk remains a separate runtime service. Clara decides what expression to show; the kiosk renders the expression and token stream.

## Boundary

Clara is responsible for:

- expression tools exposed to the model
- deterministic avatar expression rules
- activity events that drive rule matching
- settings and persisted rule definitions

The kiosk is responsible for:

- serving the browser display
- rendering expression sprites
- exposing `/health`, `/expression`, `/status`, `/expressions`, `/text`, and `/text/events`
- visual effects, frame snapping, drift, glitches, and token-stream display

The runtime boundary is HTTP. Clara's default avatar URL is `http://127.0.0.1:2747`.

## Development

```sh
npm run avatar:check
npm run avatar:start
```

`avatar:check` validates the kiosk JavaScript and expression asset manifests. `avatar:start` runs the kiosk HTTP server directly from `apps/avatar-kiosk/server.mjs`.

## Service

The user service template is `systemd/clara-avatar.service`.

It runs:

```sh
/home/aristath/clara/apps/avatar-kiosk/kiosk.sh
```

The launcher starts `server.mjs`, waits for `/health`, then opens Chromium against `http://127.0.0.1:2747` with the configured display position and window size. The unit uses `PartOf=clara.service`, so restarting Clara also restarts the kiosk and lets it pick up repo updates after Clara's deploy step.

## Configuration

The kiosk reads `apps/avatar-kiosk/config.json` at boot. Important values:

- `port`: kiosk HTTP port, default `2747`
- `host`: bind host, default `127.0.0.1`
- `theme`: expression directory under `images/expressions`
- `assistantActivityUrl`: Clara activity SSE endpoint for token-stream mirroring
- `controlToken`: optional write token for non-loopback hosts

Clara reads these environment variables for the client side of the boundary:

- `CLARA_AVATAR_BASE_URL`: avatar service URL, default `http://127.0.0.1:2747`
- `CLARA_AVATAR_TOKEN`: optional bearer token sent to the kiosk
- `CLARA_AVATAR_TIMEOUT_MS`: request timeout, default `3000`

## Operational Shape

Keep the kiosk's HTTP API stable. It is Clara's display peripheral contract.

Do not move expression policy into the kiosk. Policy lives in Clara, where the model tools, activity events, and avatar rules already exist.
