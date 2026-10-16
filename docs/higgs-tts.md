# Generate speech with Clara

Use `generate_higgs_speech` to turn words into a spoken audio attachment.
Only `text` is required. The default is an English female voice; you can change
its delivery without changing its identity.

```json
{ "text": "I'm here. Tell me what's on your mind." }
```

The clip is saved and attached to the chat. Autoplay plays it on Clara's selected
speaker when enabled. Browser or phone playback uses the attachment's player.
`higgs_speech_info({})` returns this guide and the currently available controls;
it does not generate speech. You can call the generation tool directly when you
already know which controls you want.

## Choose the delivery

Start with the words you want spoken, then add the options that fit the moment:

- `emotion` chooses the feeling: for example, `affection` for warmth,
  `amusement` for playfulness or `contemplation` for a thoughtful line.
- `style` chooses `whispering`, `shouting` or `singing`.
- `prosody` is a list for speed, pitch and how animated the delivery should be.
  For example, `["speed_slow", "expressive_high"]` asks for slower, more expressive
  speech. Choose one value for each aspect you want to change.

Omit any of these to leave that aspect natural. You can combine emotion, style
and prosody. They guide a performance; they do not guarantee a particular result.

Warm and expressive:

```json
{ "text": "I'm really glad you came back.", "emotion": "affection", "prosody": ["expressive_high"] }
```

A thoughtful whisper, keeping the same voice:

```json
{
  "text": "Come closer. I have something to tell you.",
  "emotion": "contemplation",
  "style": "whispering",
  "prosody": ["speed_slow"]
}
```

Put the words to speak in `text`, not a direction such as "speak warmly".
Use the controls for directions. There is no freeform voice-description field.

## Pauses and vocal sounds

Higgs recognizes the exact tags below as control tokens inside `text`.
They are not words to read aloud. Use ordinary punctuation for natural phrasing,
or place a pause tag where you want a pause:

```json
{ "text": "Wait. <|prosody:long_pause|> I think I understand now." }
```

`<|prosody:pause|>` requests a short pause; `<|prosody:long_pause|>` requests a
longer one. Neither specifies an exact duration.

A vocal sound needs BOTH its tag and a matching written vocalization immediately
after it, with **no space** between them:

```json
{ "text": "<|sfx:sigh|>Ahh, that was a long day.", "emotion": "relief" }
```

```json
{ "text": "That surprised me. <|sfx:laughter|>Haha, I wasn't ready for that.", "emotion": "amusement" }
```

Use `<|sfx:sigh|>Ahh`, not `<|sfx:sigh|> Ahh` or a bare `<|sfx:sigh|>`.
Keep angle brackets and vertical bars exactly as shown; do not replace them with
HTML entities. A valid tag can still be weak or ignored in a take. If the effect
sounds wrong, do not assume the syntax alone proves it worked.

## All available expression controls

Use these exact values. A name outside the list is not an additional control.

### Emotions: `emotion`

- `affection`: caring warmth; `amusement`: playful amusement; `elation`: joy.
- `enthusiasm`: excitement; `pride`: confidence; `determination`: firmness.
- `contentment`: satisfaction; `relief`: release of tension.
- `contemplation`: reflection; `confusion`: uncertainty; `surprise`: surprise.
- `awe`: wonder; `longing`: yearning; `arousal`: heightened desire.
- `anger`: anger; `fear`: fear; `disgust`: disgust; `bitterness`: resentment.
- `sadness`: sadness; `shame`: shame; `helplessness`: powerlessness.

### Styles: `style`

`whispering`, `shouting`, `singing`.

### Speed, pitch and animation: `prosody`

- Speed: `speed_very_slow`, `speed_slow`, `speed_fast`, `speed_very_fast`.
- Pitch: `pitch_low`, `pitch_high`.
- Animation: `expressive_high` for more variation, `expressive_low` for flatter delivery.

Pauses go inside `text`, not in the `prosody` list.

### Vocal sounds inside `text`

- Cough: `<|sfx:cough|>Ahem`
- Laugh: `<|sfx:laughter|>Haha` or `<|sfx:laughter|>Hehe`
- Cry: `<|sfx:crying|>Boohoo`
- Scream: `<|sfx:screaming|>Ahh`
- Burp: `<|sfx:burping|>Burp`
- Hum: `<|sfx:humming|>Hmm`
- Sigh: `<|sfx:sigh|>Ahh` or `<|sfx:sigh|>Uh`
- Sniff: `<|sfx:sniff|>Sff`
- Sneeze: `<|sfx:sneeze|>Achoo`

For hand-authored delivery tags, use `<|emotion:affection|>`,
`<|style:whispering|>` or `<|prosody:speed_slow|>` at the start of the sentence
you want to steer. The named fields are easier for a consistent delivery.
Pauses and sounds go at their desired positions within the sentence.
Avoid contradictory controls for the same aspect.

## Keep or change the voice

Leave reference options omitted to keep the installed English female voice.
The expression controls above change how she speaks, not who is speaking.
There is no built-in speaker-name menu.

To use another voice, supply an existing clean audio recording:

```json
{
  "text": "These are the new words I want spoken.",
  "reference_path": "/path/to/reference.wav",
  "reference_text": "These are the exact words spoken in the reference recording.",
  "emotion": "contentment"
}
```

Replace the example path with a real local file. Prefer a clean recording with
one speaker and little background noise. The voice and accent come from that
recording; expression is chosen independently. `reference_text` describes the
recording, not the new speech or its delivery. It is optional but recommended.
WAV or FLAC is suitable; the clip must be 1–30 seconds, at most 10 MiB and at most
192 kHz. Mono and stereo are accepted. Download a remote recording first; this
parameter accepts a file path, not a URL or an asset ID.

For speech without a reference voice, set `use_default_reference` to `false`
and omit `reference_path` and `reference_codes`. The voice and gender can then
vary. A custom reference takes precedence over `use_default_reference`.

For advanced reuse, `reference_codes` accepts audio codes already encoded with
Higgs's installed audio codec: an integer matrix with 1–750 rows, eight entries
per row, each 0–1023. Use these instead of `reference_path`, not alongside it.
Do not invent codes or reuse another model's saved voice data. Supply the
reference recording's transcript through `reference_text` if known.

Write the spoken words in the desired language. English and Greek are supported;
there is no separate `language` parameter. Reference quality and accent matter.

## Sampling and longer speech

These options are optional; the defaults are a starting point for normal speech:

- `temperature` defaults to `0.8`. Lower values constrain variation; higher
  values allow more variation. `0` chooses the most likely continuation.
- `top_p` defaults to `0.8`, with range greater than 0 through 1. Lower values
  narrow the choices. `1` disables this filter.
- `top_k` defaults to `30`, a nonnegative integer. Lower values keep fewer
  choices. `0` disables this filter. Both filters are inactive at temperature 0.
- `seed` is omitted by default. Set an integer from 0 to 4294967295 when comparing
  takes with the same settings; change it for another take. Repeatability is
  limited to the same model and runtime.
- `max_new_tokens` defaults to `2048`. This is the amount of audio the model may
  generate, not a word count. Roughly 25 steps produce one second of audio, so
  the default allows around 80 seconds. Set a larger budget for longer text;
  `3072` is a starting point for roughly two minutes. Duration varies.
- `filename` defaults to `clara-higgs-speech.wav`. You can choose another `.wav`
  filename, without directory separators, to label the attachment.

`max_new_tokens` must be an integer from 8 to 8192. The text, reference and
requested generation budget must together fit 8192 tokens, so the entire range
is not available for every input. Split a long passage into separate calls when
needed. Splitting also lets you choose distinct delivery or voices per passage.

## Use the result

Discover `generate_higgs_speech` with `tool_search` and pass one of the argument
objects above. Unsupported or retired speech options are rejected; use the exact
named controls here. If the call returns a tool-job acknowledgement, inspect or
wait for that accepted job through [tool jobs](tool-jobs.md), without submitting
a duplicate. The completed result puts the saved ID in `data.asset_id`, generation
metadata including `finish_reason` in `data`, and the audio in `attachments`.
The attachment transcript removes control tags from the display text.

The result contains the saved audio attachment and its ID. Play or download that
clip to judge pronunciation, voice identity and expression. Successful generation
does not establish that a requested emotion or sound was convincing.

If the result says `finish_reason=length`, the clip may stop before the text is
finished. Increase `max_new_tokens` or split the passage for a new take.
If only playback failed, the audio is still saved: use the existing attachment's
**Play on Clara** action rather than generating another copy. If generation is
busy, wait for the current job to finish before trying again.

For microphone, speaker selection and autoplay settings, see [Clara's voice](voice.md).
For installation and service maintenance, see [the runtime guide](higgs-tts-runtime.md).
Control syntax follows [Boson's prompting guide](https://huggingface.co/bosonai/higgs-tts-3-4b/blob/main/PROMPTING.md).
