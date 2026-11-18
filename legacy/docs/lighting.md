# Case lighting

Clara controls her case LEDs with `control_lighting`, discovered through `tools_list({"group":"lighting"})`.
She may choose the lighting for self-expression, mood or feedback. No skill,
shell command, periodic model call or foreground chat is needed for playback.

The live mapping was physically confirmed on 2026-10-21: two ARCTIC P14 PWM PST
A-RGB fans, 24 independently addressable LEDs on the ASUS ROG STRIX B650E-I
GAMING WIFI's `Addressable RGB Header 1`. Positions 0–11 are the top fan;
12–23 are the bottom fan. RGB hex `000000` turns an LED off.

## Animation controls

Choose an effect, its palette, and its rate directly:

```json
{ "animation": { "type": "heartbeat", "colors": ["#000000", "#aaaaaa"], "rate": 90 } }
```

For **heartbeat, rate is complete heartbeats per minute (BPM)**. Each heartbeat
contains the paired “lub-dub” pulse. `rate: 90` therefore means 90 paired beats
per minute, each lasting about 667 ms. `colors` is `[background, pulse]`, so this
example breathes grey pulses from black on both fans. A single color uses black
as its background. The second pulse is softer than the first.

For `breathe`, rate means complete breaths per minute. For `aurora`, `rainbow`
and `sunrise`, it means complete effect cycles per minute. Omit `rate` or
`colors` to use the effect's original cadence or palette. Aurora drifts through
its ordered palette between the fans; rainbow distributes and moves the palette
across all LEDs; sunrise transitions through its palette once. `repeat: 0` loops
until stopped/replaced; a positive integer limits the number of complete cycles.
Sunrise defaults to one cycle, and the other effects loop by default.

Additional `control_lighting` calls:

```json
{"animation":{"type":"breathe","colors":["#000000","#ffffff"],"rate":12}}
{"animation":{"type":"aurora","colors":["#208090","#7040a0"],"rate":5}}
{"target":"top","animation":{"type":"heartbeat","colors":["#000000","#ff4060"],"rate":75}}
{"color":"#aaaaaa","transition_ms":1000}
{"colors":["#ff8800","#0088ff"]}
{"action":"stop"}
{"action":"off"}
{}
```

`target` defaults to `all`; selecting `top` or `bottom` preserves the other fan's
current colors throughout playback. Direct `colors` use the spatial 1/2/24 LED
mapping below; `animation.colors` is the effect palette. Empty arguments or
`action: "status"` return current colors, playback parameters and errors. Supply
exactly one of `animation`, `color`, `colors`, or `action`. Direct color changes
accept `transition_ms` and `easing`; animation timing uses `animation.rate`.

Playback samples an absolute monotonic timeline, so timer and write delays do
not accumulate into a slower heartbeat. Rendering has a roughly 20 fps cadence;
finite transitions also send their exact final frame.

## Direct control

```json
{"tool":"led_set","color":"b48ead","transition_ms":2000}
{"tool":"led_set","color":"0088ff","target":"bottom","transition_ms":1000}
{"tool":"led_set","colors":["ff8800","0088ff"]}
{"tool":"led_status"}
```

Supply exactly one of `color` or `colors`. `target` defaults to `all`; with
`color`, `top` or `bottom` preserves the other fan's current frame. `colors`
accepts 1 value for both fans, 2 for top/bottom, or 24 for individual LEDs.
`transition_ms` defaults to 0. Easing supports `smooth` (default), `linear`,
`ease-in`, and `ease-out`. A new write replaces current playback.

## Reusable animations

`led_animations` lists built-in and saved programs. With `name`, it returns
the complete editable definition. Built-ins are `breathe` (amber breathing),
`aurora` (teal/violet drift), `rainbow`, `heartbeat`, and `sunrise`
(a single warm transition). All except sunrise loop by default.

```json
{"tool":"led_animation_play","name":"aurora"}
{"tool":"led_animation_play","name":"heartbeat","repeat":3}
{"tool":"led_stop"}
{"tool":"led_stop","off":true}
```

`led_stop` holds the last frame; `off=true` also sets the LEDs to black.

Clara can write arbitrary programs with `led_animation_save`:

```json
{
  "name": "my-colors",
  "description": "A slow exchange of warm and cool colors between my fans",
  "repeat": 0,
  "steps": [
    { "colors": ["b48ead", "88c0d0"], "fade_ms": 2500, "hold_ms": 500 },
    { "colors": ["88c0d0", "b48ead"], "fade_ms": 2500, "hold_ms": 500 }
  ]
}
```

Each step fades from the previous frame to its `colors`, then holds the target.
The first fade starts from the current hardware frame. Color arrays use the
same 1/2/24 mapping as direct writes. `fade_ms` and `hold_ms` default to 0.
`repeat=1` plays once, positive integers repeat that many times, and `0` loops
until stopped or replaced. Loops fade from the last frame back into the first.
Provide `steps` instead of `name` to `led_animation_play` for an unsaved program.
Saving changes the library, never the active playback. Saved definitions live
under `~/.clara/lighting/animations/` and survive service restarts; updating the
same name replaces its saved definition, including a local override of a built-in.

## Runtime ownership and verification

The [Go lighting package](../packages/lighting/README.md) owns animations, saved
definitions, OpenRGB communication and playback. Core retains tool interfaces and invocation receipts; the retained native
execution host owns playback and shutdown.

One server-owned controller serializes playback changes across chat, autonomy
and playbooks. Playback continues after the initiating tool call returns.
Finite animations hold their final frame. Service shutdown stops rendering;
saved definitions remain and the LEDs hold their most recently displayed frame.
Effects render at roughly 20 changed frames per second. Tiny authored
durations are limited by that cadence.

The backend connects to the existing boot-enabled OpenRGB SDK on
`127.0.0.1:6742`, using protocol 3. It locates the motherboard/header by identity,
configures 24 LEDs when necessary, and targets only that header. Fan speed and
GPU lighting are separate. No startup connection or color change is made until
a tool requests it.

A start receipt verifies the first SDK frame. `led_status` reports connectivity,
current colors, playback state and subsequent errors. Finite playback also
checks the final SDK frame. This is commanded-state verification; it does not
optically inspect the fans. SDK failures stop playback and appear in
`last_error`; a later explicit command can reconnect.

Replacing Core detaches its observers while the retained native execution host
continues the original animation timeline. Stopping the full execution host stops
rendering and holds the last frame; a fresh host does not replay old commands.

`led_animations` reports damaged or observed missing saved files in `diagnostics`,
while healthy programs remain available. A damaged saved override stays
unavailable until repaired; it is not silently replaced by a built-in. Reads
preserve the saved files, and unavailable storage cannot become an empty library.

Implementation: [tools](../packages/core/domains/tool_lighting.go),
[native application](../packages/lighting/application.go), and the
[native package](../packages/lighting/README.md).
