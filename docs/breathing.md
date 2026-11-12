# Clara's breathing

Breathing uses looping presets from the [sound library](sound-library.md).
The [Go sounds package](../packages/sounds/README.md) prepares its sample manifests
and validates saved-audio lookup. The retained native execution host owns player
lifecycle, expiry and foreground transitions; Core owns authenticated controls
and settings reconciliation. Core replacement retains running loops and response
waits. The [handoff record](go-sounds-breathing-handoff.md) tracks release status.
There is no breathing-generation model, provisioning script or inference worker.
Existing generated recordings remain user-owned archived media.

## Define a looping preset

In Settings → Sound library → Presets, choose **Loop until replaced** as the
**Playback mode**. A relaxed breathing preset can contain:

```text
oneOf(nose-1,nose-2,nose-3,nose-4) pause-1s
```

Each cycle makes fresh independent choices. Pauses are sample-accurate.
Referenced compressed recordings are decoded once into memory at startup;
playback uses the host's existing PulseAudio-compatible output. Every possible
cycle must fit 0.5–120 seconds. A nested preset contributes one cycle to its
parent, so compositions remain finite and ordered.

## Defaults and temporary loops

Settings → Runtime → Clara's voice → **Default breathing sound** lists looping
presets directly, including presets that have not been enabled for Clara's tool
vocabulary. Saving selects the idle default. Speech mutes the default and it
resumes afterward. Speech and breathing retain separate saved volume controls.
Existing saved-file defaults can continue playing until replaced by a library
loop; those files are not deleted.

Clara discovers enabled presets with `sound_catalog`. Calling a looping preset
alone through `play_sfx` with `sequence: "relaxed-breathing"` starts temporary background playback
and returns once it has started. Calling another looping preset replaces it.
Speech or a one-shot sound ends the temporary loop; once the foreground sound
finishes, the saved default resumes. Temporary loops expire after 30 seconds by default; set `duration` to override.
`stop_sfx` stops a foreground SFX or temporary loop and restores the saved default.
Shutdown drains the stream. Users cannot inspect, replace or stop another user's
background stream directly.

## Preview and status

**Play preset** beside the builder and **Play** in the preset list include unsaved
edits, nested presets and fresh choices. Looping browser previews render a fresh
cycle at each iteration until **Stop preview** is pressed. Browser preview uses
the browser's output; **Test on Clara's speakers** starts the loop on the host.
Stopping it restores the saved default without saving draft edits.

`GET /api/audio/breathing` reports current playback and default errors.
`DELETE /api/audio/breathing` explicitly stops background playback for that user.
The sound catalog lives in `~/.clara/users/<user>/sound-library.json`; loop
manifests live in that user's `sound-cache/`. They reference inventory-checked
recordings, contain no model weights, and are rebuilt after catalog edits.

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

Temporary breathing loops started through SFX expire after 30 seconds by default.
Call `play_sfx` with `sequence: "preset-name"` and `duration: "20s"` to override. Expiry fades back to the
saved default; speech, one-shots, a replacement loop or an explicit stop can end
the temporary state sooner. The configured default breathing itself does not expire.
