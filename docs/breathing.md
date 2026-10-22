# Clara's breathing

For labeled sample-based breathing and other vocal sounds, use the
[vocal sound library](sound-library.md). Enabled sound presets can also be
selected as the default idle breathing sound; they require no model.

Breathing is a continuous host audio stream assembled from reusable WAV presets.
The LAION model runs only when a requested preset is missing. It runs on CPU in a
separate process with a 4-bit NF4 transformer, then exits before playback begins.
Cached playback uses a small Python/PulseAudio process, with no model or GPU allocation.
Clara's existing speech and recognition models are independent.

## Tools

- `start_breathing`: requires `description`, for example `calm slow breathing`.
  Optional `cycles` requests at least 1–4 inhale/exhale takes, default 3, when
  generating a new preset. Every new preset contains at least **15 seconds**;
  additional fresh takes are generated when necessary to reach that minimum.
  Optional `volume` is a gain multiplier 0–1, default 1, applied to the saved breathing volume.
  The stream continues for two minutes after playback starts, then returns to the saved default (or silence if Off). Generation time does not count toward the two minutes; speech pauses do. Starting another preset resets the timer and replaces
  the current user's stream; another user cannot take it over.
- `stop_breathing`: pauses playback for two minutes and cancels the current user's pending generation, then returns to the configured default.
  Saved presets remain available.
- `breathing_presets`: lists the current user's presets and playback/generation status.

Presets live in `~/.clara/users/<user>/breathing-presets/`, outside chat attachments.
For `calm slow breathing`, the normal filename is `calm-slow-breathing.wav`, with
matching JSON metadata. Unicode normalization, case, and whitespace differences
reuse the same preset. Different descriptions that collide on a filename get a
hash suffix. Changing volume or requested cycles never regenerates an existing
preset. Valid older presets shorter than 15 seconds are upgraded on their next start;
their files remain intact if generation fails. Use a different description to
deliberately create a distinct performance.
Cache corruption is reported instead of silently spending inference to replace it.

Generation is serialized across users and processes. Failed/cancelled work is not
published. A crash can leave `~/clara-breathing/generation.lock`; verify no generation
worker is running before removing that admission lock. Model downloads happen during
provisioning only; request-time inference is offline and has a one-hour deadline.

The worker requests one inhale/exhale performance at a time and assembles distinct
takes until both the cycle preference and the 15-second minimum are met. It does not
repeat short takes or pad the preset with silence to meet the minimum.
A multi-cycle prompt alone can end after a single brief
burst. There is no native cycle counter, so anatomical completeness, timing, or voice
identity is not guaranteed. Generation has a budget of 64 attempts, including rejected
silent or invalid takes; exhausting it fails without publishing a short preset. The worker trims
outer silence using energy windows, preserves headroom, and fades the seam endpoints.
These are acoustic heuristics, not anatomical inhale/exhale detection. First generated
presets should be listened to before relying on their performance quality.

### Calls and outcomes

Discover these tools with `tool_search`. Start/stop default to async; preset
listing defaults to wait. Start/stop return an initial `data.job_id`, so inspect
or wait for that job before claiming playback changed. A start call is
`start_breathing({"description":"calm slow breathing","cycles":3,"volume":0.5})`.
Descriptions must be nonempty and at most 500 characters. `cycles` is an integer
1–4; `volume` is a multiplier, so `0.5` halves the saved gain rather than setting
50% absolute host volume. `stop_breathing({})` and `breathing_presets({})` take
no arguments. Preset listing returns JSON text containing `presets` and `status`;
it is not a structured `data.presets` tool result.

A start can take time when inference is necessary; inspect any accepted tool
job through [tool jobs](tool-jobs.md) without submitting another start. A completed
start returns preset information, `cached`, and playback status in `data`.
If the preset was saved but playback failed, the tool returns `ok:false` with
`playing:false`; retrying that same description reuses the saved audio. The
playback happens on Clara's host speakers, not as a browser audio attachment.

## Playback and listening

Settings → Runtime → Clara's voice has separate **Speech volume** and **Breathing volume**
controls (0–100%). Defaults are 100% speech and 25% breathing. Save applies the gains
to current host playback and subsequent clips; no audio is regenerated.
The **Default breathing sound** dropdown lists the current user's saved presets of
at least 15 seconds and includes **Off**. Saving a selection starts idle playback;
the configured default also starts when Clara starts. It never invokes inference.
An explicit `start_breathing` choice takes precedence for two minutes, then the latest saved default resumes without inference. It never changes the saved default. Tool-requested silence from
`stop_breathing` also lasts two minutes. An explicit stop from the audio API remains stopped until another start, a changed default selection, or the next application start. Default selection is a
user preference; the two gains apply to the host's physical audio output.

Playback uses the selected **Clara audio output**. Explicit unavailable devices fail
without switching speakers. Foreground host speech temporarily mutes breathing and
pauses its playhead; it resumes afterward, including when speech fails or is stopped.
The speech path signals breathing before opening its player and drains the brief audio
buffer. Background breathing does not activate
the speech playback gate, so it does not permanently pause microphone listening.
Keep volume low enough that the microphone does not hear it as speech; this change
does not introduce acoustic echo cancellation. Browser attachment playback uses the
browser's own controls; these mix settings apply to Clara's host output. Linux
parent-death protection and application shutdown cleanup prevent orphan audio players.

The web chat composer has live playback and microphone meters immediately left of
the attachment button, identified by speaker and microphone icons. Each has ten
rectangular LEDs in a vertical column, with green at the bottom,
yellow in the middle, and red at the top as the actual signal approaches full scale.
The playback meter covers host speech, breathing, test sounds, and audio attachments
played in the browser. Silence leaves every LED dark. Its host monitors read only
the current user's Clara playback streams. Only numeric peak levels are streamed
to the browser. Host output monitor readers stop when the chat is hidden or closed.
The microphone meter measures existing listening and recording PCM, without opening
another microphone stream. It goes dark when capture stops, including when listening
is paused, and shows only the current user's input. Neither meter adds inference.

`GET /api/audio/breathing` returns owner-scoped status and presets.
`DELETE /api/audio/breathing` stops the current user's stream/pending generation.
`GET /api/audio/level` streams authenticated, user-scoped peak levels as SSE.
`GET /api/audio/input-level` streams authenticated, user-scoped microphone levels as SSE.
These routes use Clara's existing authentication. Presets are not public files.

## Provisioning

Run inside the existing Clara container on `clara.local`:

```sh
podman exec --user aristath --env HOME=/var/home/aristath clara \
  bash /var/home/aristath/clara/scripts/provision-clara-breathing.sh
```

This installs `~/clara-breathing/.venv`, the pinned LAION v2 model, its audio codec,
and eight breathing/sigh/moan adapters. It does not alter TTS/ASR environments,
drivers, services, or start playback. CPU-only PyTorch prevents CUDA/XPU inference.
The codec uses BF16 CPU weights to reduce RAM, with its quantizer retaining FP32.
The first CPU verification observed roughly 17 GiB of process memory during generation;
zero VRAM does not mean low RAM. The worker exits and releases that allocation before
loop playback. Duration instructions alone did not yield long, slow cycles, so the
worker assembles additional generated performances to enforce the minimum length.
The updated CPU verification produced a 16.00-second WAV from 11 fresh takes.

Pinned upstreams: [LAION voice-acting model](https://huggingface.co/laion/moss-tts-local-transformer-4.55b-voice-acting-v2),
[vocal-burst adapters](https://huggingface.co/laion/vocal-burst-lora-adapters) (CC-BY-4.0),
and [MOSS audio codec](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-v2).

Environment variables:

- `CLARA_BREATHING_ROOT`: runtime/model directory, default `~/clara-breathing`.
- `CLARA_BREATHING_THREADS`: CPU inference threads, 1–16, default 4.
- `CLARA_BREATHING_VOICE`: fixed voice description used when generating new presets.

The generated WAV is mono, 48 kHz PCM16. Presets persist with pinned model revision,
adapter, requested cycles, generated take count, actual duration, and creation time. Updating models does
not replace previously generated presets.

## Jabra SPEAK 510 output recovery

If the player is running but audio is silent and PipeWire repeatedly logs
`snd_pcm_avail after recover: Broken pipe`, inspect the ALSA playback status.
On `clara.local`, playback immediately entered `XRUN` with the default 128-sample
headroom. Direct ALSA playback worked. Setting the Jabra output's headroom to 2048
samples restored continuous breathing and nonzero live playback levels.

Install the targeted WirePlumber drop-in on the host, as the service owner:

```sh
install -Dm644 scripts/wireplumber/70-clara-jabra-playback.conf \
  "$HOME/.config/wireplumber/wireplumber.conf.d/70-clara-jabra-playback.conf"
systemctl --user stop clara.service
systemctl --user restart wireplumber.service
systemctl --user start clara.service
```

The rule adds about 43 ms of hardware buffering at 48 kHz and affects only Jabra
SPEAK 510 analog output. It does not change microphone settings or either mix volume.
See [WirePlumber's ALSA buffer documentation](https://pipewire.pages.freedesktop.org/wireplumber/daemon/configuration/alsa.html#alsa-buffer-properties).

The web composer's listening pause is saved per chat in this browser and restored
before the first voice-focus claim on reload. Resuming clears that saved pause.
