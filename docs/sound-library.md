# Vocal sound library

Settings → Sound library manages whole vocal recordings and reusable sequence
presets. The bundled recordings are in `data/female-sounds/`, preserving their
folder structure. They come from NOX SOUND's
[Voices – Essentials](https://nox-sound-design.itch.io/essentials-series-sfx-nox-sound),
released under CC0, and have been converted to mono 48 kHz Ogg Opus.

Catalog persistence, sequence resolution, rendering and loop preparation are owned
by the [Go sounds package](../packages/sounds/README.md). TypeScript keeps the
editor/HTTP interfaces and live playback coordination. The existing catalog,
recording IDs, revision hashes and audio formats remain unchanged. Catalog writes
retain newer edits and report unavailable storage without replacing it with an
empty library; interrupted native work retries its prepared operation.

## Label recordings

Browse or filter by folder, performer, filename, callable name or description.
Enable **Only unused in presets** to find recordings that are not referenced by
any preset. References in unavailable presets, nested presets, every alternative
in random choices, and unsaved edits all count. All recordings sharing a referenced callable
name count as used. Combine this with the other filters to narrow the list; the
count shows how many recordings match.
The audio player previews the complete original recording. There is no trimming
or region editor; an existing recorded sequence is one playable sound.

Give each recording a lowercase, hyphenated **Callable name**, a description and
a performer. Names begin with a letter and can contain letters, digits and
hyphens; `pause-` is reserved for pauses. **Available to Clara** controls whether
Clara can discover or request the name directly. Presets can use recordings and
other presets regardless of this checkbox, so their components can stay private.
New recordings are unavailable for direct calls until enabled. V1/V2 performer
labels come from the filenames and remain editable.

Multiple recordings can share a callable name to form alternative takes.
Direct playback randomly selects among matching enabled recordings; inside a
preset, all matching recordings are eligible. Playback avoids immediate
repeats within one performance when alternatives exist. Use distinct names or
only group the same performer to preserve voice consistency. Recording preview
plays the exact selected file.

**Save sound library** saves labels and presets separately from the other
Settings form. An outdated revision is rejected so concurrent edits cannot
silently overwrite each other. **Reload library** retrieves the current revision.
Names are references: update dependent presets when changing a callable name.

## Compose presets

Under **Presets**, create a name and description, then build the sequence with
searchable tags. Start typing any part of a callable name, filename, folder or
description (for example, `nose`) and select a matching recording or preset.
Each selection adds a step; the same sound can appear more than once. Remove a
tag with its remove button, or press Backspace in the empty search field to
remove the last step. Use **Insert 1s pause**, or type `pause-500ms` / `pause-2s`
and select it for a custom pause. Arrow keys and Enter also select suggestions.

Use **Add random choice** to select two or more recordings or presets. They
become one **One of** tag: exactly one alternative is selected with equal
probability whenever that step is rendered for a new playback. Click the tag to
edit its alternatives. For example, a preset named `laughter` can contain:

```text
oneOf(laughter-1,laughter-2,laughter-3)
```

Clara can then call `<sfx>laughter</sfx>`. Choices can appear anywhere in a
sequence, and can reference other presets. Each occurrence makes a separate
draw; consecutive plays may choose the same alternative. Every alternative is
validated before playback, including branches that are not selected. Available
presets can contain private alternatives. Use commas without spaces
inside `oneOf(...)`; pauses remain separate sequence steps.

The resulting sequence uses the same syntax as inline SFX, for example:

```text
laugh pause-1s clean-throat-hard pause-500ms laugh-hard pause-100ms chuckle
```

Use exact callable names, separated by whitespace. Pauses accept whole
milliseconds or decimal seconds, such as `pause-500ms`, `pause-1s` or
`pause-1.5s`. Each recording finishes before the following pause begins.
Presets can reference other presets; circular references, missing names and
recording/preset name collisions are rejected before playback. Only names called
directly by Clara must be available. A complete performance must fit the existing
three-minute foreground playback window.

**Play preset** sits beside the sequence builder and plays the complete composite,
including nested presets, pauses, `oneOf` choices and unsaved edits. Each preset
in the list also has a **Play** button that selects and previews it immediately.
Other unfinished preset sequences do not block this preview. The player includes
seeking, repeat, stop and a timeline highlighting each playing step.
Set **Playback mode** to **One-shot** or **Loop until replaced**. Looping presets
are offered as default breathing sounds in Settings. Every loop cycle makes fresh
`oneOf` and take selections. Browser **Repeat preview** also renders a fresh cycle
each time, until stopped. Host loops decode the referenced samples once and choose
new sequences without rendering or inference between cycles. Temporary host breathing
loops expire after **30 seconds**, starting when playback is ready. Override with
`<sfx duration="20s">fast-nose-breathing</sfx>` or `play_sfx`
`duration: "20s"`; positive seconds and milliseconds (including `1.5s`) are accepted.
On expiry, the temporary loop fades out over 300 ms and saved default breathing
fades in. Speech or a one-shot cancels the temporary state and restores default
breathing afterward. A replacement loop receives its own deadline; `stop_sfx`
returns to default immediately. These durations do not truncate one-shots, and
the configured default breathing has no expiry. **Stop preview** stops playback or cancels preparation.
The individual step buttons seek within the preview. The editor offers searchable
name insertion and a pause insertion button. A blank or invalid preset must be
completed before saving the catalog.

**Test on Clara's speakers** also includes unsaved edits and performs the
sequence on the selected host output; **Stop host playback** uses an owner-scoped
stop action, including preparation still in progress. Host sound effects share the speech volume, foreground reservation,
microphone gate and breathing pause/resume behavior. Browser preview uses the
browser's output and volume controls.

A saved looping sound preset also appears in Runtime → Clara's voice →
**Default breathing sound**, even when disabled in Clara's callable vocabulary. Saving that selection uses the preset as an idle
loop; it runs no neural inference. A default loop cycle must fit the existing
breathing player's 0.5–120-second range. Speech and foreground SFX pause the loop.
Updating the sound library refreshes an active sample-based default. The previous breathing-generation model has been retired; archived audio remains
available in the media library.

## Clara's inline action

The foreground context's `{{SOUND_CATALOG}}` placeholder automatically supplies
enabled preset names, descriptions and looping flags beside the inline-action
guidance. Clara can choose a preset directly without a discovery call. Saving
edits refreshes that list on the next model request. The prompt omits sequences
and recording filenames. Custom context overrides need to include the placeholder;
see [context templates](context.md#sound_catalog).

Discover `sound_catalog` for detailed sequences and separately enabled recordings.
Clara can then write:

```xml
<sfx>laugh pause-1s clean-throat-hard pause-500ms chuckle</sfx>
```

Or call a saved preset by name:

```xml
<sfx>relaxed-breathing</sfx>
```

Multiple `<sfx>` elements in one response play in their authored order. Each
one-shot finishes before the next starts. A looping preset keeps its configured
duration before the following element starts; explicit stops, speech and manual
replacements can end it sooner. A new response can replace the previous response's
breathing state as usual. The last loop returns to default breathing on expiry.

The shared inline-action system maps this hidden body to `play_sfx`. Playback
validates the complete sequence, snapshots the chosen recordings and renders
sample-accurate silence before starting host playback. `play_sfx` waits for the
one-shot performance to finish before returning its completed receipt. For a looping preset called alone, completion
confirms startup; the loop continues independently until its duration expires or it is replaced. Inspect the
existing job instead of requesting it again.
Chat renders a saved `<sfx>` action as a text-sized amber **▶** inline in the response. Clicking it
recreates the saved sequence and duration on **Clara's selected speakers**, with
fresh random choices. It uses the current library; renamed or deleted references
report the error on hover and to assistive technology. Automatic playback of a new action remains unchanged.
Opening or reloading history never plays sounds. Replay waits while the original
action is pending, preserving its automatic playback. Each manual replay has its own
**Stop** control; stopping it or leaving the chat cannot cancel a later automatic
sound or replacement loop. Loop replay ends on expiry or foreground replacement,
then returns to default breathing. The sound name and original receipt are available on hover; playback shows **■**
in the same place. Replays do not add or change chat history.

Concurrent foreground audio is rejected by the existing playback reservation.
The supplied `sfx` definition installs on startup only once; an existing standard SFX binding receives
the duration property additively, preserving custom fields and archiving its
previous revision. Later edits and deliberate deletion of `~/.clara/shortcodes/sfx.json` are preserved. Ordinary
inline-action permissions and quoted/history protections apply. See
[inline actions](shortcodes.md).

## Storage and API

Recordings are shared, read-only application assets. Each user's labels and
presets live in `~/.clara/users/<user>/sound-library.json`, outside the checkout.
Loop manifests are stored under that user's `sound-cache/` and their referenced
Ogg Opus samples are decoded once into memory by the loop player; foreground
temporary WAVs are removed after success, failure or cancellation. Library
editing and playback need no model. Rendering requires `ffmpeg`, and host
playback requires the same PulseAudio-compatible tools as speech.

Authenticated routes:

- `GET /api/audio/sounds`: inventory and the user's catalog revision.
- `PUT /api/audio/sounds`: atomically save a complete catalog with its revision.
- `GET /api/audio/sounds/recording?id=...`: preview an inventory recording, with byte-range seeking.
- `POST /api/audio/sounds/preview`: render a browser preview with its playback timeline; optional catalog edits are validated without saving.
- `POST /api/audio/sounds/playback`: perform an admin preview on the host.
- `DELETE /api/audio/sounds/playback`: stop the current user's sound performance, including preparation.
- `POST /api/audio/sounds/playback/<playbackId>`: recreate a chat SFX on Clara with a unique manual playback ID and its saved duration.
- `DELETE /api/audio/sounds/playback/<playbackId>`: stop only that manual replay; stale controls cannot stop its replacement.

Preview responses contain a WAV as base64 plus step timing; compressed source
files remain intact. Filesystem paths are resolved only from library inventory
IDs. Labels, presets, rendered previews and host controls use the authenticated
user's context.
