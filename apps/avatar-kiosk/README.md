# Clara Avatar Kiosk

Node.js HTTP server plus browser renderer for displaying Clara's avatar expressions on a kiosk display.

This app is owned by the Clara repo as `apps/avatar-kiosk`, but it intentionally remains a separate runtime service. Clara controls expression policy and calls this service over HTTP; the kiosk owns rendering, expression assets, and the token-stream display.

## Run

```bash
node server.mjs
```

By default the server listens on `127.0.0.1:2747`. Open `http://127.0.0.1:2747` in the kiosk browser.

For the Raspberry Pi user service, `kiosk.sh` starts the server, waits for `/health`, and opens Chromium against the local kiosk URL.

## API

### Set Expression

```http
POST /expression
Content-Type: application/json

{ "expression": "happy", "value": 0.7 }
```

- `expression`: name of a `.png` file in `images/expressions/{theme}/`
- `value`: either a scalar number from `0` to `1`, or a two-number range `[min,max]`

Scalar values map to a single frame:

| Value | Meaning                         |
| ----- | ------------------------------- |
| `0`   | first / lowest-intensity frame  |
| `0.5` | middle frame                    |
| `1`   | final / highest-intensity frame |

Range values let Clara describe uncertainty or a changing state. The renderer maps both ends to frames, then animates back and forth inside that frame band.

Range example:

```json
{ "expression": "tired", "value": [0.3, 0.7] }
```

This means roughly “between 30% and 70% tired”. Reversed ranges are accepted and normalized by the server.

Response:

```json
{
  "ok": true,
  "expression": "tired",
  "value": [0.3, 0.7],
  "revision": 12
}
```

`revision` is monotonically increased for each accepted expression update.

### Current Status

```http
GET /status
```

Returns the current state. `value` may be either a scalar or a range.

```json
{
  "expression": "tired",
  "value": [0.3, 0.7],
  "revision": 12
}
```

The browser polls this endpoint and ignores stale revisions.

### Health

```http
GET /health
```

Returns service liveness and loaded asset summary.

```json
{
  "ok": true,
  "service": "clara-avatar-kiosk",
  "theme": "dark",
  "expressions": 60,
  "revision": 12,
  "textRevision": 44
}
```

### Available Expressions

```http
GET /expressions
```

Returns a JSON object keyed by expression name. Each value is a direct usage note for Clara from the matching `.txt` file in the current theme's expression directory.

Example shape:

```json
{
  "angry": "Starts as a controlled scowl, builds through tighter brows and clenched anger, and only the highest values become open yelling. Use it for anger at any intensity; reserve high values for shouting-level fury.",
  "tired": "Heavy eyelids and low energy build into fully worn-out exhaustion. Use it for fatigue, depleted attention, late-night softness, or needing rest."
}
```

Clara can use this endpoint to discover the available expression names and decide which expression fits a message before calling `POST /expression`.

### Token Stream

```http
POST /text
Content-Type: application/json

{ "mode": "append", "kind": "chat", "text": "Hello" }
```

- `mode`: `"replace"`, `"append"`, or `"clear"`. If omitted, text is replaced.
- `kind`: `"chat"`, `"user"`, `"reasoning"`, `"task"`, `"tool"`, or `"status"`.
- `text`: token or full text content.
- `title`: optional stream title shown above the text.

Text is parsed as GitHub-flavored Markdown in the browser and sanitized before rendering. Raw Markdown markers are not shown unless they are inside code spans or code blocks.

Append tokens:

```json
{ "mode": "append", "kind": "chat", "text": " world" }
```

Replace with structured segments:

```json
{
  "segments": [
    { "kind": "user", "text": "Question\n" },
    { "kind": "chat", "text": "Answer" }
  ]
}
```

Clear the stream:

```http
POST /text/clear
```

Read current stream state:

```http
GET /text
```

The browser receives live token updates from `GET /text/events` and falls back to polling `GET /text` if events disconnect.

When `activityBridgeEnabled` is true, Clara activity events from `claraActivityUrl` are appended automatically. `chat.user.message` renders as `user`; `llm.token` renders as `chat` or `reasoning` based on its channel; tool and task events render as `tool`, `task`, or `status`.

### Dashboard Status

```http
GET /dashboard
```

Returns the current dashboard state — status bar and pulse stream feeding the neuron panel above Clara's avatar.

```json
{
  "status": "thinking",
  "tool": "",
  "taskName": "soul-update",
  "stepLabel": "analyze-reactions",
  "pulses": [{ "id": 42, "kind": "reasoning", "expiresAt": 1716000002000 }],
  "lastHeartbeatAt": 1716000000000,
  "revision": 5
}
```

- `status`: `"idle"`, `"thinking"`, `"tool"`, `"task"`, `"success"`, `"error"`
- `tool`: current tool name (when status is `"tool"`)
- `taskName`: current task name (when a task is running)
- `stepLabel`: current step label (when a task step is running)
- `pulses`: array of recent token-activity pulses, each with `id` (monotonic), `kind` (`"chat"` | `"user"` | `"reasoning"` | `"tool"` | `"task"` | `"status"`), and `expiresAt` (ms). The browser fires each new pulse exactly once into the neuron panel.
- `lastHeartbeatAt`: timestamp of last heartbeat event (0 if none received)

```http
GET /dashboard/events
```

SSE stream pushing dashboard state updates. The browser subscribes and falls back to polling `GET /dashboard` if events disconnect.

```http
GET /vitals
```

Latest cluster vitals, aggregated by the kiosk server from each `vitalsTargets` device's `device-metrics` exposer.

```json
[{ "name": "pi", "cpu": 12.4, "mem": 38.1, "temp": 47.8, "ok": true, "updatedAt": 1716000000000 }]
```

Unreachable devices keep their last shape with `ok: false`. The browser polls this every `vitalsPollMs` and renders a per-device readout (temp · cpu% · mem%) below the avatar, with temperature colour-coded (green < 60°, amber < 75°, red ≥ 75°).

The dashboard renders above Clara's avatar: a status bar with a heartbeat indicator and colored status spans, and a neuron panel where each incoming pulse fires a coloured edge between two nearby nodes (white for chat/user, amber for reasoning, green for tool, red for task/status). Nothing is permanently drawn — nodes only become visible when they fire and fade within ~600ms, both to keep the panel feeling alive and as deliberate burn-in protection. The heart animates one lub-dub sequence only when a real `system.heartbeat` activity event arrives; if heartbeats go stale (>12s), the indicator is hidden.

## Config

`config.json`:

| Key                             | Type        | Default                                       | Description                                                                                         |
| ------------------------------- | ----------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `port`                          | number      | `2747`                                        | HTTP server port                                                                                    |
| `host`                          | string      | `"127.0.0.1"`                                 | Bind host                                                                                           |
| `theme`                         | string      | `"dark"`                                      | Expression image directory                                                                          |
| `maskColor`                     | string      | `"#000000"`                                   | Page and avatar background color                                                                    |
| `maxBodyBytes`                  | number      | `65536`                                       | Maximum JSON POST size                                                                              |
| `controlToken`                  | string      | `""`                                          | Optional bearer or `X-Clara-Avatar-Token` token for `POST /expression`                              |
| `switchMs`                      | number      | `400`                                         | In-place film-splice expression switch duration                                                     |
| `switchTimingFunction`          | string      | `"ease-in-out"`                               | CSS timing function for expression switches                                                         |
| `switchSplicePercent`           | `[min,max]` | `[1.9,7.6]`                                   | Vertical misregistration range for in-place expression switches, as % of one frame's visible height |
| `snapScrollMs`                  | number      | `50`                                          | Per-frame vertical snap duration                                                                    |
| `snapTimingFunction`            | string      | `"ease-in-out"`                               | CSS timing function for frame snaps                                                                 |
| `snapHoldMs`                    | number      | `120`                                         | Hold between vertical frame snaps                                                                   |
| `pollIntervalMs`                | number      | `500`                                         | Browser polling interval                                                                            |
| `glitchIntervalMs`              | `[min,max]` | `[20,60]`                                     | Delay between glitch flashes                                                                        |
| `glitchDurationMs`              | `[min,max]` | `[20,50]`                                     | Glitch flash duration                                                                               |
| `glitchForceHorizontal`         | boolean     | `true`                                        | Use horizontal glitch strips                                                                        |
| `glitchForceVertical`           | boolean     | `false`                                       | Use vertical glitch strips                                                                          |
| `glitchDiffPercent`             | `[min,max]` | `[4.8,28.6]`                                  | Random strip thickness range, as % of container dimension                                           |
| `glitchRandomEmotion`           | boolean     | `false`                                       | Pick glitches from any cached expression                                                            |
| `driftEnabled`                  | boolean     | `true`                                        | Enable occasional vertical film slip                                                                |
| `driftIntervalMs`               | `[min,max]` | `[3500,12000]`                                | Delay between vertical slip events                                                                  |
| `driftPercent`                  | `[min,max]` | `[0.24,71.4]`                                 | Vertical slip intensity as % of one frame's visible height                                          |
| `driftDurationMs`               | `[min,max]` | `[80,180]`                                    | Time to slip vertically out of alignment                                                            |
| `driftTimingFunction`           | string      | `"cubic-bezier(.16, 1, .3, 1)"`               | CSS timing function for vertical slip                                                               |
| `driftHoldMs`                   | `[min,max]` | `[40,160]`                                    | Time to hold the vertical offset before returning                                                   |
| `driftReturnMs`                 | `[min,max]` | `[120,280]`                                   | Time to settle vertically back into alignment                                                       |
| `driftReturnTimingFunction`     | string      | `"cubic-bezier(.45, 0, .2, 1)"`               | CSS timing function for vertical settling                                                           |
| `horizontalDriftEnabled`        | boolean     | `true`                                        | Enable constant random horizontal film wander                                                       |
| `horizontalDriftIntervalMs`     | `[min,max]` | `[45,220]`                                    | Delay before picking the next horizontal offset                                                     |
| `horizontalDriftPercent`        | `[min,max]` | `[0.24,1.2]`                                  | Horizontal drift intensity as % of container width                                                  |
| `horizontalDriftDurationMs`     | `[min,max]` | `[20,70]`                                     | Time to move to the next horizontal offset                                                          |
| `horizontalDriftTimingFunction` | string      | `"cubic-bezier(.2, 0, 0, 1)"`                 | CSS timing function for horizontal drift                                                            |
| `textPollIntervalMs`            | number      | `500`                                         | Browser fallback polling interval for the token stream                                              |
| `activityBridgeEnabled`         | boolean     | `true`                                        | Append Clara activity SSE events into the token stream                                              |
| `claraActivityUrl`              | string      | `"http://127.0.0.1:3000/api/activity/stream"` | Clara activity SSE URL used when the bridge is enabled                                              |
| `vitalsPollMs`                  | number      | `4000`                                        | Interval for polling each device-metrics exposer                                                    |
| `vitalsTargets`                 | array       | —                                             | `[{name, url}]` cluster devices whose `/metrics` are aggregated into `/vitals`                      |

If `host` is not loopback, `controlToken` is required.

Numeric timing and intensity values are used directly. Setting a transition duration to `0` makes that phase immediate. Timing-function strings are passed directly into CSS.

## Runtime

- Server validates config at boot and only serves `index.html`, `renderer.js`, vendored Markdown/sanitizer scripts, bundled Doto fonts, and current-theme expression PNGs.
- Browser polling uses `/status` revisions so late image loads cannot overwrite newer states.
- The page uses the CRT client's two-column display pattern: avatar on the left, token stream on the right.
- The token stream renders sanitized Markdown using vendored `marked` and `DOMPurify` browser builds.
- Expression changes snap frame-by-frame, then switch in place with a short film-splice opacity/background-position transition. Range values continue snapping back and forth inside the requested frame band, with the range endpoints held for `10x` to `40x` the normal snap hold time.
- A third overlay div renders short clipped glitch flashes from cached images.
- Vertical film drift occasionally offsets the main image divs' `background-position-y` (in %), then returns to center.
- Horizontal film drift independently and repeatedly translates the main image divs (`transform: translateX(<percent>)`) to random nearby positions.
