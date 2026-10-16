# Higgs TTS 3 on Clara

Clara uses `bosonai/higgs-tts-3-4b` on the Intel Arc Pro B60, replacing Qwen TTS.
The new tools are `generate_higgs_speech` and read-only `higgs_speech_info`.
Every argument has its own model-facing documentation in `data/llm-strings.json`.
Speech becomes a 24 kHz mono PCM16 WAV attachment with transcript and provenance.
Autoplay and playback failures follow [Clara's existing audio behavior](voice.md).

## Identity, expression and language

By default, speech uses the published English female reference from the official
Higgs cookbook. This is a reference recording, not a built-in speaker embedding
or a guarantee about the preferred final voice for Clara. `reference_path` or
`reference_codes` replaces it. `use_default_reference=false` without a custom
reference gives unconditioned synthesis, whose identity/gender may vary.

Supply the desired language in the text. Higgs has no Qwen-style language selector,
preset speaker menu or freeform voice-design instruction field. Reference identity
and target expression are independent inputs. The model supports many languages,
including English; see the [current official language list](https://huggingface.co/bosonai/higgs-tts-3-4b).

Only `text` is required. Examples:

```json
{
  "text": "The meeting starts at three. <|prosody:pause|> Please bring your notes.",
  "emotion": "amusement",
  "prosody": ["expressive_high"],
  "seed": 42
}
```

```json
{
  "text": "Wait, that was hilarious. <|sfx:laughter|>Hehe, I wasn't ready for that.",
  "emotion": "amusement",
  "reference_path": "/path/to/english-female.wav",
  "reference_text": "The exact words spoken in the recording.",
  "temperature": 0.8,
  "top_p": 0.8,
  "top_k": 30,
  "max_new_tokens": 1024
}
```

## Clara speech controls

- `text`: exact target text, including native tags. No arbitrary character cap;
  prompt/reference plus the requested generation budget must fit the trained
  8192-token context. One call generates one utterance.
- `emotion`: optional whole-turn label, omitted by default. All 18 supported labels:
  elation, amusement, enthusiasm, determination, pride, contentment,
  relief, contemplation, confusion, surprise, awe, anger, fear,
  disgust, bitterness, sadness, shame, helplessness.
- `style`: optional singing, shouting or whispering; omitted by default.
- `prosody`: optional list, empty by default. Speed: speed_very_slow (~0.65x),
  speed_slow (~0.85x), speed_fast (~1.2x), speed_very_fast (~1.4x). Pitch:
  pitch_low (~-3 semitones), pitch_high (~+2.5). Delivery: expressive_high or
  expressive_low. Prefer one value per axis; these are learned cues, not exact DSP.
- `reference_path`: optional local recording, mono/stereo, 1–30 seconds, at most
  10 MiB and 192 kHz. Bytes are transferred, not fetched from a URL. WAV/FLAC
  recommended. Reference audio is downmixed and resampled for the codec.
- `reference_text`: optional exact reference transcript. Improves fidelity;
  omission with custom audio/codes means audio-only conditioning. The default
  reference supplies its published transcript when this argument is omitted.
- `reference_codes`: optional native pre-encoded codec matrix `[T,8]`,
  T=1–750, integer values 0–1023, replacing reference_path/default audio. No
  conversion from Qwen clone prompts. This skips reference encoding.
- `use_default_reference`: boolean, true by default. Used only without custom
  reference audio/codes. False permits unconditioned speech.
- `temperature`: finite number >=0, default 0.8; randomness for every codebook.
  Zero is greedy, making top-p/top-k ineffective. Not speed or intensity.
- `top_p`: (0,1], default 0.8; cumulative-probability sampling filter. One disables it.
- `top_k`: nonnegative integer, default 30; keep this many candidate tokens per
  codebook. Zero disables the filter. Combined with top-p when temperature >0.
- `max_new_tokens`: integer 8–8192, default 2048. Multi-codebook steps at ~25 Hz
  plus stopping/delay overhead. Prompt plus this budget must fit 8192. A budget
  exhaustion returns and stores the partial WAV with `finish_reason=length` and
  an explicit warning; it does not silently discard or retry the clip.
- `seed`: optional uint32. Seeds PyTorch/XPU for comparisons on the same runtime;
  omitted means the RNG advances naturally. No cross-hardware reproducibility guarantee.
- `filename`: Clara attachment name, default `clara-higgs-speech.wav`, without a
  path. An output wrapper option rather than a model parameter.

The native speech API's reference_audio, reference_sample_rate, reference_codes,
reference_text, max_new_tokens, temperature, top_p and top_k are all reachable:
path uploads supply both audio and its decoded sample rate. Seed and tag selectors
are Clara conveniences. Device/dtype/attention backend are installation settings.
The plain PyTorch generator returns a complete WAV; server-specific SGLang transport
options such as stream/chunk-size/output transcoding are not model controls and
are not advertised as supported by this runtime.

### All 40 supported control tags

Selectors prepend their native `<|emotion:VALUE|>`, `<|style:VALUE|>` and
`<|prosody:VALUE|>` tags. Alternatively author tags directly in `text`; they are
passed unchanged after supported emotion validation. Delivery tags lead the whole turn. Use separate calls for
independent turns with different delivery. Avoid contradictory selectors/tags.

Pauses go inline: `<|prosody:pause|>` (~400–700 ms) and
`<|prosody:long_pause|>` (~700–1500 ms).

All nine sound effects go inline and need matching written onomatopoeia immediately
following the tag: `<|sfx:cough|>Ahem`, `<|sfx:laughter|>Haha`,
`<|sfx:crying|>Boohoo`, `<|sfx:screaming|>Ahh`, `<|sfx:burping|>Burp`,
`<|sfx:humming|>Hmm`, `<|sfx:sigh|>Uh`, `<|sfx:sniff|>Sff`,
`<|sfx:sneeze|>Achoo`. These join the 18 supported emotions, 3 styles and 10 prosody
controls (including the two pauses). Omission leaves delivery to the model.
Controls are learned prompts; successful synthesis does not establish perceptual
emotion quality. See [Boson's prompting guide](https://huggingface.co/bosonai/higgs-tts-3-4b/blob/main/PROMPTING.md).

## Installation and runtime

Run on **clara.local**, not the workstation:

```sh
bash scripts/provision-higgs-tts.sh
# After active image/speech requests finish:
install -m 644 systemd/clara-media-b60.service ~/.config/systemd/user/
systemctl --user disable --now qwen3-tts-b60.service
systemctl --user daemon-reload
systemctl --user enable --now clara-media-b60.service
curl --fail http://127.0.0.1:8893/health
curl --fail http://127.0.0.1:8893/v1/higgs/info
```

The isolated Python 3.12 runtime is `~/higgs-tts-b60/.venv`, inside the existing
Clara Toolbox. Provisioning verifies pinned official weight hashes and stores
model/codec/reference provenance in `model-manifest.json`. Serving is offline.
The original weights run through a reviewed, vendored PyTorch adapter; see
[adapter provenance](../scripts/higgs/NOTICE.md). Loading rejects missing weights,
checks the tied audio head, and verifies all model/codec parameters on XPU.
The backbone uses BF16; the audio codec uses FP32 to avoid unstable decoding.
Exactly one XPU named Arc Pro B60 is required. There is no CPU/CUDA fallback.

`clara-media-b60.service` runs `scripts/clara-media-server.py`. Each request runs in a disposable native worker process. The Transformers codec
retained roughly 0.8 GB of XPU tensors per request during qualification despite
explicit unload/GC. The worker exits and is reaped before the parent releases
the GPU lock, guaranteeing that image generation regains the process’s VRAM.
Workers inherit the lock descriptor and receive a parent-death kill signal, so
an abrupt gateway exit cannot leave unreserved native inference running. The existing image gateway at port 1234, private image backend at 1235 and
CPU ASR proxy are preserved. The shared lock and durable image lease retain the
historical `~/qwen3-tts-b60/` coordination directory; that directory name does not
mean Qwen is serving. Old Qwen model files can remain as inactive rollback data.

The speech API listens on loopback 8893. Clara's `TTS_BASE_URL` defaults there;
`TTS_TIMEOUT_MS` defaults to 900000. Inference cancellation/deadline is checked at
every decoder step. Cancellation signals the worker, then kills it if it fails
to exit within five seconds; it is always reaped before GPU ownership is released. Native
inference has an 840-second deadline, including load. No automatic retries occur.
Generation logs contain model/device/timing/token-count/finish-reason/peak-memory
metadata, never spoken text or reference bytes. The result and asset provenance
include the same metadata. Only the most recent metadata is exposed by health.

Unit/contract and ownership tests:

```sh
podman exec --user "$USER" clara "$HOME/higgs-tts-b60/.venv/bin/python" \
  "$HOME/clara/scripts/tests/test_clara_media_server.py"
npx vitest run src/lib/server/tools/higgs-speech.test.ts \
  src/lib/server/integrations/higgs-tts.test.ts
```

Live qualification should generate native-reference, custom-reference and
unconditioned speech, vary expression with fixed words/seed, transcribe the
result, and check cancellation plus idle VRAM/GPU-lock release. ASR and image
metadata must remain healthy across cutover. Audition the actual clips before
making claims about convincing emotional acting.
