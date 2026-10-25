# Generate speech

`generate_speech` uses Qwen3-TTS 1.7B INT8 on Clara's CPU. Chat speech stores its text and replay settings directly in the message attachment; generated audio is never saved. There is no separate media-library file for chat speech. With automatic playback enabled, speech is generated and streamed to Clara's selected output with a 1.5-second buffer. Play on Clara or Play on this device generates a fresh rendition of the saved words and delivery choices. Do not automatically repeat failed or uncertain passages.

`speech_voices({})` returns this guide plus live modes, speakers, languages and model revisions. Plain `text` is spoken verbatim. Put delivery directions in `instructions`, not in text or inline model tags.

## Default voice: Vivian

```json
{
  "text": "I'm here. Take your time.",
  "instructions": "Speak softly, warmly and reassuringly, with a gentle pause between sentences."
}
```

The default is CustomVoice with Vivian, speaking English. Use `instructions` for delivery without changing the preset.

## Voice design

Select `mode=design` for a described identity. Its default description requests an adult woman with a warm, clear, slightly husky voice and a native British English accent. `voice_description` changes identity, accent and timbre; `instructions` adds the delivery for this take. Both accept at most 1000 characters. A description requests an accent; listen to confirm it. Designed identity can vary between takes.

```json
{
  "text": "Well, that was unexpected.",
  "mode": "design",
  "voice_description": "An adult woman with a low, resonant voice and a native British English accent.",
  "instructions": "Restrained amusement, conversational pace.",
  "seed": 42
}
```

## Built-in speakers

```json
{
  "text": "Welcome back.",
  "mode": "custom",
  "voice": "Ryan",
  "language": "English",
  "instructions": "Warm, relaxed and quietly pleased."
}
```

Speakers: Vivian, Serena, Uncle_Fu, Dylan, Eric, Ryan, Aiden, Ono_Anna and Sohee. They have their own identities and accents: Sohee is a Korean female preset, not a British female voice. Custom mode permits delivery instructions; `voice_description` belongs to design mode.

## Keep a particular voice

Use Base clone mode with a clean, single-speaker recording, 1–30 seconds, at most 10 MiB, mono/stereo and at most 192 kHz. Supply the exact words spoken in the recording as `reference_text`. `reference_path` is an existing local file, not a URL. `x_vector_only_mode=true` allows omission of the transcript but supplies less reference conditioning.

```json
{
  "text": "A new sentence in the reference voice.",
  "mode": "clone",
  "reference_path": "/absolute/path/reference.wav",
  "reference_text": "Exact words in the recording."
}
```

For repeated use, call `create_speech_clone_prompt` with the same reference fields, then pass its returned owned asset ID:

```json
{ "text": "Another sentence.", "mode": "clone", "voice_clone_prompt": "RETURNED_ASSET_ID" }
```

Clone prompts are validated JSON embeddings and codec frames, not executable pickle files. Do not invent IDs or codes. Standalone speech data can become a reference: use its local JSON asset path. The runtime regenerates a bounded reference in memory; the performance may vary. Existing audio recordings remain usable references. Clone mode does not support freeform delivery instructions; choose design/custom when you need those controls. Reference fields, preset `voice` and `voice_description` are mutually specific to their modes.

## Languages, batches and generation

Language defaults to English. Supported: Chinese, English, Japanese, Korean, German, French, Russian, Portuguese, Spanish and Italian; Auto infers the language. Greek is unsupported.

Text is limited to 2000 characters per clip. A `text` array of 1–8 entries generates sequential clips. Language, voice, instructions, voice_description, filename and reference fields can be scalars, singleton lists or lists matching the batch. Mode and sampling settings apply to the batch. Completed clips stay attached if a later entry fails: never rerun the whole batch automatically.

`max_new_tokens` defaults to 2048 (range 2–8192). It is an audio generation budget, not a word count; Qwen uses approximately 12 codec steps per second. `finish_reason=length` means the clip may be incomplete: split the passage or deliberately increase the budget. An explicit `seed` can be used for a one-off generation, but chat replay does not retain it. Play generates a fresh performance each time using the current service. The message keeps the spoken transcript, voice, language and delivery instructions; a described or cloned voice keeps its identity choices as well. There is no saved model/runtime lock.

Generation controls: `do_sample` (default true), `top_k` (integer ≥0, default 50), `top_p` (0–1, exclusive of 0, default 1), `temperature` (>0, default 0.9), `repetition_penalty` (>0, default 1.05), `seed`, and `max_new_tokens` (2–8192, default 2048). These control the main talker's variation, not emotion, volume or voice identity. The secondary audio decoder chooses its highest-scoring tokens deterministically; its sampling controls and custom end-token overrides are unavailable. HTTP audio streaming is automatic and has no `non_streaming_mode` switch. `filename` names standalone narration data: a plain `.json` filename, default `clara-speech.json`. Chat speech is labeled Speech and owns its settings in the message.

Streaming playback starts after 1.5 seconds of audio are buffered; shorter passages start when generation finishes. If generation falls behind, playback refills without skipping audio or restarting the passage. Stop cancels generation and playback; the message keeps its replay settings. No new speech PCM/WAV is kept on disk. Existing recordings are untouched.

With automatic playback disabled, chat speech saves its words and delivery settings without synthesizing or speaking them. Standalone media-only narration keeps internal speech data instead. The receipt says it is ready, not that it has been spoken. Comic narration regenerates when its player requests it. Ordinary CustomVoice stays loaded on the CPU; design and clone checkpoints load on demand. Speech does not unload the chat model. See [runtime operation](qwen-tts-runtime.md).

For the dedicated Linux phone speaker, set `output="phone"` on `<speak>` (or `output: "phone"` on `generate_speech`); the default remains `clara`. The same streaming CPU engine and automatic-playback setting apply. The output choice is not a voice setting or a saved audio file. See [My phone display](phone-display.md).
